import { google } from 'googleapis';
import type { admin_directory_v1, gmail_v1, Common } from 'googleapis';
import type {
	GoogleWorkspaceCredentials,
	EmailObject,
	EmailAddress,
	SyncState,
	MailboxUser,
} from '@open-archiver/types';
import type { IEmailConnector, ConnectorOptions } from '../EmailProviderFactory';
import { labelsAllowed } from '../../helpers/selectionRules';
import { findByEmailKey } from '../../helpers/emailAddress';
import { logger } from '../../config/logger';
import { simpleParser, ParsedMail, Attachment, AddressObject, Headers } from 'mailparser';
import { getThreadId } from './helpers/utils';
import { sentDateOf } from './helpers/sentDate';
import { writeEmailToTempFile } from './helpers/tempFile';
import {
	isRetryableStatus,
	isTransportError,
	MessageFailureTally,
	REQUEST_TIMEOUT_MS,
	withRetry,
} from './helpers/retry';

/**
 * The HTTP status behind a Gmail failure. Gaxios puts it on `status`, and mirrors the API's own
 * numeric code onto `code` (AIP-193), which is what the original 404 checks in this file read.
 */
const statusOf = (error: any): number | undefined => {
	if (typeof error?.status === 'number') return error.status;
	if (typeof error?.code === 'number') return error.code;
	if (typeof error?.response?.status === 'number') return error.response.status;
	return undefined;
};

/** The `reason` strings Gmail attaches to a throttled request; none of them are 429. */
const RATE_LIMIT_REASONS = /rateLimitExceeded|userRateLimitExceeded|backendError/i;

const hasRateLimitReason = (error: any): boolean => {
	const errors = error?.response?.data?.error?.errors;
	if (!Array.isArray(errors)) return false;
	return errors.some((entry: any) => RATE_LIMIT_REASONS.test(String(entry?.reason ?? '')));
};

/**
 * Whether a Gmail failure is worth another attempt.
 *
 * `googleapis` already retries 408/429/5xx, so the cases that matter here are the two it leaves
 * alone: `400 Precondition check failed`, which Gmail returns intermittently on a small share of
 * requests (issue #441), and a 403 carrying a throttling reason.
 */
const isRetryableGoogleError = (error: unknown): boolean => {
	const status = statusOf(error);
	if (status === undefined) return isTransportError(error);
	if (isRetryableStatus(status)) return true;
	if (status === 400) {
		return (
			/precondition/i.test(String((error as any)?.message ?? '')) ||
			String((error as any)?.response?.data?.error?.status ?? '') === 'FAILED_PRECONDITION'
		);
	}
	if (status === 403) return hasRateLimitReason(error);
	return false;
};

/**
 * A connector for Google Workspace that uses a service account with domain-wide delegation
 * to access user data on behalf of users in the domain.
 */
export class GoogleWorkspaceConnector implements IEmailConnector {
	private credentials: GoogleWorkspaceCredentials;
	private serviceAccountCreds: { client_email: string; private_key: string };
	private newHistoryId: string | undefined;
	private options: ConnectorOptions;
	/** Messages skipped so the rest of the mailbox could finish. One connector serves one mailbox. */
	private failures = new MessageFailureTally();

	constructor(credentials: GoogleWorkspaceCredentials, options?: ConnectorOptions) {
		this.credentials = credentials;
		this.options = options ?? { preserveOriginalFile: false };
		try {
			// Pre-parse the JSON key to catch errors early.
			const parsedKey = JSON.parse(this.credentials.serviceAccountKeyJson);
			if (!parsedKey.client_email || !parsedKey.private_key) {
				throw new Error('Service account key JSON is missing required fields.');
			}
			this.serviceAccountCreds = {
				client_email: parsedKey.client_email,
				private_key: parsedKey.private_key,
			};
		} catch (error) {
			logger.error({ err: error }, 'Failed to parse Google Service Account JSON');
			throw new Error('Invalid Google Service Account JSON key.');
		}
	}

	/**
	 * Creates an authenticated JWT client capable of impersonating a user.
	 * @param subject The email address of the user to impersonate.
	 * @param scopes The OAuth scopes required for the API calls.
	 * @returns An authenticated JWT client.
	 */
	private getAuthClient(subject: string, scopes: string[]) {
		const jwtClient = new google.auth.JWT({
			email: this.serviceAccountCreds.client_email,
			key: this.serviceAccountCreds.private_key,
			scopes,
			subject,
			// The token exchange runs on the auth client's own transport, which the `timeout` on the
			// Gmail and Directory clients below does not reach — `AuthClient` builds its transporter
			// from this and hands it to `gtoken`. Without it a quiet token endpoint would park the
			// mailbox job forever, which is the one hang the per-service timeout leaves open.
			transporterOptions: { timeout: REQUEST_TIMEOUT_MS },
		});
		return jwtClient;
	}

