/**
 * Unit test: getThreadId References parsing (#473) + threadId length bound.
 *
 * Runs against the compiled backend (`pnpm build` first):
 *
 *   pnpm --filter @open-archiver/backend test:unit:threadid
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Headers } from 'mailparser';
import { getThreadId } from '../dist/services/ingestion-connectors/helpers/utils.js';

const headers = (input: Record<string, string>): Headers =>
	new Map(Object.entries(input)) as unknown as Headers;

const sfdcId = (n: number): string => `<eMJaD0000${n}TGRIFN00coKb1KrdSGKqQPreRvfpLw@sfdc.net>`;

describe('getThreadId — References parsing (#473)', () => {
	test('space-separated References returns the first message-id', () => {
		const id = getThreadId(headers({ references: '<a@x> <b@x> <c@x>' }));
		assert.equal(id, '<a@x>');
	});

	test('no-whitespace concatenated References returns the first message-id', () => {
		const id = getThreadId(headers({ references: '<a@x><b@x><c@x>' }));
		assert.equal(id, '<a@x>');
	});

	test('Salesforce-style concatenated chain returns the first message-id', () => {
		const chain = `${sfdcId(1)}${sfdcId(2)}${sfdcId(3)}`;
		const id = getThreadId(headers({ references: chain }));
		assert.equal(id, sfdcId(1));
	});

	test('comma-separated References returns the first message-id', () => {
		const id = getThreadId(headers({ references: '<a@x>,<b@x>' }));
		assert.equal(id, '<a@x>');
	});

	test('folded References (CRLF + tab) returns the first message-id', () => {
		const id = getThreadId(headers({ references: '<a@x>\r\n\t<b@x>' }));
		assert.equal(id, '<a@x>');
	});

	test('bare token without angle brackets falls back to the first token', () => {
		const id = getThreadId(headers({ references: 'token-one token-two' }));
		assert.equal(id, 'token-one');
	});

	test('empty References falls through to In-Reply-To', () => {
		const id = getThreadId(headers({ references: '   ', 'in-reply-to': '<reply@x>' }));
		assert.equal(id, '<reply@x>');
	});

	test('concatenated In-Reply-To returns the first message-id', () => {
		const id = getThreadId(headers({ 'in-reply-to': '<a@x><b@x>' }));
		assert.equal(id, '<a@x>');
	});

	test('no threading headers returns undefined', () => {
		assert.equal(getThreadId(headers({})), undefined);
	});

	test('over-long no-whitespace chain yields a single short thread id', () => {
		const chain = Array.from({ length: 200 }, (_, i) => sfdcId(i)).join('');
		assert.ok(Buffer.byteLength(chain) > 8191, `chain is ${Buffer.byteLength(chain)} bytes`);
		const id = getThreadId(headers({ references: chain }));
		assert.equal(id, sfdcId(0));
		assert.ok(Buffer.byteLength(id ?? '') <= 998);
	});
});

describe('threadId length bound (#473 defence in depth)', () => {
	test('boundMessageKey caps an over-long threadId below the index limit', async () => {
		// Importing IngestionService validates backend config at import time.
		// Dummy values are enough: no service is contacted (the DB pool is
		// created lazily), so the suite runs with no .env file present.
		process.env.DATABASE_URL ??= 'postgres://localhost:5432/openarchiver_test';
		process.env.STORAGE_TYPE ??= 'local';
		process.env.STORAGE_LOCAL_ROOT_PATH ??= '/tmp/oa-test-data';
		process.env.ENCRYPTION_KEY ??=
			'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
		process.env.JWT_SECRET ??= 'test-jwt-secret-for-local-unit-test-only';
		const { IngestionService } = await import('../dist/services/IngestionService.js');
		const long = `<${'x'.repeat(20000)}>`;
		const bounded = IngestionService.boundMessageKey(long);
		assert.ok(Buffer.byteLength(bounded) <= 998, `bounded is ${Buffer.byteLength(bounded)} bytes`);
		assert.notEqual(bounded, long);
	});
});
