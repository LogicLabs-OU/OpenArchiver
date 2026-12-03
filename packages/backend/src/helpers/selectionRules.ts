import type {
	IngestionProvider,
	IngestionSelectionRules,
	MailboxSkipCondition,
	MailboxUser,
} from '@open-archiver/types';
import { RE2JS } from 're2js';
import { normalizeEmailAddress } from './emailAddress';

/**
 * Per-source selection rules: which mailboxes, folders and tags an ingestion source archives.
 *
 * One pattern syntax serves all three, always case-insensitive:
 * - plain text matches exactly (`info@example.com`, `Newsletters`);
 * - `*` matches any run of characters, `/` included, and `?` one character (`*@old.example.com`,
 *   `Archive/*`);
 * - text between slashes is a regular expression (`/^(noreply|bounce)\d*@/`), searched anywhere
 *   in the value unless the expression anchors itself.
 *
 * Exclude wins over include, a skip condition wins over include, and an empty include list means
 * everything. Rules only decide what is fetched from now on; nothing archived is ever removed.
 *
 * Patterns are written by administrators, but the values they are tested against are not: folder
 * names, Gmail labels and zip directories come from mailbox users and uploaded files. A pattern
 * that can backtrack would let one oddly named folder block the worker's event loop, so neither
 * kind uses a backtracking engine. Wildcards go through `globMatch`, which never revisits more
 * than pattern length x value length positions, and regular expressions through RE2 (`re2js`),
 * which matches in linear time and refuses lookahead and backreferences outright. Values are also
 * cut to `MAX_VALUE_LENGTH` characters, and patterns and lists have size limits checked at save.
 */

export const MAX_PATTERN_LENGTH = 200;
export const MAX_PATTERNS_PER_LIST = 200;
export const MAX_VALUE_LENGTH = 1000;

const SKIP_CONDITIONS: readonly MailboxSkipCondition[] = [
	'disabled',
	'shared',
	'room',
	'equipment',
];

/** The mailbox kinds a skip condition can name; they come from the mailbox registry. */
export type RegistryMailboxKind = 'user' | 'shared' | 'room' | 'equipment' | 'unknown';

export type Matcher = (value: string) => boolean;

/** Thrown on save for rules that do not validate, so the API can answer 400 rather than 500. */
export class InvalidSelectionRulesError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InvalidSelectionRulesError';
	}
}

/**
 * Whether `value` matches the wildcard `pattern` as a whole: `*` is any run of characters, `?` is
 * exactly one, everything else is literal. Both arguments must already be lowercased.
 *
 * The usual greedy walk with one remembered star. On a mismatch it only ever moves back to the
 * position after the most recent `*`, never further, so a pattern full of stars cannot explode the
 * way `.*.*.*` does in a backtracking regex engine.
 */
export function globMatch(pattern: string, value: string): boolean {
	let p = 0;
	let v = 0;
	let starAt = -1;
	let resumeAt = 0;

	while (v < value.length) {
		if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
			p++;
			v++;
		} else if (p < pattern.length && pattern[p] === '*') {
			starAt = p++;
			resumeAt = v;
		} else if (starAt !== -1) {
			p = starAt + 1;
			v = ++resumeAt;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === '*') {
		p++;
	}
	return p === pattern.length;
}

/**
 * Compiles one pattern. Throws with a message naming the pattern when it cannot be compiled, so
 * a save can refuse it and a job can fail with a readable reason.
 */
export function compilePattern(pattern: string): Matcher {
	const trimmed = pattern.trim();

	if (trimmed.length >= 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
		let regex: RE2JS;
		try {
			regex = RE2JS.compile(trimmed.slice(1, -1), RE2JS.CASE_INSENSITIVE);
		} catch (error) {
			throw new Error(
				`Invalid regular expression ${trimmed}: ${error instanceof Error ? error.message : String(error)}`
			);
		}
		return (value: string) => regex.matcher(value.slice(0, MAX_VALUE_LENGTH)).find();
	}

	const lowered = trimmed.toLowerCase();
	return (value: string) => globMatch(lowered, value.slice(0, MAX_VALUE_LENGTH).toLowerCase());
}

const anyMatch = (matchers: Matcher[], values: string[]): boolean =>
	matchers.some((matches) => values.some((value) => matches(value)));

export interface CompiledSelectionRules {
	mailboxInclude: Matcher[];
	mailboxExclude: Matcher[];
	skipIf: Set<MailboxSkipCondition>;
	folderInclude: Matcher[];
	folderExclude: Matcher[];
	tagExclude: Matcher[];
}

/**
 * Checks and normalizes rules as they arrive from a client: patterns trimmed, blank ones dropped,
 * lists and conditions deduplicated, unknown keys left out. Returns null for rules that select
 * nothing in particular, so "no rules" has one stored form.
 */
