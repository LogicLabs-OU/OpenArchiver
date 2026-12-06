/**
 * Unit test: Windows-1252 fallback for legacy `.eml` files without a `charset` (#523).
 *
 * Runs against the compiled backend (`pnpm build` first):
 *
 *   pnpm --filter @open-archiver/backend build
 *   node --test test/emlCharset.test.mts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import { ensureLegacyCharset } from '../dist/helpers/emlCharset.js';
import { stripAttachmentsFromEml } from '../dist/helpers/emlUtils.js';

/** The minimal repro from issue #523, encoded as ISO-8859-1 bytes. */
const legacyEml = (lineEnding: string): Buffer =>
	Buffer.from(
		[
			'To: recipient@example.com',
			'From: sender@example.com',
			'Subject: Test Umlaute',
			'Cc: ',
			'Bcc: ',
			'X-Attachments:',
			'',
			'Hallo, ich schreibe wegen der Rückgabe und persönlicher Übergabe. Mal sehen wie wir´s machen.',
			'',
		].join(lineEnding),
		'latin1'
	);

describe('ensureLegacyCharset', () => {
	test('issue #523: inserts a windows-1252 Content-Type when none is declared', async () => {
		const eml = legacyEml('\n');
		const fixed = ensureLegacyCharset(eml);
		assert.notEqual(fixed, eml);
		assert.match(fixed.toString('latin1'), /Content-Type: text\/plain; charset=windows-1252/);

		const parsed = await simpleParser(fixed);
		assert.equal((parsed.text || '').includes('\uFFFD'), false);
		assert.match(parsed.text || '', /Rückgabe/);
		assert.match(parsed.text || '', /persönlicher Übergabe/);
	});

	test('issue #523 as-is: mailparser alone loses the umlauts (guards the repro)', async () => {
		const parsed = await simpleParser(legacyEml('\n'));
		assert.equal((parsed.text || '').includes('\uFFFD'), true);
		assert.equal((parsed.text || '').includes('Rückgabe'), false);
	});

	test('CRLF messages get a CRLF header inserted', async () => {
		const fixed = ensureLegacyCharset(legacyEml('\r\n'));
		assert.match(
			fixed.toString('latin1'),
			/Content-Type: text\/plain; charset=windows-1252\r\n/
		);
		const parsed = await simpleParser(fixed);
		assert.match(parsed.text || '', /Rückgabe/);
	});

	test('pure-ASCII body without Content-Type is returned unchanged', () => {
		const eml = Buffer.from('From: a@example.com\nSubject: hi\n\nHello world\n', 'ascii');
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('text/plain without charset gets charset appended and decodes', async () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: text/plain\n\nRückgabe\n',
			'latin1'
		);
		const fixed = ensureLegacyCharset(eml);
		assert.match(fixed.toString('latin1'), /Content-Type: text\/plain; charset=windows-1252/);
		const parsed = await simpleParser(fixed);
		assert.match(parsed.text || '', /Rückgabe/);
	});

	test('text/html without charset gets charset appended', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: text/html\n\n<p>Rückgabe</p>\n',
			'latin1'
		);
		assert.match(
			ensureLegacyCharset(eml).toString('latin1'),
			/Content-Type: text\/html; charset=windows-1252/
		);
	});

	test('declared charset is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: text/plain; charset="utf-8"\n\nRückgabe\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('lowercase content-type and CHARSET= are recognised', () => {
		const eml = Buffer.from(
			'from: a@example.com\ncontent-type: text/plain; CHARSET=UTF-8\n\nRückgabe\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('folded Content-Type with charset on the continuation line is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: text/plain;\n charset=utf-8\n\nRückgabe\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('folded Content-Type without charset gets charset appended to its last line', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: text/plain;\n format=flowed\n\nRückgabe\n',
			'latin1'
		);
		const fixed = ensureLegacyCharset(eml).toString('latin1');
		assert.match(fixed, / format=flowed; charset=windows-1252/);
	});

	test('valid UTF-8 body without Content-Type is left alone', async () => {
		// The same words, but encoded as UTF-8: forcing windows-1252 onto them
		// would corrupt them, so the helper must not touch the message.
		const eml = Buffer.from(
			'From: a@example.com\nSubject: Test Umlaute\n\nRückgabe und persönliche Übergabe\n',
			'utf-8'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
		const parsed = await simpleParser(eml);
		assert.match(parsed.text || '', /Rückgabe/);
	});

	test('multipart part without charset gets the fallback, nested parts included', async () => {
		const eml = Buffer.from(
			'From: sender@example.com\n' +
				'To: recipient@example.com\n' +
				'Subject: Test Umlaute\n' +
				'Content-Type: multipart/mixed; boundary="b"\n' +
				'MIME-Version: 1.0\n' +
				'\n' +
				'--b\n' +
				'Content-Type: multipart/alternative; boundary="a"\n' +
				'\n' +
				'--a\n' +
				'Content-Type: text/plain\n' +
				'\n' +
				'Hallo, ich schreibe wegen der Rückgabe und persönlicher Übergabe.\n' +
				'--a--\n' +
				'--b\n' +
				'Content-Type: text/plain; name="note.txt"\n' +
				'Content-Disposition: attachment; filename="note.txt"\n' +
				'\n' +
				'attachment body\n' +
				'--b--\n',
			'latin1'
		);
		const fixed = ensureLegacyCharset(eml);
		assert.notEqual(fixed, eml);
		const parsed = await simpleParser(fixed);
		assert.equal((parsed.text || '').includes('\uFFFD'), false);
		assert.match(parsed.text || '', /Rückgabe/);
	});

	test('multipart part with a declared charset is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: multipart/mixed; boundary="b"\n\n--b\nContent-Type: text/plain; charset=utf-8\n\nRückgabe\n--b--\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('multipart part with a valid UTF-8 body is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: multipart/mixed; boundary="b"\n\n--b\nContent-Type: text/plain\n\nRückgabe\n--b--\n',
			'utf-8'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('multipart without a boundary parameter is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: multipart/mixed\n\nRückgabe\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('non-text single-part Content-Type is left alone', () => {
		const eml = Buffer.from(
			'From: a@example.com\nContent-Type: application/octet-stream\n\nRückgabe\n',
			'latin1'
		);
		assert.equal(ensureLegacyCharset(eml), eml);
	});

	test('message without a header/body separator is left alone', () => {
		const eml = Buffer.from('From: a@example.com\nSubject: Rückgabe', 'latin1');
		assert.equal(ensureLegacyCharset(eml), eml);
	});
});

describe('stripAttachmentsFromEml with a legacy multipart message', () => {
	test('rebuilding the .eml preserves umlauts instead of baking in U+FFFD', async () => {
		const eml = Buffer.from(
			'From: sender@example.com\n' +
				'To: recipient@example.com\n' +
				'Subject: Test Umlaute\n' +
				'Content-Type: multipart/mixed; boundary="b"\n' +
				'MIME-Version: 1.0\n' +
				'\n' +
				'--b\n' +
				'Content-Type: text/plain\n' +
				'\n' +
				'Hallo, ich schreibe wegen der Rückgabe und persönlicher Übergabe.\n' +
				'--b\n' +
				'Content-Type: text/plain; name="note.txt"\n' +
				'Content-Disposition: attachment; filename="note.txt"\n' +
				'\n' +
				'attachment body\n' +
				'--b--\n',
			'latin1'
		);
		// The non-inline attachment is stripped, so the message is rebuilt.
		const rebuilt = await stripAttachmentsFromEml(eml);
		assert.equal(rebuilt.equals(eml), false);
		const parsed = await simpleParser(rebuilt);
		assert.equal((parsed.text || '').includes('\uFFFD'), false);
		assert.match(parsed.text || '', /Rückgabe/);
	});
});
