import type { Headers } from 'mailparser';

function getHeaderValue(header: any): string | undefined {
	if (typeof header === 'string') {
		return header;
	}
	if (Array.isArray(header)) {
		return getHeaderValue(header[0]);
	}
	if (typeof header === 'object' && header !== null && 'value' in header) {
		return getHeaderValue(header.value);
	}
	return undefined;
}

/**
 * Extracts the first message-id (`<...>`) from a header value.
 *
 * RFC 5322 defines `References` as a sequence of msg-ids with optional CFWS
 * between them, but real-world mailers do not always separate them: Salesforce
 * (`@sfdc.net`) emits `<id1><id2><id3>` with no whitespace at all, and folded
 * headers use CRLF + tab instead of a plain space. Splitting on `' '` therefore
 * returned the whole header as the thread id (#473) — long chains exceeded the
 * btree index limit (15,824 bytes vs 8,191 max) and the email failed to archive
 * on every retry, while short chains archived with a corrupted thread_id.
 *
 * Falls back to the first whitespace-delimited token when the value carries no
 * angle brackets at all, and to `undefined` when there is nothing usable, so the
 * caller falls through to the next header instead of storing an empty id.
 */
function extractFirstMessageId(value: string): string | undefined {
	const bracketed = value.match(/<[^>]*>/)?.[0];
	if (bracketed) {
		return bracketed;
	}
	const firstToken = value.split(/\s+/)[0]?.trim();
	return firstToken ? firstToken : undefined;
}

export function getThreadId(headers: Headers): string | undefined {
	const referencesHeader = headers.get('references');

	if (referencesHeader) {
		const references = getHeaderValue(referencesHeader);
		if (references) {
			const firstRef = extractFirstMessageId(references);
			if (firstRef) {
				return firstRef;
			}
		}
	}

	const inReplyToHeader = headers.get('in-reply-to');

	if (inReplyToHeader) {
		const inReplyTo = getHeaderValue(inReplyToHeader);
		if (inReplyTo) {
			const firstReplyTo = extractFirstMessageId(inReplyTo);
			if (firstReplyTo) {
				return firstReplyTo;
			}
		}
	}

	const conversationIdHeader = headers.get('conversation-id');

	if (conversationIdHeader) {
		const conversationId = getHeaderValue(conversationIdHeader);
		if (conversationId) {
			return conversationId.trim();
		}
	}

	const messageIdHeader = headers.get('message-id');

	if (messageIdHeader) {
		const messageId = getHeaderValue(messageIdHeader);
		if (messageId) {
			return messageId.trim();
		}
	}
	console.warn('No thread ID found, returning undefined');
	return undefined;
}
