/**
 * Fallback to Windows-1252 when parsing legacy `.eml` files without a `charset` (#523).
 *
 * Historical exports (MailStore Home, Eudora, late 1990s / 2000s) often omit the
 * `Content-Type` header entirely, or declare a `text/*` part without a `charset=`
 * parameter, while the body is encoded in ISO-8859-1 / Windows-1252. Both mailparser
 * and postal-mime decode such a body as UTF-8 by default, so every 8-bit byte becomes
 * the Unicode replacement character (U+FFFD) — umlauts are lost in the UI preview and
 * in the Meilisearch index.
 *
 * This helper rewrites the raw buffer *for parsing only* — the stored `.eml` is
 * never modified — so the parser decodes the body as Windows-1252 instead:
 *
 * - no `Content-Type` header at all: insert
 *   `Content-Type: text/plain; charset=windows-1252` at the end of the header block;
 * - single-part `text/*` `Content-Type` without a `charset=` parameter: append
 *   `; charset=windows-1252` to its value;
 * - `multipart/*`: the same rules are applied to each part, recursively, so nested
 *   multiparts are covered as well.
 *
 * Windows-1252 is used instead of ISO-8859-1 because it is a superset (the 0x80–0x9F
 * range holds printable characters such as € and “ in Windows-1252, control codes in
 * ISO-8859-1), which matches what legacy Windows mailers actually wrote.
 *
 * The buffer is returned unchanged when:
 * - a charset is already declared anywhere in the relevant `Content-Type` header;
 * - the body (or part body) is valid UTF-8 — a charset-less UTF-8 message already
 *   decodes correctly, and forcing Windows-1252 onto it would corrupt it;
 * - the body contains no byte >= 0x80 (pure ASCII decodes identically as UTF-8);
 * - the top-level `Content-Type` is a non-`text/*`, non-`multipart/*` single-part
 *   type, or no header/body separator can be found.
 *
 * Known limitation: `Content-Transfer-Encoding: base64` / `quoted-printable` parts
 * carry ASCII bodies, so the charset of their *decoded* content cannot be checked
 * here — such parts are left alone.
 *
 * Pure function with no imports, so it can also be used from the indexing worker
 * thread (`emailParse.thread.ts`), which must not import config, logger or database
 * modules.
 */

/** Byte value of the first non-ASCII byte. */
const FIRST_NON_ASCII_BYTE = 0x80;

const CRLF = '\r\n';
const LF = '\n';

const HEADER_BODY_SEPARATOR_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const HEADER_BODY_SEPARATOR_LF = Buffer.from('\n\n', 'ascii');

/** Reused decoder for the UTF-8 validity check. `decode` is stateless when not streaming. */
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isValidUtf8(bytes: Buffer): boolean {
	try {
		utf8Decoder.decode(bytes);
		return true;
	} catch {
		return false;
	}
}

interface LogicalHeader {
	name: string;
	/** Byte offset of the first line, relative to the header block. */
	start: number;
	/** Byte offset just past the last line, relative to the header block. */
	end: number;
	/** The header value (everything after the first `:`), including folded lines. */
	value: string;
}

interface HeaderBoundary {
	/** Byte offset where the header/body separator starts. */
	boundary: number;
	/** Length of the separator (`\r\n\r\n` or `\n\n`). */
	separatorLength: number;
}

/** Locates the header/body boundary: the first blank line, CRLF or LF style. */
function findHeaderBoundary(eml: Buffer): HeaderBoundary | null {
	const crlfBoundary = eml.indexOf(HEADER_BODY_SEPARATOR_CRLF);
	const lfBoundary = eml.indexOf(HEADER_BODY_SEPARATOR_LF);
	if (crlfBoundary !== -1 && (lfBoundary === -1 || crlfBoundary <= lfBoundary)) {
		return { boundary: crlfBoundary, separatorLength: HEADER_BODY_SEPARATOR_CRLF.length };
	}
	if (lfBoundary !== -1) {
		return { boundary: lfBoundary, separatorLength: HEADER_BODY_SEPARATOR_LF.length };
	}
	return null;
}