	/**
	 * Tests the connection and authentication by attempting to list the first user
	 * from the directory, impersonating the admin user.
	 */
	public async testConnection(): Promise<boolean> {
		try {
			const authClient = this.getAuthClient(this.credentials.impersonatedAdminEmail, [
				'https://www.googleapis.com/auth/admin.directory.user.readonly',
			]);

			const admin = google.admin({
				version: 'directory_v1',
				auth: authClient,
				timeout: REQUEST_TIMEOUT_MS,
			});

			// Perform a simple, low-impact read operation to verify credentials.
			await admin.users.list({
				customer: 'my_customer',
				maxResults: 1,
				orderBy: 'email',
			});

			logger.info('Google Workspace connection test successful.');
			return true;
		} catch (error) {
			logger.error({ err: error }, 'Failed to verify Google Workspace connection');
			throw error;
		}
	}

	/**
	 * Lists all users in the Google Workspace domain.
	 * This method handles pagination to retrieve the complete list of users.
	 * @returns An async generator that yields each user object.
	 */
	public async *listAllUsers(): AsyncGenerator<MailboxUser> {
		const authClient = this.getAuthClient(this.credentials.impersonatedAdminEmail, [
			'https://www.googleapis.com/auth/admin.directory.user.readonly',
		]);

		const admin = google.admin({
			version: 'directory_v1',
			auth: authClient,
			timeout: REQUEST_TIMEOUT_MS,
		});
		let pageToken: string | undefined = undefined;

		do {
			const res: Common.GaxiosResponseWithHTTP2<admin_directory_v1.Schema$Users> =
				await admin.users.list({
					customer: 'my_customer',
					maxResults: 500, // Max allowed per page
					pageToken: pageToken,
					orderBy: 'email',
				});

			const users = res.data.users;
			if (users) {
				for (const user of users) {
					if (user.id && user.primaryEmail && user.name?.fullName) {
						yield {
							id: user.id,
							primaryEmail: user.primaryEmail,
							displayName: user.name.fullName,
							directory: {
								aliases: GoogleWorkspaceConnector.aliasesOf(user),
								// Google has no shared-mailbox account type — a role address is
								// normally a Group, which this listing never returns — and every
								// account it does list is a paid user, `info@` included. Neither
								// fact says whether a person sits behind the account, so Google
								// reports no purpose and no licence state at all: role names and
								// administrator declarations decide. (Reporting `licensed: true`
								// would make every account a provider-confirmed person, blocking
								// "mark as shared" and flagging every role address as a
								// contradiction to the licence server.)
								purpose: undefined,
								accountEnabled: !user.suspended && !user.archived,
							},
						};
					}
				}
			}
			pageToken = res.data.nextPageToken ?? undefined;
		} while (pageToken);
	}

	/**
	 * Every other address that delivers to this account: its domain aliases, plus any address in
	 * `emails[]` that is not the primary one.
	 *
	 * Already present in the basic projection the listing receives, so reading them costs no extra
	 * call and no extra scope. They are what shows that `john@main.com` and `john@alias.com` are
	 * one account rather than two people.
	 */
	private static aliasesOf(user: admin_directory_v1.Schema$User): string[] {
		const found = new Set<string>();
		for (const alias of user.aliases ?? []) {
			found.add(String(alias).toLowerCase());
		}
		for (const entry of user.emails ?? []) {
			const address = (entry as { address?: string })?.address;
			if (address) {
				found.add(address.toLowerCase());
			}
		}
		found.delete((user.primaryEmail ?? '').toLowerCase());
		found.delete('');
		return [...found];
	}

