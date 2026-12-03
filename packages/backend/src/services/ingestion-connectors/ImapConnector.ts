import type {
	GenericImapCredentials,
	EmailObject,
	EmailAddress,
	SyncState,
	MailboxUser,
} from '@open-archiver/types';
import type { IEmailConnector, ConnectorOptions } from '../EmailProviderFactory';
import { folderAllowed } from '../../helpers/selectionRules';
import { normalizeEmailAddress } from '../../helpers/emailAddress';
import { ImapFlow } from 'imapflow';
import { simpleParser, ParsedMail, Attachment, AddressObject, Headers } from 'mailparser';
import { config } from '../../config';
import { logger } from '../../config/logger';
import { getThreadId } from './helpers/utils';
import { sentDateOf } from './helpers/sentDate';
import { writeEmailToTempFile } from './helpers/tempFile';
import { MessageFailureTally } from './helpers/retry';

/**
 * Whether a mailbox is the account's Drafts folder.
 *
 * `specialUse` is the reliable signal: imapflow resolves it from the SPECIAL-USE extension when the
 * server offers one and from a multilingual folder-name table when it does not, so this works
 * against servers that never advertise RFC 6154. The flag check behind it covers the remaining case
 * of a server that sets \Drafts as a plain mailbox flag.
 */
const isDraftsMailbox = (mailbox: { specialUse?: string; flags: Set<string> }): boolean =>
	mailbox.specialUse?.toLowerCase() === '\\drafts' || mailbox.flags.has('\\Drafts');

/**
 * Supplies a currently-valid OAuth access token for one XOAUTH2 connection attempt.
 * Async because supplying may mean refreshing against the provider first.
 */
export type AccessTokenSupplier = () => Promise<string>;

/**
 * Whether the server refused to open a mailbox for a credential it had just accepted.
 *
 * Exchange Online says "User is authenticated but not connected" for this, and the wording is
 * literal: the sign-in was read and the identity resolved, and only then did attaching a
 * mailbox session fail. It is NOT a rejected credential, and the difference is observable —
 * a username the server cannot resolve answers "Login failed" instead.
 *
 * On personal Outlook.com mailboxes this comes and goes minute to minute rather than being a
 * settled state; the same token that is refused now succeeds on a later connection, and one
 * successful handshake then pulls the whole mailbox. So it is transient by nature, and the
 * right response is to retry it, not to report a broken configuration.
 */
const isSessionRefused = (error: unknown): boolean =>
	(error as { authenticationFailed?: boolean })?.authenticationFailed === true &&
	/authenticated but not connected/i.test(
		String((error as { responseText?: string })?.responseText ?? '')
	);

/**
 * Whether the server rejected the credential itself.
 *
 * imapflow raises `authenticationFailed` for any NO/BAD reply to LOGIN or AUTHENTICATE, which
 * lumps a wrong password together with the session refusal above — hence the exclusion.
 * What remains cannot be improved by retrying: a wrong password stays wrong, and a revoked
 * token stays revoked. Retrying is worse than useless against Microsoft, which throttles an
 * account on repeated failed sign-ins.
 *
 * It cannot mean "the token just expired" on an OAuth source: the token supplier refreshes
 * before each connection attempt, and a refresh that fails throws before IMAP is reached.
 */
const isCredentialRejected = (error: unknown): boolean =>
	(error as { authenticationFailed?: boolean })?.authenticationFailed === true &&
	!isSessionRefused(error);

/**
 * What to report when a session refusal has outlived every retry.
 *
 * Two earlier versions of this message named a cause — first a disabled IMAP setting, then a
 * checklist of app-registration settings. Both were wrong: IMAP was already enabled, and the
 * refusal reproduces under Thunderbird's own registration, on either sign-in realm, from a raw
 * socket. Nothing the reader controls changes the outcome, so the text stops pretending
 * otherwise and says what will happen instead.
 */