export function validateSelectionRules(
	input: unknown
): { ok: true; rules: IngestionSelectionRules | null } | { ok: false; message: string } {
	if (input === null || input === undefined) {
		return { ok: true, rules: null };
	}
	if (typeof input !== 'object' || Array.isArray(input)) {
		return { ok: false, message: 'selectionRules must be an object.' };
	}
	const raw = input as Record<string, any>;

	const readList = (value: unknown, name: string): string[] => {
		if (value === undefined || value === null) {
			return [];
		}
		if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
			throw new Error(`${name} must be a list of text patterns.`);
		}
		const patterns = [...new Set(value.map((entry: string) => entry.trim()))].filter(
			(entry) => entry.length > 0
		);
		if (patterns.length > MAX_PATTERNS_PER_LIST) {
			throw new Error(`${name} has more than ${MAX_PATTERNS_PER_LIST} patterns.`);
		}
		for (const pattern of patterns) {
			if (pattern.length > MAX_PATTERN_LENGTH) {
				throw new Error(
					`A pattern in ${name} is longer than ${MAX_PATTERN_LENGTH} characters.`
				);
			}
			compilePattern(pattern);
		}
		return patterns;
	};

	try {
		const mailboxes = raw.mailboxes ?? {};
		const folders = raw.folders ?? {};
		const tags = raw.tags ?? {};

		const skipIfRaw = mailboxes.skipIf ?? [];
		if (
			!Array.isArray(skipIfRaw) ||
			skipIfRaw.some((entry) => !SKIP_CONDITIONS.includes(entry))
		) {
			throw new Error(`mailboxes.skipIf may only contain: ${SKIP_CONDITIONS.join(', ')}.`);
		}

		const rules: IngestionSelectionRules = {};
		const mailboxInclude = readList(mailboxes.include, 'mailboxes.include');
		const mailboxExclude = readList(mailboxes.exclude, 'mailboxes.exclude');
		const skipIf = [...new Set(skipIfRaw as MailboxSkipCondition[])];
		if (mailboxInclude.length || mailboxExclude.length || skipIf.length) {
			rules.mailboxes = {
				...(mailboxInclude.length ? { include: mailboxInclude } : {}),
				...(mailboxExclude.length ? { exclude: mailboxExclude } : {}),
				...(skipIf.length ? { skipIf } : {}),
			};
		}

		const folderInclude = readList(folders.include, 'folders.include');
		const folderExclude = readList(folders.exclude, 'folders.exclude');
		if (folderInclude.length || folderExclude.length) {
			rules.folders = {
				...(folderInclude.length ? { include: folderInclude } : {}),
				...(folderExclude.length ? { exclude: folderExclude } : {}),
			};
		}

		const tagExclude = readList(tags.exclude, 'tags.exclude');
		if (tagExclude.length) {
			rules.tags = { exclude: tagExclude };
		}

		return { ok: true, rules: Object.keys(rules).length ? rules : null };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Compiles stored rules for use in a job. Returns null when there is nothing to apply, so the
 * common case costs one null check per message. Throws on a pattern that does not compile: the
 * save path refuses such patterns, so one here was written around it, and archiving everything
 * or nothing in its place would both be wrong.
 */
export function compileSelectionRules(
	rules: IngestionSelectionRules | null | undefined
): CompiledSelectionRules | null {
	if (!rules) {
		return null;
	}
	const compiled: CompiledSelectionRules = {
		mailboxInclude: (rules.mailboxes?.include ?? []).map(compilePattern),
		mailboxExclude: (rules.mailboxes?.exclude ?? []).map(compilePattern),
		skipIf: new Set(rules.mailboxes?.skipIf ?? []),
		folderInclude: (rules.folders?.include ?? []).map(compilePattern),
		folderExclude: (rules.folders?.exclude ?? []).map(compilePattern),
		tagExclude: (rules.tags?.exclude ?? []).map(compilePattern),
	};
	const empty =
		compiled.mailboxInclude.length === 0 &&
		compiled.mailboxExclude.length === 0 &&
		compiled.skipIf.size === 0 &&
		compiled.folderInclude.length === 0 &&
		compiled.folderExclude.length === 0 &&
		compiled.tagExclude.length === 0;
	return empty ? null : compiled;
}

/**
 * Whether a source's rules depend on knowing what type each mailbox is. On Microsoft 365 every
 * skip condition does, `disabled` included, because it only applies to a person's mailbox. On
 * other providers only the type conditions themselves do.
 */
export function rulesNeedMailboxTypes(
	provider: IngestionProvider,
	rules: IngestionSelectionRules | null | undefined
): boolean {
	const skipIf = rules?.mailboxes?.skipIf ?? [];
	return provider === 'microsoft_365'
		? skipIf.length > 0
		: skipIf.some((condition) => condition !== 'disabled');
}

/**
 * What is known about one mailbox's type. `kind` is set only when Exchange or an administrator
 * has stated it; `checked` says whether Exchange has been asked at all, answer or not.
 */
export interface StatedMailboxType {
	kind?: RegistryMailboxKind;
	checked: boolean;
}

export interface MailboxSelection {
	selected: MailboxUser[];
	skipped: { address: string; reason: string }[];
	/** Microsoft mailboxes held back until Exchange has reported their type. */
	waiting: string[];
}

/**
 * Splits a directory listing into the mailboxes to archive and the ones the rules leave out.
 * A pattern is tested against the primary address and every alias.
 *
 * `kindByAddress` holds what Exchange or an administrator has stated a mailbox to be (see
 * MailboxRegistryService.kindsByAddress); an address missing from it, or a fact the provider did
 * not report, never skips a mailbox.
 *
 * `disabled` on Microsoft 365 needs the mailbox to be known as a person's. Exchange backs every
 * shared, room and equipment mailbox with a disabled account, so `accountEnabled === false` on
 * its own would leave all of them out as well. Google has no such mailboxes: a suspended or
 * archived user is what the condition says.
 */
export function selectMailboxes(
	rules: CompiledSelectionRules | null,
	users: MailboxUser[],
	types: Map<string, StatedMailboxType> = new Map(),
	provider?: IngestionProvider
): MailboxSelection {
	if (!rules) {
		return { selected: users, skipped: [], waiting: [] };
	}

	const selected: MailboxUser[] = [];
	const skipped: { address: string; reason: string }[] = [];
	const waiting: string[] = [];
	const skipsByType =
		rules.skipIf.has('shared') || rules.skipIf.has('room') || rules.skipIf.has('equipment');

	for (const user of users) {
		const address = normalizeEmailAddress(user.primaryEmail);
		const addresses = [address, ...(user.directory?.aliases ?? []).map(normalizeEmailAddress)];
		const stated = types.get(address);
		const kind = stated?.kind;
		const disabled = user.directory?.accountEnabled === false;

		let reason: string | undefined;
		if (anyMatch(rules.mailboxExclude, addresses)) {
			reason = 'excluded by pattern';
		} else if (rules.mailboxInclude.length > 0 && !anyMatch(rules.mailboxInclude, addresses)) {
			reason = 'not in the include list';
		} else if (
			rules.skipIf.has('disabled') &&
			disabled &&
			(provider !== 'microsoft_365' || kind === 'user')
		) {
			reason = 'account disabled';
		} else if (
			kind !== undefined &&
			kind !== 'user' &&
			kind !== 'unknown' &&
			rules.skipIf.has(kind)
		) {
			reason = `${kind} mailbox`;
		}

		if (reason) {
			skipped.push({ address, reason });
			continue;
		}

		// Microsoft: a type-based condition cannot be judged before Exchange has been asked. The
		// mailbox waits rather than being archived in full and skipped only afterwards, which on
		// an initial import would be its whole history. Once Exchange has answered, a mailbox it
		// gave no type for is archived like any other: a missing fact never skips a mailbox.
		const typeDecides = skipsByType || (rules.skipIf.has('disabled') && disabled);
		if (provider === 'microsoft_365' && typeDecides && kind === undefined && !stated?.checked) {
			waiting.push(address);
			continue;
		}

		selected.push(user);
	}

	return { selected, skipped, waiting };
}

/** Whether a folder, given by its full path, is archived. Used before anything in it is fetched. */
export function folderAllowed(rules: CompiledSelectionRules | null, path: string): boolean {
	if (!rules) {
		return true;
	}
	if (anyMatch(rules.folderExclude, [path])) {
		return false;
	}
	return rules.folderInclude.length === 0 || anyMatch(rules.folderInclude, [path]);
}

/**
 * Whether a Gmail message is archived, judged by its label names. Gmail has labels instead of
 * folders, so the folder rules are tested against every label (system labels such as `INBOX`,
 * `SENT` or `CATEGORY_PROMOTIONS` included): any excluded label leaves the message out, and with
 * an include list at least one label has to match. The tag rules apply to the same names.
 */
export function labelsAllowed(rules: CompiledSelectionRules | null, labels: string[]): boolean {
	if (!rules) {
		return true;
	}
	if (anyMatch(rules.folderExclude, labels) || anyMatch(rules.tagExclude, labels)) {
		return false;
	}
	return rules.folderInclude.length === 0 || anyMatch(rules.folderInclude, labels);
}

/**
 * The check applied to every fetched message, whatever the connector already filtered. It is
 * what applies the tag rules, and it covers connectors that only learn a message's folder after
 * parsing it (Mbox).
 */
export function messageAllowed(
	rules: CompiledSelectionRules | null,
	provider: IngestionProvider,
	email: { path?: string; tags?: string[] }
): boolean {
	if (!rules) {
		return true;
	}
	const tags = email.tags ?? [];
	if (provider === 'google_workspace') {
		return labelsAllowed(rules, tags);
	}
	// A JMAP message filed in several mailboxes gets the first one the server lists as its path
	// and the others as tags, in whatever order the server returns them. The tag patterns are
	// therefore tested against all of them, or the result would depend on that order.
	const tagValues = provider === 'jmap' ? [email.path ?? '', ...tags] : tags;
	if (anyMatch(rules.tagExclude, tagValues)) {
		return false;
	}
	return folderAllowed(rules, email.path ?? '');
}