	/**
	 * Fetches emails for a single user, starting from a specific history ID.
	 * This is ideal for continuous synchronization jobs.
	 * @param userEmail The email of the user whose mailbox will be read.
	 * @param syncState Optional state containing the startHistoryId.
	 * @returns An async generator that yields each raw email object.
	 */
	public async *fetchEmails(
		userEmail: string,
		syncState?: SyncState | null,
		checkDuplicate?: (providerMessageId: string) => Promise<boolean>
	): AsyncGenerator<EmailObject> {
		const authClient = this.getAuthClient(userEmail, [
			'https://www.googleapis.com/auth/gmail.readonly',
		]);
		// The timeout is what keeps a socket that never answers from parking this mailbox job
		// indefinitely — see REQUEST_TIMEOUT_MS. It is deep-merged into every request this client
		// makes, so each call is bounded individually rather than the run as a whole.
		const gmail = google.gmail({
			version: 'v1',
			auth: authClient,
			timeout: REQUEST_TIMEOUT_MS,
		});
		let pageToken: string | undefined = undefined;

		// Looked up case-insensitively so an entry stored under the casing the provider reported is
		// still found now that `userEmail` arrives normalized. A miss here is not a cheap one: it
		// falls through to the full-mailbox import below.
		const startHistoryId = findByEmailKey(syncState?.google, userEmail)?.historyId;

		// If no sync state is provided for this user, this is an initial import. Get all messages.
		if (!startHistoryId) {
			yield* this.fetchAllMessagesForUser(gmail, userEmail, checkDuplicate);
			return;
		}

		this.newHistoryId = startHistoryId;
		let markerCaptured = false;

		do {
			// `startHistoryId` stays fixed for every page. It used to be re-read from
			// `this.newHistoryId`, which the loop advanced, so page two onwards asked for a
			// different starting point while still carrying the first page's token.
			let historyResponse: Common.GaxiosResponseWithHTTP2<gmail_v1.Schema$ListHistoryResponse>;
			try {
				historyResponse = await withRetry(
					() =>
						gmail.users.history.list({
							userId: userEmail,
							startHistoryId,
							pageToken: pageToken,
							historyTypes: ['messageAdded'],
						}),
					isRetryableGoogleError,
					{ userEmail, call: 'history.list' }
				);
			} catch (error: any) {
				if (statusOf(error) !== 404) {
					throw error;
				}
				// Gmail keeps history records for a limited window. Once the stored marker falls
				// outside it the API answers 404, and Google documents a full sync as the only
				// recovery. Without this the mailbox failed on every cycle indefinitely, and
				// nothing in the product clears a stored marker by hand (issue #443).
				logger.warn(
					{ userEmail, startHistoryId },
					'Stored Gmail history marker is no longer valid, falling back to a full mailbox sync.'
				);
				this.newHistoryId = undefined;
				yield* this.fetchAllMessagesForUser(gmail, userEmail, checkDuplicate);
				return;
			}

			// Taken from the first page only, and read before the records are walked. The response
			// carries the mailbox's marker whether or not any records matched, so a quiet mailbox
			// still refreshes it instead of letting the stored one age out of Gmail's retention
			// window while every sync reports success. Later pages report a newer marker, and
			// adopting one would step over anything that arrived after the query began but never
			// appeared in this result set. What arrives mid-pagination belongs to the next cycle,
			// where the duplicate pre-check absorbs the overlap.
			if (!markerCaptured && historyResponse.data.historyId) {
				this.newHistoryId = historyResponse.data.historyId;
				markerCaptured = true;
			}

			// A page can come back with no records and still carry a token, because
			// `historyTypes` filters server-side. Stopping here would strand every page behind it
			// under a marker that has already moved past them.
			for (const historyRecord of historyResponse.data.history ?? []) {
				if (historyRecord.messagesAdded) {
					for (const messageAdded of historyRecord.messagesAdded) {
						const messageId = messageAdded.message?.id;
						if (!messageId) continue;

						// Optimization: Check for existence before fetching full content
						if (checkDuplicate && (await checkDuplicate(messageId))) {
							logger.debug(
								{ messageId, userEmail },
								'Skipping duplicate email (pre-check)'
							);
							continue;
						}

						const email = await this.fetchMessageOrSkip(gmail, userEmail, messageId);
						if (email) {
							yield email;
						}
					}
				}
			}

			pageToken = historyResponse.data.nextPageToken ?? undefined;
		} while (pageToken);
	}