const explainSessionRefusal = (isOAuth: boolean): string =>
	isOAuth
		? 'The mail server accepted the token and then refused to open the mailbox. This is ' +
			'intermittent on personal Outlook.com mailboxes and is not a configuration problem ' +
			'on this side - the same token succeeds on a later attempt. Syncing retries on the ' +
			'next cycle. If it persists for hours, switch the source to the Microsoft Graph ' +
			'transport, which does not use IMAP.'
		: 'The mail server accepted the sign-in and then refused to open the mailbox. Check that ' +
			'IMAP is enabled for this mailbox, and note that Microsoft no longer accepts ' +
			'passwords or app passwords for Outlook.com - such mailboxes need the OAuth Mailbox ' +
			'provider instead.';

/**
 * The stored maxUid of a folder if it still describes the folder on the server, otherwise 0.
 *
 * A UID only means something together with the folder's UIDVALIDITY. When a source moves to another
 * server, or the server rebuilds its index, the folder is numbered anew from a low UID. A stored
 * maxUid from before then sits above every message, the search from maxUid + 1 finds nothing, and
 * the run reports success while new mail is skipped (#525). Starting from 0 rescans the folder;
 * mail already archived is skipped by the Message-ID dedup.
 *
 * State written before #525 has no UIDVALIDITY. For it, a maxUid at or past the server's UIDNEXT
 * cannot belong to this folder, since no message has that UID yet, so it is dropped as well.
 */
export function usableLastUid(
	mailboxPath: string,
	stored: { maxUid: number; uidValidity?: string } | undefined,
	uidValidity: string | undefined,
	uidNext: number | undefined
): number {
	const maxUid = stored?.maxUid || 0;
	if (maxUid === 0) {
		return 0;
	}

	let reason: string | undefined;
	if (stored?.uidValidity !== undefined && uidValidity !== undefined) {
		if (stored.uidValidity !== uidValidity) {
			reason = 'UIDVALIDITY changed';
		}
	} else if (uidNext !== undefined && maxUid >= uidNext) {
		reason = 'stored maxUid is at or past the folder UIDNEXT';
	}

	if (reason) {
		logger.warn(
			{
				mailboxPath,
				storedMaxUid: maxUid,
				storedUidValidity: stored?.uidValidity,
				uidValidity,
				uidNext,
				reason,
			},
			'IMAP folder was renumbered by the server; scanning it again from the start'
		);
		return 0;
	}
	return maxUid;
}

export class ImapConnector implements IEmailConnector {
	/** Built lazily: with OAuth in play, constructing a client means fetching a token. */
	private client: ImapFlow | null = null;
	private newMaxUids: { [mailboxPath: string]: number } = {};
	/** Each folder's UIDVALIDITY as seen this run, saved next to its maxUid (#525). */
	private uidValidities: { [mailboxPath: string]: string } = {};
	private statusMessage: string | undefined;
	private options: ConnectorOptions;
	/**
	 * Messages and folders this run gave up on. Pass 1 moves `newMaxUids` past a whole batch before
	 * pass 2 downloads it, so anything skipped here must reach the mailbox job as a failure: that is
	 * what discards this run's sync state and makes the next cycle fetch it again (#511).
	 */
	private failures = new MessageFailureTally();
	/** The tally's own abort, kept so the per-folder catch can let it through rather than count it. */
	private failureAbort: unknown;

	constructor(
		private credentials: GenericImapCredentials,
		options?: ConnectorOptions,
		private accessTokenSupplier?: AccessTokenSupplier
	) {
		this.options = options ?? { preserveOriginalFile: false };
	}

	private async createClient(): Promise<ImapFlow> {
		// The supplier is consulted per client build — which is per connection attempt —
		// so every reconnect inside withRetry authenticates with a token that is valid
		// NOW, not one captured when the connector was constructed. Access tokens outlive
		// a connection attempt but not a long sync.
		const auth = this.accessTokenSupplier
			? { user: this.credentials.username, accessToken: await this.accessTokenSupplier() }
			: { user: this.credentials.username, pass: this.credentials.password };

		const client = new ImapFlow({
			host: this.credentials.host,
			port: this.credentials.port,
			secure: this.credentials.secure,
			tls: {
				rejectUnauthorized: !this.credentials.allowInsecureCert,
				requestCert: true,
			},
			auth,
			logger: logger.child({ module: 'ImapFlow' }),
		});

		// Handles client-level errors, like unexpected disconnects, to prevent crashes.
		client.on('error', (err) => {
			logger.error({ err }, 'IMAP client error');
		});

		return client;
	}

