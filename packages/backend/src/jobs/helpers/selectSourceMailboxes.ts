import type { IngestionSource, MailboxUser } from '@open-archiver/types';
import {
	compileSelectionRules,
	rulesNeedMailboxTypes,
	selectMailboxes,
} from '../../helpers/selectionRules';
import { normalizeEmailAddress } from '../../helpers/emailAddress';
import { MailboxRegistryService } from '../../services/MailboxRegistryService';
import { logger } from '../../config/logger';

/**
 * The end of the note written when mailboxes are held back because Exchange refuses to report
 * their type. The cycle finalizer looks for it to end the cycle in `error`, so the wording lives
 * in one place with the function that detects it.
 */
const PERMISSION_NOTE_SUFFIX =
	"cannot be archived yet: the selection rules need each mailbox's type, and reading it requires the MailboxSettings.Read permission.";

/** Whether a sync note says mailboxes are held back for the missing permission. */
export const isPermissionBlockedNote = (note: string): boolean =>
	note.includes(PERMISSION_NOTE_SUFFIX);

/**
 * Applies a source's mailbox selection rules to a directory listing, for the initial import and
 * the continuous sync alike.
 *
 * Runs after the registry has recorded the whole listing, so a mailbox left out by a rule is
 * still known as listed and does not read as departed in the seat report, and after Exchange has
 * been asked for this cycle's batch of mailbox types. Runs before the sync session is created, so
 * the session's mailbox total counts only the mailboxes that will report back; a total that
 * included skipped or waiting ones would never be reached and the cycle would not end.
 *
 * @returns the normalized addresses to enqueue; a note for the status message when any mailbox
 *   was left out or is waiting for its type; and `blocked` when mailboxes are waiting because
 *   Exchange refuses to report types, which the caller turns into an `error` status.
 */
export async function selectSourceMailboxes(
	source: IngestionSource,
	listedUsers: MailboxUser[]
): Promise<{ userEmails: string[]; note?: string; blocked: boolean }> {
	const rules = compileSelectionRules(source.selectionRules);

	const types = rulesNeedMailboxTypes(source.provider, source.selectionRules)
		? await MailboxRegistryService.statedTypesByAddress(
				source.mergedIntoId ?? source.id,
				listedUsers.map((user) => normalizeEmailAddress(user.primaryEmail))
			)
		: new Map();

	const { selected, skipped, waiting } = selectMailboxes(
		rules,
		listedUsers,
		types,
		source.provider
	);
	const userEmails = selected.map((user) => normalizeEmailAddress(user.primaryEmail));
	const notes: string[] = [];
	let blocked = false;

	if (skipped.length > 0) {
		const byReason = new Map<string, number>();
		for (const entry of skipped) {
			byReason.set(entry.reason, (byReason.get(entry.reason) ?? 0) + 1);
		}
		const reasons = [...byReason.entries()].map(([reason, count]) => `${count} ${reason}`);
		logger.info(
			{
				ingestionSourceId: source.id,
				selected: userEmails.length,
				skipped: skipped.length,
				reasons: Object.fromEntries(byReason),
				samples: skipped.slice(0, 10).map((entry) => entry.address),
			},
			'Mailboxes left out by selection rules'
		);
		notes.push(
			`${skipped.length} mailbox${skipped.length === 1 ? '' : 'es'} skipped by selection rules (${reasons.join(', ')}).`
		);
	}

	if (waiting.length > 0) {
		blocked = await MailboxRegistryService.purposeLookupForbidden(source.id);
		logger.info(
			{
				ingestionSourceId: source.id,
				waiting: waiting.length,
				forbidden: blocked,
				samples: waiting.slice(0, 10),
			},
			'Mailboxes held back until Exchange reports their type'
		);
		const count = `${waiting.length} mailbox${waiting.length === 1 ? '' : 'es'}`;
		notes.push(
			blocked
				? `${count} ${PERMISSION_NOTE_SUFFIX}`
				: `${count} ${waiting.length === 1 ? 'is' : 'are'} waiting for ${waiting.length === 1 ? 'its' : 'their'} type from Exchange and will be archived once it is known.`
		);
	}

	return notes.length > 0
		? { userEmails, note: notes.join(' '), blocked }
		: { userEmails, blocked };
}