	/**
	 * Fetches one message and builds its EmailObject, or returns null when Gmail has no raw body
	 * for it. Shared by the incremental and full-import paths so both treat Gmail identically.
	 */
	private async fetchMessage(
		gmail: gmail_v1.Gmail,
		userEmail: string,
		messageId: string
	): Promise<EmailObject | null | 'excluded'> {
		const metadataResponse = await withRetry(
			() =>
				gmail.users.messages.get({
					userId: userEmail,
					id: messageId,
					format: 'METADATA',
					fields: 'labelIds',
				}),
			isRetryableGoogleError,
			{ userEmail, messageId, call: 'messages.get(METADATA)' }
		);

		const labels = await this.getLabelDetails(
			gmail,
			userEmail,
			metadataResponse.data.labelIds || []
		);

		// Gmail has labels where other providers have folders, so the source's folder and tag
		// rules are judged on the label names, before the body is downloaded.
		if (!labelsAllowed(this.options.selectionRules ?? null, labels.tags)) {
			logger.debug(
				{ userEmail, messageId, labels: labels.tags },
				'Message left out by selection rules'
			);
			return 'excluded';
		}

		const msgResponse = await withRetry(
			() =>
				gmail.users.messages.get({
					userId: userEmail,
					id: messageId,
					format: 'RAW',
				}),
			isRetryableGoogleError,
			{ userEmail, messageId, call: 'messages.get(RAW)' }
		);

		if (!msgResponse.data.raw) {
			return null;
		}

		const rawEmail = Buffer.from(msgResponse.data.raw, 'base64url');
		// Gmail replaces the underlying message on every draft save, so each auto-save arrives here
		// as a message of its own with its own ids. Marked rather than dropped, so the decision
		// stays in one place — see the draft handling in process-mailbox.processor.
		const isDraft = (metadataResponse.data.labelIds || []).includes('DRAFT');
		return this.parseRawEmail(
			rawEmail,
			msgResponse.data.id!,
			userEmail,
			labels.path,
			labels.tags,
			isDraft,
			// When Gmail received the message, in epoch milliseconds. Only used if the message's
			// own headers carry no readable date.
			msgResponse.data.internalDate ? Number(msgResponse.data.internalDate) : undefined
		);
	}

	/**
	 * Decides what one message's failure costs.
	 *
	 * A 404 means the message was deleted between being listed and being fetched, so it is skipped
	 * without counting against the mailbox. Anything else has already used up its retries; it is
	 * counted and skipped so the remaining messages still reach the archive, instead of ending the
	 * mailbox where it stands (issue #441). The tally throws if the failures stop looking isolated.
	 */
	private async fetchMessageOrSkip(
		gmail: gmail_v1.Gmail,
		userEmail: string,
		messageId: string
	): Promise<EmailObject | null> {
		// The tally is only ever touched outside the try. `record` throws once the failures stop
		// looking isolated, and inside the try that throw would be caught here and recorded a
		// second time as though it were another bad message.
		let email: EmailObject | null | 'excluded';
		try {
			email = await this.fetchMessage(gmail, userEmail, messageId);
		} catch (error: any) {
			if (statusOf(error) === 404) {
				logger.warn({ messageId, userEmail }, 'Message not found, skipping.');
				this.failures.succeeded();
				return null;
			}
			logger.error(
				{ err: error, messageId, userEmail },
				'Giving up on message after retries, skipping it and continuing with the mailbox.'
			);
			this.failures.record(messageId, error);
			return null;
		}

		// Left out by the source's selection rules: an answer, not a failure.
		if (email === 'excluded') {
			this.failures.succeeded();
			return null;
		}

		if (!email) {
			// Gmail answered, and the answer carried no raw body. Logged but not counted, for the
			// same reason as the 404 above: an identical request returns the identical answer, so
			// counting it would fail the mailbox on every cycle and hold the marker in place
			// forever over one message — and for Gmail a marker held in place eventually ages out
			// of the history window, turning every cycle into a full re-list.
			logger.warn(
				{ messageId, userEmail },
				'Gmail returned no raw content for this message, skipping it.'
			);
			this.failures.succeeded();
			return null;
		}

		this.failures.succeeded();
		return email;
	}

	/** Messages this connector skipped, for the mailbox job to report. */
	public getFetchFailures(): { count: number; samples: string[] } {
		return this.failures.result;
	}