	/**
	 * Establishes a connection to the IMAP server if not already connected.
	 */
	private async connect(): Promise<void> {
		// If the client is already connected and usable, do nothing.
		if (this.client?.usable) {
			return;
		}

		// If the client is not usable (e.g., after a logout or an error), create a new one.
		this.client = await this.createClient();

		try {
			await this.client.connect();
		} catch (err: any) {
			logger.error({ err }, 'IMAP connection failed');
			if (isSessionRefused(err)) {
				// Rethrown WITHOUT authenticationFailed: the credential was accepted, and
				// leaving the flag on would make withRetry and the job layer read a passing
				// retry candidate as a settings problem to give up on.
				throw Object.assign(
					new Error(explainSessionRefusal(Boolean(this.accessTokenSupplier))),
					{ sessionRefused: true }
				);
			}
			if (err.responseText) {
				if (isCredentialRejected(err)) {
					throw Object.assign(new Error(`IMAP Connection Error: ${err.responseText}`), {
						authenticationFailed: true,
					});
				}
				throw new Error(`IMAP Connection Error: ${err.responseText}`);
			}
			throw err;
		}
	}

	/**
	 * Disconnects from the IMAP server if the connection is active.
	 */
	private async disconnect(): Promise<void> {
		if (this.client?.usable) {
			await this.client.logout();
		}
	}

	/**
	 * The live client, for use strictly after connect() has succeeded (withRetry calls it
	 * before every action). The assertion documents that contract for the type system.
	 */
	private get imap(): ImapFlow {
		if (!this.client) {
			throw new Error('IMAP client used before connect()');
		}
		return this.client;
	}

	public async testConnection(): Promise<boolean> {
		try {
			await this.connect();
			await this.disconnect();
			return true;
		} catch (error) {
			logger.error({ error }, 'Failed to verify IMAP connection');
			throw error;
		}
	}

	/**
	 *  We understand that for IMAP inboxes, there is only one user, but we want the IMAP connector to be compatible with other connectors, we return the single user here.
	 * @returns An async generator that yields each user object.
	 */
	public async *listAllUsers(): AsyncGenerator<MailboxUser> {
		try {
			const emails: string[] = [this.returnImapUserEmail()];
			for (const [index, email] of emails.entries()) {
				yield {
					id: String(index),
					primaryEmail: email,
					displayName: email,
				};
			}
		} finally {
			await this.disconnect();
		}
	}

	/**
	 * The mailbox identity for an IMAP source is the username an administrator typed into the
	 * connection form, so it is the value most likely to carry stray padding or unexpected casing.
	 */
	public returnImapUserEmail(): string {
		return normalizeEmailAddress(this.credentials.username);
	}

