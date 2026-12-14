import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
	normalizeAttachmentHashes,
	sameArchivedContent,
	sameAttachmentContent,
	sha256Hex,
} from '../dist/helpers/duplicateContent.js';

describe('duplicate content fingerprints', () => {
	test('hashes raw bytes consistently', () => {
		assert.equal(
			sha256Hex(Buffer.from('abc')),
			'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
		);
	});

	test('attachment order and repeated identical parts do not change the signature', () => {
		assert.deepEqual(normalizeAttachmentHashes(['b', 'a', 'a']), ['a', 'b']);
		assert.equal(sameAttachmentContent(['b', 'a', 'a'], ['a', 'b']), true);
		assert.equal(sameAttachmentContent(['a'], ['b']), false);
	});

	test('different original MIME messages are not collapsed even when stored EML hashes match', () => {
		assert.equal(
			sameArchivedContent(
				{
					rawContentHash: 'raw-a',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment'],
				},
				{
					rawContentHash: 'raw-b',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment'],
				}
			),
			false
		);
	});

	test('different attachment contents are never considered duplicates', () => {
		assert.equal(
			sameArchivedContent(
				{
					rawContentHash: 'raw',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment-a'],
				},
				{
					rawContentHash: 'raw',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment-b'],
				}
			),
			false
		);
	});

	test('legacy rows require both stored EML and attachment hashes to match', () => {
		const legacy = {
			rawContentHash: null,
			storedContentHash: 'stored',
			attachmentHashes: ['attachment'],
		};
		assert.equal(sameArchivedContent(legacy, { ...legacy }), true);
		assert.equal(
			sameArchivedContent(legacy, { ...legacy, storedContentHash: 'different' }),
			false
		);
	});
});
