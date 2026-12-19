import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import archiver from 'archiver';
import { and, eq, inArray } from 'drizzle-orm';

if (!process.env.TEST_DATABASE_URL) {
	throw new Error('TEST_DATABASE_URL must point to a disposable, migrated PostgreSQL database.');
}

const testRoot = await mkdtemp(join(tmpdir(), 'openarchiver-dedup-integration-'));
const storageRoot = join(testRoot, 'storage');
const sourceIds: string[] = [];

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.ENCRYPTION_KEY = 'test-only-master-key';
process.env.STORAGE_TYPE = 'local';
process.env.STORAGE_LOCAL_ROOT_PATH = storageRoot;
process.env.STORAGE_ENCRYPTION_KEY = '';
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = process.env.TEST_REDIS_PORT ?? '6379';
process.env.REDIS_PASSWORD = process.env.TEST_REDIS_PASSWORD ?? 'test-only-password';

const [
	{ db },
	{ ingestionSources, archivedEmails, attachments, emailAttachments },
	{ IngestionService },
	{ ArchiveMaintenanceService },
	{ StorageService },
	{ EMLConnector },
	{ stripAttachmentsFromEml },
	{ sha256Hex },
	{ streamToBuffer },
	{ ingestionQueue, indexingQueue, complianceLifecycleQueue },
] = await Promise.all([
	import('../dist/database/index.js'),
	import('../dist/database/schema/ingestion-sources.js').then(async (sourceSchema) => {
		const emailSchema = await import('../dist/database/schema/archived-emails.js');
		const attachmentSchema = await import('../dist/database/schema/attachments.js');
		return {
			ingestionSources: sourceSchema.ingestionSources,
			archivedEmails: emailSchema.archivedEmails,
			attachments: attachmentSchema.attachments,
			emailAttachments: attachmentSchema.emailAttachments,
		};
	}),
	import('../dist/services/IngestionService.js'),
	import('../dist/services/ArchiveMaintenanceService.js'),
	import('../dist/services/StorageService.js'),
	import('../dist/services/ingestion-connectors/EMLConnector.js'),
	import('../dist/helpers/emlUtils.js'),
	import('../dist/helpers/duplicateContent.js'),
	import('../dist/helpers/streamToBuffer.js'),
	import('../dist/jobs/queues.js'),
]);

const storage = new StorageService();
const mailbox = 'dedup-test@example.invalid';
const messageId = '<same-id@example.invalid>';