	/**
	 * Wraps an IMAP operation with a retry mechanism to handle transient network errors.
	 * @param action The async function to execute.
	 * @param maxRetries The maximum number of retries.
	 * @returns The result of the action.
	 */
	private async withRetry<T>(action: () => Promise<T>, maxRetries = 5): Promise<T> {
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			try {
				await this.connect();
				return await action();
			} catch (err: any) {
				// A rejected credential is final. Retrying it wastes the whole backoff ladder
				// on every mailbox of every cycle, and invites the provider to throttle the
				// account for repeated failed attempts.
				//
				// A REFUSED SESSION is not in that category and deliberately falls through to
				// the ladder below: the credential was accepted, the refusal is transient, and
				// one handshake that gets through fetches the entire mailbox.
				if (isCredentialRejected(err)) {
					logger.error({ err }, 'IMAP credentials rejected; not retrying');
					throw err;
				}
				logger.error({ err, attempt }, `IMAP operation failed on attempt ${attempt}`);
				// The client is no longer usable, a new one will be created on the next attempt.
				if (attempt === maxRetries) {
					logger.error({ err }, 'IMAP operation failed after all retries.');
					throw err;
				}
				// Wait for a short period before retrying
				const delay = Math.pow(2, attempt) * 1000;
				const jitter = Math.random() * 1000;
				logger.info(`Retrying in ${Math.round((delay + jitter) / 1000)}s`);
				await new Promise((resolve) => setTimeout(resolve, delay + jitter));
			}
		}
		// This line should be unreachable
		throw new Error('IMAP operation failed after all retries.');
	}

	/**
	 * Selects `path` unless it is already the selected mailbox.
	 *
	 * Needed inside every withRetry action that works on a folder: a retry after a dropped
	 * connection runs on a fresh client with nothing selected, and imapflow's search, fetch and
	 * fetchOne then return nothing instead of throwing. The retry looked like a success, and every
	 * remaining message of the batch was skipped with no error at all (#511).
	 */
	private async ensureMailboxOpen(path: string): Promise<void> {
		const selected = this.imap.mailbox;
		if (selected === false || selected.path !== path) {
			await this.imap.mailboxOpen(path);
		}
	}

	/**
	 * Records a message or folder this run gave up on. The tally throws once the failures look
	 * mailbox-wide; that error is remembered so the per-folder catch passes it on instead of
	 * counting it as one more folder failure.
	 */
	private recordFailure(subject: string, error: unknown): void {
		try {
			this.failures.record(subject, error);
		} catch (abort) {
			this.failureAbort = abort;
			throw abort;
		}
	}

	public async *fetchEmails(
		userEmail: string,
		syncState?: SyncState | null,
		checkDuplicate?: (messageId: string) => Promise<boolean>
	): AsyncGenerator<EmailObject | null> {
		try {
			// list all mailboxes first
			const mailboxes = await this.withRetry(async () => await this.imap.list());

			const processableMailboxes = mailboxes.filter((mailbox) => {
				// Exclude mailboxes that cannot be selected.
				if (mailbox.flags.has('\\Noselect')) {
					return false;
				}
				// The source's selection rules. Only ever narrows: a rule cannot bring back
				// Drafts, Junk or Trash, which the global settings below decide.
				if (!folderAllowed(this.options.selectionRules ?? null, mailbox.path)) {
					return false;
				}
				// Drafts, before the all-inclusive short-circuit below: that setting is about Junk
				// and Trash, and someone who wants their spam archived has not thereby asked for
				// every half-written message too. Excluding the folder rather than filtering later
				// means a draft is never downloaded at all. imapflow fills in specialUse from a
				// folder-name table as well as RFC 6154, so this holds on servers with no
				// SPECIAL-USE extension.
				if (!config.ingestion.archiveDrafts && isDraftsMailbox(mailbox)) {
					return false;
				}
				if (config.app.allInclusiveArchive) {
					return true;
				}
				// filter out junk/spam mail emails
				if (mailbox.specialUse) {
					const specialUse = mailbox.specialUse.toLowerCase();
					if (specialUse === '\\junk' || specialUse === '\\trash') {
						return false;
					}
				}
				// Fallback to checking flags
				if (mailbox.flags.has('\\Trash') || mailbox.flags.has('\\Junk')) {
					return false;
				}

				return true;
			});

			for (const mailboxInfo of processableMailboxes) {
				const mailboxPath = mailboxInfo.path;
				logger.info({ mailboxPath }, 'Processing mailbox');

				try {
					const mailbox = await this.withRetry(
						async () => await this.imap.mailboxOpen(mailboxPath)
					);
					const uidValidity = mailbox.uidValidity?.toString();
					if (uidValidity !== undefined) {
						this.uidValidities[mailboxPath] = uidValidity;
					}
					const lastUid = usableLastUid(
						mailboxPath,
						syncState?.imap?.[mailboxPath],
						uidValidity,
						mailbox.uidNext
					);

					// Initialize with last synced UID, not the maximum UID in mailbox
					this.newMaxUids[mailboxPath] = lastUid || 0;

					// Only fetch if the mailbox has messages, to avoid errors on empty mailboxes with some IMAP servers.
					if (mailbox.exists > 0) {
						const BATCH_SIZE = 250;
						const fromUid = (lastUid || 0) + 1;

						// Ask the server which UIDs exist instead of walking the UID range. Providers
						// such as web.de and GMX number UIDs across the whole account, so a folder's
						// first message can sit tens of millions of UIDs above 1, and two messages in
						// one folder can be millions apart. Walking those ranges sent one empty FETCH
						// per 250 UIDs: about an hour per folder before the first message (#483).
						const found = await this.withRetry(async () => {
							await this.ensureMailboxOpen(mailboxPath);
							return await this.imap.search({ uid: `${fromUid}:*` }, { uid: true });
						});
						// `n:*` returns the highest message even when n is past it (RFC 3501), and a
						// server is free to return UIDs in any order, so both are normalised here.
						const uids = (found || [])
							.filter((uid) => uid >= fromUid)
							.sort((a, b) => a - b);

						logger.info(
							{ mailboxPath, messages: mailbox.exists, toCheck: uids.length },
							'Mailbox scan'
						);

						for (let i = 0; i < uids.length; i += BATCH_SIZE) {
							const batch = uids.slice(i, i + BATCH_SIZE);

							// --- Pass 1: fetch only envelope + uid (no source) for the entire batch.
							const uidsToFetch: number[] = [];

							// A pass-2 retry in the previous batch may have replaced the client.
							await this.withRetry(() => this.ensureMailboxOpen(mailboxPath));

							// `{ uid: true }` makes imapflow read the array as UIDs; without it the
							// numbers would be taken as sequence numbers.
							for await (const msg of this.imap.fetch(
								batch,
								{
									envelope: true,
									uid: true,
									flags: true,
								},
								{ uid: true }
							)) {
								if (lastUid && msg.uid <= lastUid) {
									continue;
								}

								if (msg.uid > this.newMaxUids[mailboxPath]) {
									this.newMaxUids[mailboxPath] = msg.uid;
								}

								// A draft filed outside the Drafts folder — the folder filter above
								// cannot see these, and skipping here means the body is never
								// fetched, same as for a duplicate.
								if (!config.ingestion.archiveDrafts && msg.flags?.has('\\Draft')) {
									logger.debug(
										{ mailboxPath, uid: msg.uid },
										'Skipping message flagged as a draft'
									);
									continue;
								}

								// Duplicate check against the Message-ID from the envelope.
								// If a duplicate is found we skip fetching the full source entirely,
								// avoiding loading attachment binary data into memory for known emails.
								if (checkDuplicate && msg.envelope?.messageId) {
									const isDuplicate = await checkDuplicate(
										msg.envelope.messageId
									);
									if (isDuplicate) {
										logger.debug(
											{
												mailboxPath,
												uid: msg.uid,
												messageId: msg.envelope.messageId,
											},
											'Skipping duplicate email (pre-check)'
										);
										continue;
									}
								}

								if (msg.envelope) {
									uidsToFetch.push(msg.uid);
								}
							}

							// --- Pass 2: fetch full source one message at a time for non-duplicate UIDs.
							for (const uid of uidsToFetch) {
								logger.debug(
									{ mailboxPath, uid },
									'Fetching full source for message'
								);

								// The tally is touched outside the try, as in the other connectors: its
								// own abort must not be caught here and counted a second time.
								let message: EmailObject | null = null;
								let failure: unknown;
								try {
									const fullMsg = await this.withRetry(async () => {
										await this.ensureMailboxOpen(mailboxPath);
										return await this.imap.fetchOne(
											String(uid),
											{
												envelope: true,
												source: true,
												bodyStructure: true,
												uid: true,
												flags: true,
												internalDate: true,
											},
											{ uid: true }
										);
									});

									if (fullMsg && fullMsg.envelope && fullMsg.source) {
										message = await this.parseMessage(fullMsg, mailboxPath);
									} else {
										// The folder is selected, so the message was expunged after
										// pass 1 listed it. Nothing to archive.
										logger.debug(
											{ mailboxPath, uid },
											'Message no longer exists, skipping'
										);
									}
								} catch (err) {
									failure = err;
								}

								if (failure !== undefined) {
									logger.error(
										{ err: failure, mailboxPath, uid },
										'Failed to fetch or parse message, skipping it and continuing with the folder'
									);
									this.recordFailure(`${mailboxPath} UID ${uid}`, failure);
									continue;
								}

								this.failures.succeeded();
								if (message) {
									yield message;
								}
							}

							logger.debug(
								{ mailboxPath, checked: i + batch.length, of: uids.length },
								'Mailbox scan progress'
							);
						}
					}
				} catch (err: any) {
					if (err === this.failureAbort) {
						throw err;
					}
					logger.error({ err, mailboxPath }, 'Failed to process mailbox');
					// Check if the error indicates a persistent failure after retries
					if (err?.message?.includes('IMAP operation failed after all retries')) {
						this.statusMessage =
							'Sync paused due to reaching the mail server rate limit. The process will automatically resume later.';
					}
					// Counted, not only logged: pass 1 may already have moved this folder's
					// maxUid past messages that were never downloaded, and a run that reports
					// success saves it (#511).
					this.recordFailure(mailboxPath, err);
				}
			}
		} finally {
			await this.disconnect();
		}
	}

	private async parseMessage(msg: any, mailboxPath: string): Promise<EmailObject> {
		// Write raw bytes to temp file to keep large buffers off the JS heap
		const tempFilePath = await writeEmailToTempFile(msg.source);

		// Parse only for metadata extraction (read-only)
		const parsedEmail: ParsedMail = await simpleParser(msg.source);

		// In preserve-original mode, skip extracting full attachment binary content
		// to avoid unnecessary memory allocation — the raw EML on disk is the source of truth.
		const attachments = parsedEmail.attachments.map((attachment: Attachment) => ({
			filename: attachment.filename || 'untitled',
			contentType: attachment.contentType,
			size: attachment.size,
			content: this.options.preserveOriginalFile
				? Buffer.alloc(0)
				: (attachment.content as Buffer),
		}));

		const mapAddresses = (
			addresses: AddressObject | AddressObject[] | undefined
		): EmailAddress[] => {
			if (!addresses) return [];
			const addressArray = Array.isArray(addresses) ? addresses : [addresses];
			return addressArray.flatMap((a) =>
				a.value.map((v) => ({ name: v.name, address: v.address || '' }))
			);
		};

		const threadId = getThreadId(parsedEmail.headers);

		return {
			id: parsedEmail.messageId || msg.uid.toString(),
			threadId: threadId,
			from: mapAddresses(parsedEmail.from),
			to: mapAddresses(parsedEmail.to),
			cc: mapAddresses(parsedEmail.cc),
			bcc: mapAddresses(parsedEmail.bcc),
			subject: parsedEmail.subject || '',
			body: parsedEmail.text || '',
			html: parsedEmail.html || '',
			headers: parsedEmail.headers,
			attachments,
			receivedAt: sentDateOf(parsedEmail, msg.internalDate),
			tempFilePath,
			path: mailboxPath,
			isDraft: msg.flags?.has('\\Draft') || undefined,
		};
	}

	public getUpdatedSyncState(): SyncState {
		const imapSyncState: NonNullable<SyncState['imap']> = {};
		for (const [path, uid] of Object.entries(this.newMaxUids)) {
			const uidValidity = this.uidValidities[path];
			imapSyncState[path] = uidValidity ? { maxUid: uid, uidValidity } : { maxUid: uid };
		}
		const syncState: SyncState = {
			imap: imapSyncState,
		};

		if (this.statusMessage) {
			syncState.statusMessage = this.statusMessage;
		}

		return syncState;
	}

	/** Messages and folders this run gave up on, for the mailbox job to report. */
	public getFetchFailures(): { count: number; samples: string[] } {
		return this.failures.result;
	}
}
