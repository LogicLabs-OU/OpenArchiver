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
					hasAttachments: true,
				},
				{
					rawContentHash: 'raw-b',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment'],
					hasAttachments: true,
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
					hasAttachments: true,
				},
				{
					rawContentHash: 'raw',
					storedContentHash: 'stored',
					attachmentHashes: ['attachment-b'],
					hasAttachments: true,
				}
			),
			false
		);
	});

	test('legacy attachment-free rows can be compared by their exact stored EML hash', () => {
		const legacy = {
			rawContentHash: null,
			storedContentHash: 'stored',
			attachmentHashes: [],
			hasAttachments: false,
		};
		assert.equal(sameArchivedContent(legacy, { ...legacy }), true);
		assert.equal(
			sameArchivedContent(legacy, { ...legacy, storedContentHash: 'different' }),
			false
		);
	});

	test('legacy attachment rows are retained when repeated-part multiplicity is unknown', () => {
		const legacy = {
			rawContentHash: null,
			storedContentHash: 'stored',
			attachmentHashes: ['attachment'],
			hasAttachments: true,
		};
		assert.equal(
			sameArchivedContent(legacy, {
				...legacy,
				attachmentHashes: ['attachment', 'attachment'],
			}),
			false
		);
	});
});
