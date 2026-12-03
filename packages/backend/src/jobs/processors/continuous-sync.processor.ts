import { Job } from 'bullmq';
import { IngestionService } from '../../services/IngestionService';
import { IContinuousSyncJob, MailboxUser } from '@open-archiver/types';
import { EmailProviderFactory } from '../../services/EmailProviderFactory';
import { enqueueMailboxJobs } from '../helpers/enqueueMailboxJobs';
import { SyncSessionService } from '../../services/SyncSessionService';
import { logger } from '../../config/logger';
import { MailboxRegistryService } from '../../services/MailboxRegistryService';
import { selectSourceMailboxes } from '../helpers/selectSourceMailboxes';
import { ingestionQueue } from '../queues';

export default async (job: Job<IContinuousSyncJob>) => {
	const { ingestionSourceId } = job.data;
	logger.info({ ingestionSourceId }, 'Starting continuous sync job.');

	// Claimed in a single conditional UPDATE rather than read-then-write. Two cycles dispatched in
	// the same tick both used to read 'active' before either wrote 'syncing', so both proceeded and
	// their process-mailbox jobs raced the dedup check and duplicated archived mail. See claimForSync.
	const source = await IngestionService.claimForSync(ingestionSourceId);
	if (!source) {
		logger.warn(
			{ ingestionSourceId },
			'Skipping continuous sync: source is missing, or another cycle already holds it.'
		);
		return;
	}

	// EVERYTHING after a successful claim runs inside this try. The claim put the source into
	// 'syncing', which only the catch below (status: 'error') or a finished cycle can undo — a
	// throw that escapes between claim and catch strands the source in 'syncing' with no error,
	// no session, and no log, and the scheduler never admits it again. That is not hypothetical:
	// connector construction throws synchronously on damaged credentials (MSAL validates its
	// config), and exactly that left a source dead on a production instance.
	try {
		const connector = EmailProviderFactory.createConnector(source);

		// One-shot provider-id backfill for Microsoft 365 sources (see the processor). The fixed
		// jobId keeps it to one instance while a run is queued or active; the syncState flag is
		// what ends the re-enqueueing once a run has succeeded. removeOnFail is load-bearing, not
		// hygiene: BullMQ silently drops an add whose jobId matches ANY surviving record, and the
		// queue's defaults retain failed records by count — so without it, one transient failure
		// would park a dead record under this id and every later cycle's add would be dropped
		// against it (the trap claimJobId documents). Removing terminal records instead makes a
		// failed run retry naturally on the next cycle, until the flag stops the loop.
		if (
			source.provider === 'microsoft_365' &&
			!source.syncState?.providerIdBackfillCompletedAt
		) {
			await ingestionQueue.add(
				'backfill-provider-ids',
				{ ingestionSourceId },
				{
					jobId: `backfill-provider-ids-${ingestionSourceId}`,
					attempts: 1,
					removeOnComplete: true,
					removeOnFail: true,
				}
			);
		}

		// Phase 1: Collect user emails (async generator — no full buffering of job descriptors).
		// We need the total count before creating the session so the counter is correct.
		const listedUsers: MailboxUser[] = [];
		for await (const user of connector.listAllUsers()) {
			if (user.primaryEmail) {
				listedUsers.push(user);
			}
		}

		// Recorded every cycle, not only on first import: this is what lets a mailbox reclassified
		// upstream — a shared mailbox handed to a new hire — correct itself. Never fails the sync.
		try {
			await MailboxRegistryService.upsertFromDirectory(source, listedUsers, connector);
		} catch (error) {
			logger.error(
				{ err: error, ingestionSourceId },
				'Could not record directory mailboxes; seat accounting will recover them at the next reconciliation'
			);
		}

		// Normalized inside, so the mailbox identity is canonical before it is queued.
		const { userEmails, note, blocked } = await selectSourceMailboxes(source, listedUsers);

		if (userEmails.length === 0) {
			logger.info({ ingestionSourceId, blocked }, 'No users to sync during continuous sync.');
			await IngestionService.update(ingestionSourceId, {
				// Held back for a missing permission: 'error', which the scheduler still syncs.
				status: blocked ? 'error' : 'active',
				lastSyncFinishedAt: new Date(),
				lastSyncStatusMessage: note
					? `Continuous sync complete. ${note}`
					: 'Continuous sync complete. No users found.',
			});
			return;
		}

		// Phase 2: Create a session BEFORE dispatching any jobs.
		const sessionId = await SyncSessionService.create(
			ingestionSourceId,
			userEmails.length,
			false,
			note ? [note] : []
		);

		logger.info(
			{ ingestionSourceId, userCount: userEmails.length, sessionId },
			'Dispatching process-mailbox jobs for continuous sync'
		);

		await enqueueMailboxJobs(source.id, userEmails, sessionId);

		// The status will be set back to 'active' by the 'sync-cycle-finished' job
		// once all the mailboxes have been processed.
		logger.info(
			{ ingestionSourceId, sessionId },
			'Continuous sync job finished dispatching mailbox jobs.'
		);
	} catch (error) {
		logger.error({ err: error, ingestionSourceId }, 'Continuous sync job failed.');
		await IngestionService.update(ingestionSourceId, {
			status: 'error',
			lastSyncFinishedAt: new Date(),
			lastSyncStatusMessage:
				error instanceof Error ? error.message : 'An unknown error occurred during sync.',
		});
		throw error;
	}
};
