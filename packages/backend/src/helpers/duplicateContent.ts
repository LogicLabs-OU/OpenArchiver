import { createHash } from 'crypto';

export interface ArchivedContentFingerprint {
	/** SHA-256 of the original MIME message. Null for rows archived before this was stored. */
	rawContentHash: string | null;
	/** SHA-256 of the exact EML object stored in the archive. */
	storedContentHash: string;
	/** Content hashes of separately stored attachments. */
	attachmentHashes: readonly string[];
}

export function sha256Hex(content: Uint8Array): string {
	return createHash('sha256').update(content).digest('hex');
}

/**
 * Attachment rows are content-deduplicated, so a message's attachment identity is a set of
 * content hashes rather than the order or multiplicity in which the MIME parts appeared.
 */
export function normalizeAttachmentHashes(hashes: Iterable<string>): string[] {
	return [...new Set(hashes)].sort();
}

export function sameAttachmentContent(left: Iterable<string>, right: Iterable<string>): boolean {
	const a = normalizeAttachmentHashes(left);
	const b = normalizeAttachmentHashes(right);
	return a.length === b.length && a.every((hash, index) => hash === b[index]);
}

/**
 * Compare only evidence that is persisted for both messages. New rows use the original MIME hash,
 * which includes headers and all attachments. For older rows without it, fall back to the exact
 * stored EML hash plus attachment hashes; this is deliberately conservative and may retain a
 * duplicate rather than discard a message whose original content cannot be proven equal.
 */
export function sameArchivedContent(
	left: ArchivedContentFingerprint,
	right: ArchivedContentFingerprint
): boolean {
	if (!sameAttachmentContent(left.attachmentHashes, right.attachmentHashes)) {
		return false;
	}

	if (left.rawContentHash && right.rawContentHash) {
		return left.rawContentHash === right.rawContentHash;
	}

	return left.storedContentHash === right.storedContentHash;
}