/**
 * Splits a header block into logical headers. A continuation line starts with a
 * space or a tab and belongs to the previous header. Offsets are tracked exactly,
 * so the splice points stay correct even if the block mixes CRLF and LF endings.
 */
function parseHeaders(headerBlock: Buffer): LogicalHeader[] {
	const headerText = headerBlock.toString('ascii');
	const logicalHeaders: LogicalHeader[] = [];
	let pos = 0;
	while (pos <= headerText.length) {
		const nl = headerText.indexOf('\n', pos);
		const lineEnd = nl === -1 ? headerText.length : headerText[nl - 1] === '\r' ? nl - 1 : nl;
		const line = headerText.slice(pos, lineEnd);
		if (line.length > 0 && (line[0] === ' ' || line[0] === '\t') && logicalHeaders.length > 0) {
			// Continuation of the previous header.
			const previous = logicalHeaders[logicalHeaders.length - 1]!;
			previous.end = lineEnd;
			previous.value = headerText.slice(previous.start + previous.name.length + 1, lineEnd);
		} else {
			const colonIndex = line.indexOf(':');
			logicalHeaders.push({
				name: colonIndex === -1 ? line : line.slice(0, colonIndex),
				start: pos,
				end: lineEnd,
				value: colonIndex === -1 ? '' : line.slice(colonIndex + 1),
			});
		}
		if (nl === -1) {
			break;
		}
		pos = nl + 1;
	}
	return logicalHeaders;
}

function findContentType(headers: LogicalHeader[]): LogicalHeader | undefined {
	return headers.find((header) => header.name.toLowerCase() === 'content-type');
}

/** Extracts the `boundary=` parameter from a `Content-Type` value, if present. */
function boundaryOf(contentTypeValue: string): string | null {
	const match = /boundary\s*=\s*("(?:[^"\\]|\\.)*"|[^;\s]+)/i.exec(contentTypeValue);
	if (!match) {
		return null;
	}
	let boundary = match[1]!;
	if (boundary.startsWith('"') && boundary.endsWith('"')) {
		boundary = boundary.slice(1, -1).replace(/\\(.)/g, '$1');
	}
	return boundary === '' ? null : boundary;
}

/**
 * Applies the fallback to each part of a `multipart/*` body, recursing into nested
 * multiparts. Delimiter lines, preamble and epilogue are preserved byte-for-byte;
 * only part contents are (potentially) rewritten.
 */