function eml(body: string, id = messageId, attachmentCount = 0): Buffer {
	const headers = [
		'From: Sender <sender@example.invalid>',
		`To: ${mailbox}`,
		'Date: Tue, 14 Jul 2020 12:00:00 +0000',
		`Message-ID: ${id}`,
		'Subject: Deduplication integration test',
		'MIME-Version: 1.0',
	];

	if (attachmentCount === 0) {
		return Buffer.from(
			[...headers, 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n')
		);
	}

	const boundary = 'openarchiver-dedup-test-boundary';
	const lines = [
		...headers,
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
		'',
		`--${boundary}`,
		'Content-Type: text/plain; charset=utf-8',
		'Content-Transfer-Encoding: 7bit',
		'',
		body,
	];

	for (let index = 0; index < attachmentCount; index++) {
		lines.push(
			`--${boundary}`,
			'Content-Type: application/octet-stream; name="same.bin"',
			'Content-Disposition: attachment; filename="same.bin"',
			'Content-Transfer-Encoding: base64',
			'',
			'AQIDBA=='
		);
	}

	lines.push(`--${boundary}--`, '');
	return Buffer.from(lines.join('\r\n'));
}

async function writeZip(entries: { name: string; content: Buffer }[]): Promise<string> {
	const zipPath = join(testRoot, `${randomUUID()}.zip`);
	const output = createWriteStream(zipPath);
	const zip = archiver('zip', { zlib: { level: 0 } });

	await new Promise<void>((resolve, reject) => {
		output.once('close', resolve);
		output.once('error', reject);
		zip.once('error', reject);
		zip.pipe(output);
		for (const entry of entries) {
			zip.append(entry.content, { name: entry.name });
		}
		void zip.finalize().catch(reject);
	});

	return zipPath;
}

async function createSource(name: string, preserveOriginalFile = false) {
	const [source] = await db
		.insert(ingestionSources)
		.values({
			name: `${name}-${randomUUID()}`,
			provider: 'eml_import',
			status: 'imported',
			preserveOriginalFile,
		})
		.returning();
	sourceIds.push(source.id);
	return source;
}

async function ingestZip(
	zipPath: string,
	source: (typeof ingestionSources)['$inferSelect'],
	beforeProcess?: (email: any) => Promise<void>
) {
	const connector = new EMLConnector(
		{ type: 'eml_import', localFilePath: zipPath },
		{ preserveOriginalFile: source.preserveOriginalFile }
	);
	const service = new IngestionService();
	const results = [];

	for await (const email of connector.fetchEmails(mailbox)) {
		if (!email) continue;
		await beforeProcess?.(email);
		results.push(await service.processEmail(email, source as any, storage, mailbox));
	}

	return results;
}

async function rowsFor(sourceId: string, id = messageId) {
	return db
		.select()
		.from(archivedEmails)
		.where(
			and(
				eq(archivedEmails.ingestionSourceId, sourceId),
				eq(archivedEmails.messageIdHeader, id)
			)
		);
}

async function seedLegacyRow(email: any, source: (typeof ingestionSources)['$inferSelect']) {
	const raw = await readFile(email.tempFilePath);
	const storedEml = source.preserveOriginalFile
		? raw
		: await stripAttachmentsFromEml(raw, email.receivedAt);
	const storagePath = `open-archiver/${source.id}/emails/${email.id}.eml`;
	await storage.put(storagePath, storedEml, { overwrite: false });

	const [legacyRow] = await db
		.insert(archivedEmails)
		.values({
			ingestionSourceId: source.id,
			userEmail: mailbox,
			messageIdHeader: email.id,
			providerMessageId: email.id,
			sentAt: email.receivedAt,
			subject: email.subject,
			senderName: email.from[0]?.name,
			senderEmail: email.from[0]?.address ?? 'sender@example.invalid',
			recipients: { to: email.to, cc: email.cc ?? [], bcc: email.bcc ?? [] },
			storagePath,
			storageHashSha256: sha256Hex(storedEml),
			rawContentHashSha256: null,
			sizeBytes: storedEml.length,
			hasAttachments: email.attachments.length > 0,
			path: email.path,
		})
		.returning();

	for (const attachment of email.attachments) {
		const hash = sha256Hex(attachment.content);
		let [storedAttachment] = await db
			.select()
			.from(attachments)
			.where(
				and(
					eq(attachments.ingestionSourceId, source.id),
					eq(attachments.contentHashSha256, hash)
				)
			)
			.limit(1);

		if (!storedAttachment) {
			[storedAttachment] = await db
				.insert(attachments)
				.values({
					filename: attachment.filename,
					mimeType: attachment.contentType,
					sizeBytes: attachment.size,
					contentHashSha256: hash,
					storagePath: `open-archiver/${source.id}/attachments/legacy-${hash}.bin`,
					ingestionSourceId: source.id,
				})
				.returning();
		}

		await db
			.insert(emailAttachments)
			.values({ emailId: legacyRow.id, attachmentId: storedAttachment.id })
			.onConflictDoNothing();
	}
}

after(async () => {
	try {
		if (sourceIds.length > 0) {
			await db.delete(ingestionSources).where(inArray(ingestionSources.id, sourceIds));
		}
	} finally {
		await Promise.all([
			ingestionQueue.close(),
			indexingQueue.close(),
			complianceLifecycleQueue.close(),
		]);
		await db.$client.end();
		await rm(testRoot, { recursive: true, force: true });
	}
});

test('EML ZIP ingestion preserves changed content and only skips proven repeats', async () => {
	const source = await createSource('modern-eml-zip');
	const initialZip = await writeZip([
		{ name: 'Drafts/draft.eml', content: eml('unfinished body') },
		{ name: 'Sent/sent.eml', content: eml('final sent body') },
	]);

	const initialResults = await ingestZip(initialZip, source);
	assert.equal(initialResults.length, 2);
	assert.ok(initialResults.every((result) => result !== null && !('error' in result)));

	const initialRows = await rowsFor(source.id);
	assert.equal(initialRows.length, 2);
	assert.notEqual(initialRows[0].rawContentHashSha256, initialRows[1].rawContentHashSha256);
	assert.deepEqual(await ArchiveMaintenanceService.countDuplicates(source.id), {
		duplicates: 0,
		groups: 0,
		protected: 0,
	});

	const repeatedResults = await ingestZip(initialZip, source);
	assert.deepEqual(repeatedResults, [null, null]);
	assert.equal((await rowsFor(source.id)).length, 2);

	const editedZip = await writeZip([
		{ name: 'Sent/revised.eml', content: eml('sent body with an additional correction') },
	]);
	const editedResults = await ingestZip(editedZip, source);
	assert.ok(editedResults[0] !== null && !('error' in editedResults[0]));

	const rowsAfterEdit = await rowsFor(source.id);
	assert.equal(rowsAfterEdit.length, 3);
	assert.equal(new Set(rowsAfterEdit.map((row) => row.rawContentHashSha256)).size, 3);
	assert.equal(new Set(rowsAfterEdit.map((row) => row.storagePath)).size, 3);

	for (const row of rowsAfterEdit) {
		const stored = await streamToBuffer(await storage.get(row.storagePath));
		assert.equal(sha256Hex(stored), row.storageHashSha256);
	}

	assert.deepEqual(await ArchiveMaintenanceService.countDuplicates(source.id), {
		duplicates: 0,
		groups: 0,
		protected: 0,
	});

	const duplicateOfFirst = rowsAfterEdit[0];
	await db.insert(archivedEmails).values({
		ingestionSourceId: duplicateOfFirst.ingestionSourceId,
		userEmail: duplicateOfFirst.userEmail,
		messageIdHeader: duplicateOfFirst.messageIdHeader,
		providerMessageId: duplicateOfFirst.providerMessageId,
		sentAt: duplicateOfFirst.sentAt,
		subject: duplicateOfFirst.subject,
		senderName: duplicateOfFirst.senderName,
		senderEmail: duplicateOfFirst.senderEmail,
		recipients: duplicateOfFirst.recipients,
		storagePath: duplicateOfFirst.storagePath,
		storageHashSha256: duplicateOfFirst.storageHashSha256,
		rawContentHashSha256: duplicateOfFirst.rawContentHashSha256,
		sizeBytes: duplicateOfFirst.sizeBytes,
		hasAttachments: duplicateOfFirst.hasAttachments,
		path: duplicateOfFirst.path,
	});
	assert.deepEqual(await ArchiveMaintenanceService.countDuplicates(source.id), {
		duplicates: 1,
		groups: 1,
		protected: 0,
	});
});

test('legacy attachment-free EML is deduplicated, while ambiguous legacy attachments are retained', async () => {
	const attachmentFreeSource = await createSource('legacy-eml-no-attachment');
	const attachmentFreeZip = await writeZip([
		{ name: 'mail.eml', content: eml('legacy attachment-free message') },
	]);
	const attachmentFreeResults = await ingestZip(
		attachmentFreeZip,
		attachmentFreeSource,
		(email) => seedLegacyRow(email, attachmentFreeSource)
	);
	assert.deepEqual(attachmentFreeResults, [null]);
	assert.equal((await rowsFor(attachmentFreeSource.id)).length, 1);

	const attachmentSource = await createSource('legacy-eml-with-attachment');
	const attachedEml = eml('legacy message with attachment', messageId, 1);
	const attachedZip = await writeZip([{ name: 'mail.eml', content: attachedEml }]);
	const attachedResults = await ingestZip(attachedZip, attachmentSource, (email) =>
		seedLegacyRow(email, attachmentSource)
	);
	assert.ok(attachedResults[0] !== null && !('error' in attachedResults[0]));
	assert.equal((await rowsFor(attachmentSource.id)).length, 2);
	assert.deepEqual(await ArchiveMaintenanceService.countDuplicates(attachmentSource.id), {
		duplicates: 0,
		groups: 0,
		protected: 0,
	});

	const preserveOriginalSource = await createSource('legacy-preserve-original', true);
	const preserveOriginalZip = await writeZip([
		{ name: 'mail.eml', content: eml('legacy preserved message', messageId, 1) },
	]);
	const preserveOriginalResults = await ingestZip(
		preserveOriginalZip,
		preserveOriginalSource,
		(email) => seedLegacyRow(email, preserveOriginalSource)
	);
	assert.deepEqual(preserveOriginalResults, [null]);
	assert.equal((await rowsFor(preserveOriginalSource.id)).length, 1);
});
