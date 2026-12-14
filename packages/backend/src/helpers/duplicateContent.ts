import { createHash } from 'crypto';

export interface ArchivedContentFingerprint {
	/** SHA-256 of the original MIME message. Null for rows archived before this was stored. */
	rawContentHash: string | null;
	/** SHA-256 of the exact EML object stored in the archive. */
	storedContentHash: string;
	/** Content hashes of separately stored attachments. */
	attachmentHashes: readonly string[];
	/** Whether the archived message had any attachments. */
	hasAttachments: boolean;
}

export function sha256Hex(content: Uint8Array): string {
	return createHash('sha256').update(content).digest('hex');
}

/**
 * Attachment rows are content-deduplicated, so their hashes describe a set. New messages also
 * carry a hash of the original MIME bytes; legacy rows with attachments cannot use this set alone
 * because it does not retain repeated-part multiplicity.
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
 * which includes headers and all attachments. For older rows, the stored EML is sufficient only
 * when both rows are known to be attachment-free. Legacy attachment links lose repeated-part
 * multiplicity, so those rows cannot safely be collapsed based on their stored representation.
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

	if (left.hasAttachments || right.hasAttachments) {
		return false;
	}

	return left.storedContentHash === right.storedContentHash;
}