function ensureMultipartCharset(
	eml: Buffer,
	headerBoundary: HeaderBoundary,
	boundaryValue: string
): Buffer {
	const bodyStart = headerBoundary.boundary + headerBoundary.separatorLength;
	const body = eml.subarray(bodyStart);
	const delimiter = Buffer.from(`--${boundaryValue}`, 'ascii');

	interface DelimiterLine {
		/** Offset of the `--boundary` start, relative to the body. */
		start: number;
		/** Offset just past the delimiter line's line ending, relative to the body. */
		contentStart: number;
		/** Whether this is the closing (`--boundary--`) delimiter. */
		closing: boolean;
	}
	const delimiters: DelimiterLine[] = [];
	let searchFrom = 0;
	for (;;) {
		const at = body.indexOf(delimiter, searchFrom);
		if (at === -1) {
			break;
		}
		// A delimiter must start a line: at the body start or right after `\n`.
		if (at !== 0 && body[at - 1] !== 0x0a) {
			searchFrom = at + delimiter.length;
			continue;
		}
		let lineEnd = at + delimiter.length;
		// Optional transport padding (spaces/tabs) before the line ending.
		while (lineEnd < body.length && (body[lineEnd] === 0x20 || body[lineEnd] === 0x09)) {
			lineEnd++;
		}
		let closing = false;
		if (body[lineEnd] === 0x2d && body[lineEnd + 1] === 0x2d) {
			closing = true;
			lineEnd += 2;
			while (lineEnd < body.length && (body[lineEnd] === 0x20 || body[lineEnd] === 0x09)) {
				lineEnd++;
			}
		}
		// The line must end with CRLF, LF, or the end of the body.
		if (lineEnd < body.length && body[lineEnd] !== 0x0a) {
			searchFrom = at + delimiter.length;
			continue;
		}
		const contentStart = lineEnd < body.length ? lineEnd + 1 : body.length;
		delimiters.push({ start: at, contentStart, closing });
		if (closing) {
			break;
		}
		searchFrom = contentStart;
	}

	if (delimiters.length === 0) {
		return eml;
	}

	// The CRLF immediately before a delimiter belongs to the delimiter (RFC 2046
	// §5.1.1), so each part ends just before it.
	const partEndBefore = (delimiterStart: number): number => {
		if (delimiterStart > 0 && body[delimiterStart - 1] === 0x0a) {
			return body[delimiterStart - 2] === 0x0d ? delimiterStart - 2 : delimiterStart - 1;
		}
		return delimiterStart;
	};

	const chunks: Buffer[] = [];
	let cursor = 0; // offset in `eml` up to which output has been emitted
	let changed = false;
	for (let i = 0; i < delimiters.length; i++) {
		const delimiterLine = delimiters[i]!;
		if (delimiterLine.closing) {
			break;
		}
		const next = delimiters[i + 1];
		if (!next) {
			break;
		}
		const partStart = bodyStart + delimiterLine.contentStart;
		const partEnd = bodyStart + partEndBefore(next.start);
		const fixedPart = ensureLegacyCharset(eml.subarray(partStart, partEnd));
		if (!fixedPart.equals(eml.subarray(partStart, partEnd))) {
			changed = true;
		}
		chunks.push(eml.subarray(cursor, partStart), fixedPart);
		cursor = partEnd;
	}
	if (!changed) {
		return eml;
	}
	chunks.push(eml.subarray(cursor));
	return Buffer.concat(chunks);
}

export function ensureLegacyCharset(eml: Buffer): Buffer {
	const headerBoundary = findHeaderBoundary(eml);
	if (!headerBoundary) {
		return eml;
	}
	const headerBlock = eml.subarray(0, headerBoundary.boundary);
	const lineEnding = headerBlock.includes(CRLF) ? CRLF : LF;
	const headers = parseHeaders(headerBlock);
	const contentType = findContentType(headers);

	if (contentType) {
		const mediaType = contentType.value.trim().toLowerCase();
		if (mediaType.startsWith('multipart/')) {
			const boundaryValue = boundaryOf(contentType.value);
			if (!boundaryValue) {
				return eml;
			}
			return ensureMultipartCharset(eml, headerBoundary, boundaryValue);
		}
		if (/charset\s*=/i.test(contentType.value)) {
			return eml;
		}
		if (!mediaType.startsWith('text/')) {
			return eml;
		}
		// Single-part text/* without a charset: append the fallback to its value.
		const body = eml.subarray(headerBoundary.boundary + headerBoundary.separatorLength);
		if (!isValidUtf8(body)) {
			const appended = Buffer.from('; charset=windows-1252', 'ascii');
			return Buffer.concat([
				eml.subarray(0, contentType.end),
				appended,
				eml.subarray(contentType.end),
			]);
		}
		return eml;
	}

	// No Content-Type at all: declare the body as Windows-1252 plain text, unless
	// the body is already valid UTF-8 (it decodes correctly as-is).
	const body = eml.subarray(headerBoundary.boundary + headerBoundary.separatorLength);
	if (isValidUtf8(body)) {
		return eml;
	}
	// The line ending that terminates the last header line is the first half of
	// the header/body separator, so the new header is prefixed with one; the
	// separator itself then terminates it and provides the blank line.
	const inserted = Buffer.from(
		`${lineEnding}Content-Type: text/plain; charset=windows-1252`,
		'ascii'
	);
	return Buffer.concat([
		eml.subarray(0, headerBoundary.boundary),
		inserted,
		eml.subarray(headerBoundary.boundary),
	]);
}