	private async *fetchAllMessagesForUser(
		gmail: gmail_v1.Gmail,
		userEmail: string,
		checkDuplicate?: (providerMessageId: string) => Promise<boolean>
	): AsyncGenerator<EmailObject> {
		// Capture the history ID at the start to ensure no emails are missed during the import process.
		// Any emails arriving during this import will be covered by the next sync starting from this point.
		// Overlaps are handled by the duplicate check.
		const profileResponse = await withRetry(
			() => gmail.users.getProfile({ userId: userEmail }),
			isRetryableGoogleError,
			{ userEmail, call: 'getProfile' }
		);
		if (profileResponse.data.historyId) {
			this.newHistoryId = profileResponse.data.historyId;
		}

		let pageToken: string | undefined = undefined;
		do {
			const listResponse: Common.GaxiosResponseWithHTTP2<gmail_v1.Schema$ListMessagesResponse> =
				await withRetry(
					() =>
						gmail.users.messages.list({
							userId: userEmail,
							pageToken: pageToken,
						}),
					isRetryableGoogleError,
					{ userEmail, call: 'messages.list' }
				);

			// A page can come back empty and still carry a token, because the listing filters
			// server-side. Stopping here would end the import early under a marker `getProfile`
			// already set, so the run would report success and nothing behind that page would ever
			// be imported or retried.
			for (const message of listResponse.data.messages ?? []) {
				const messageId = message.id;
				if (!messageId) continue;

				// Optimization: Check for existence before fetching full content
				if (checkDuplicate && (await checkDuplicate(messageId))) {
					logger.debug({ messageId, userEmail }, 'Skipping duplicate email (pre-check)');
					continue;
				}

				const email = await this.fetchMessageOrSkip(gmail, userEmail, messageId);
				if (email) {
					yield email;
				}
			}
			pageToken = listResponse.data.nextPageToken ?? undefined;
		} while (pageToken);
	}

	/**
	 * Parses a raw email buffer into an EmailObject, extracting metadata via simpleParser.
	 * In preserve-original mode, attachment binary content is omitted to save memory.
	 */
	private async parseRawEmail(
		rawEmail: Buffer,
		messageId: string,
		userEmail: string,
		path: string,
		tags: string[],
		isDraft = false,
		providerDate?: number
	): Promise<EmailObject> {
		const parsedEmail: ParsedMail = await simpleParser(rawEmail);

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
		const from = mapAddresses(parsedEmail.from);
		const to = mapAddresses(parsedEmail.to);
		const cc = mapAddresses(parsedEmail.cc);
		const bcc = mapAddresses(parsedEmail.bcc);

		// Written last, once nothing left can throw. Only IngestionService.processEmail deletes
		// this file, and it never sees a message that failed on the way here, so a file written
		// before a throw stays on disk forever — one full copy of the email per failure, with no
		// sweeper anywhere to collect it.
		const tempFilePath = await writeEmailToTempFile(rawEmail);

		return {
			id: messageId,
			threadId,
			userEmail,
			tempFilePath,
			from,
			to,
			cc,
			bcc,
			subject: parsedEmail.subject || '',
			body: parsedEmail.text || '',
			html: parsedEmail.html || '',
			headers: parsedEmail.headers,
			attachments,
			receivedAt: sentDateOf(parsedEmail, providerDate),
			path,
			isDraft: isDraft || undefined,
			tags,
		};
	}

	public getUpdatedSyncState(userEmail: string): SyncState {
		if (!this.newHistoryId) {
			return {};
		}
		return {
			google: {
				[userEmail]: {
					historyId: this.newHistoryId,
				},
			},
		};
	}

	private labelCache: Map<string, gmail_v1.Schema$Label> = new Map();

	private async getLabelDetails(
		gmail: gmail_v1.Gmail,
		userEmail: string,
		labelIds: string[]
	): Promise<{ path: string; tags: string[] }> {
		const tags: string[] = [];
		let path = '';

		for (const labelId of labelIds) {
			let label = this.labelCache.get(labelId);
			if (!label) {
				try {
					const res = await withRetry(
						() => gmail.users.labels.get({ userId: userEmail, id: labelId }),
						isRetryableGoogleError,
						{ userEmail, labelId, call: 'labels.get' }
					);
					label = res.data;
				} catch (error: any) {
					if (statusOf(error) !== 404) {
						throw error;
					}
					// A label deleted between this message being listed and being fetched. Labels
					// only supply the folder path and tags, so the message is archived without
					// them rather than skipped — and letting this 404 reach the caller would have
					// it reported as a missing message, uncounted, with the history marker moving
					// past every message that carried the label.
					logger.warn(
						{ userEmail, labelId },
						'Label no longer exists, archiving without it.'
					);
					// The empty entry is what stops the lookup repeating for every other message
					// carrying the same label.
					label = {};
				}
				this.labelCache.set(labelId, label);
			}

			if (label.name) {
				tags.push(label.name);
				if (label.type === 'user') {
					path = path ? `${path}/${label.name}` : label.name;
				}
			}
		}

		return { path, tags };
	}
}
