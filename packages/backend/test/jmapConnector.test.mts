/**
 * Unit test: the JMAP connector's duplicate check before the download.
 *
 * Runs against the compiled backend (`pnpm build` first), with a small JMAP server on localhost:
 *
 *   pnpm --filter @open-archiver/backend test:unit:jmap
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { unlink } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

// Read when the backend's config is loaded, so they are set before the import below.
process.env.STORAGE_TYPE ??= 'local';
process.env.STORAGE_LOCAL_ROOT_PATH ??= '/tmp';
process.env.LOG_LEVEL ??= 'silent';

const { JmapConnector } = await import('../dist/services/ingestion-connectors/JmapConnector.js');

const MAIL = 'urn:ietf:params:jmap:mail';

/** `messageId` is what the server reports: no angle brackets, or null without the header. */
const emails = [
	{ id: 'archived-copy', messageId: ['archived@example.com'] },
	{ id: 'new', messageId: ['new@example.com'] },
	{ id: 'no-message-id', messageId: null },
];

const answer = (name: string, args: Record<string, any>) => {
	if (name === 'Mailbox/get') {
		return { list: [{ id: 'inbox', name: 'Inbox', parentId: null, role: 'inbox' }] };
	}
	if (name === 'Email/query') {
		return { ids: args.anchor ? [] : emails.map((email) => email.id) };
	}
	return {
		state: 'state-1',
		list: emails
			.filter((email) => args.ids.includes(email.id))
			.map((email) => ({ ...email, blobId: email.id, mailboxIds: { inbox: true } })),
	};
};

describe('JmapConnector duplicate check', () => {
	let server: Server;
	let origin: string;
	const downloaded: string[] = [];

	before(async () => {
		server = createServer((req, res) => {
			const url = req.url ?? '';
			if (url.startsWith('/download/')) {
				const id = url.slice('/download/'.length);
				downloaded.push(id);
				res.end(`Subject: ${id}\r\n\r\nHello\r\n`);
				return;
			}
			res.setHeader('Content-Type', 'application/json');
			if (url === '/.well-known/jmap') {
				res.end(
					JSON.stringify({
						capabilities: { [MAIL]: {} },
						primaryAccounts: { [MAIL]: 'account' },
						apiUrl: `${origin}/api`,
						downloadUrl: `${origin}/download/{blobId}`,
					})
				);
				return;
			}
			let body = '';
			req.on('data', (chunk) => (body += chunk));
			req.on('end', () => {
				const { methodCalls } = JSON.parse(body);
				res.end(
					JSON.stringify({
						methodResponses: methodCalls.map(
							([name, args, callId]: [string, Record<string, any>, string]) => [
								name,
								answer(name, args),
								callId,
							]
						),
					})
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	after(() => {
		server.closeAllConnections();
		server.close();
	});

	test('an archived message is recognised by its Message-ID and not downloaded again', async () => {
		// The archive keeps the header value as the message carries it, with angle brackets.
		const archived = new Set(['<archived@example.com>']);
		const checked: [string, string | undefined][] = [];
		const connector = new JmapConnector({
			type: 'jmap',
			serverUrl: origin,
			username: 'user@example.com',
			authMethod: 'token',
			token: 'token',
		});

		for await (const email of connector.fetchEmails(
			'user@example.com',
			null,
			async (id: string, internetMessageId?: string) => {
				checked.push([id, internetMessageId]);
				return internetMessageId !== undefined && archived.has(internetMessageId);
			}
		)) {
			if (email?.tempFilePath) {
				await unlink(email.tempFilePath);
			}
		}

		assert.deepEqual(checked, [
			['archived-copy', '<archived@example.com>'],
			['new', '<new@example.com>'],
			['no-message-id', undefined],
		]);
		assert.deepEqual(downloaded, ['new', 'no-message-id']);
	});
});
