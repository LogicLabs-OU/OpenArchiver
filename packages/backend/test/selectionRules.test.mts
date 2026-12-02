/**
 * Unit test: per-source selection rules (mailboxes, folders, tags).
 *
 * Runs against the compiled backend (`pnpm build` first):
 *
 *   pnpm --filter @open-archiver/backend test:unit:selection
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
	compilePattern,
	compileSelectionRules,
	folderAllowed,
	labelsAllowed,
	messageAllowed,
	rulesNeedMailboxTypes,
	selectMailboxes,
	validateSelectionRules,
	MAX_PATTERN_LENGTH,
	MAX_PATTERNS_PER_LIST,
} from '../dist/helpers/selectionRules.js';

const user = (
	primaryEmail: string,
	directory?: { aliases?: string[]; licensed?: boolean; accountEnabled?: boolean }
) => ({ id: primaryEmail, primaryEmail, displayName: primaryEmail, directory });

const rules = (input: unknown) => {
	const result = validateSelectionRules(input);
	assert.ok(result.ok, result.ok ? '' : result.message);
	return compileSelectionRules(result.rules);
};

describe('compilePattern', () => {
	test('plain text matches exactly, ignoring case', () => {
		const m = compilePattern('Info@Example.com');
		assert.equal(m('info@example.com'), true);
		assert.equal(m('xinfo@example.com'), false);
		assert.equal(m('info@example.com.au'), false);
	});

	test('dots and other regex characters in plain text are literal', () => {
		const m = compilePattern('a.b+c@x.com');
		assert.equal(m('a.b+c@x.com'), true);
		assert.equal(m('aXb+c@x.com'), false);
		assert.equal(m('abbc@x.com'), false);
	});

	test('* matches any run, / included; ? matches one character', () => {
		assert.equal(compilePattern('*@old.example.com')('jo@old.example.com'), true);
		assert.equal(compilePattern('*@old.example.com')('jo@example.com'), false);
		assert.equal(compilePattern('Archive/*')('Archive/2020/Q1'), true);
		assert.equal(compilePattern('Archive/*')('Archive'), false);
		assert.equal(compilePattern('svc-?@x.com')('svc-1@x.com'), true);
		assert.equal(compilePattern('svc-?@x.com')('svc-12@x.com'), false);
	});

	test('text between slashes is a regular expression, searched unanchored', () => {
		const m = compilePattern('/^(noreply|bounce)\\d*@/');
		assert.equal(m('noreply@x.com'), true);
		assert.equal(m('Bounce42@x.com'), true);
		assert.equal(m('info-noreply@x.com'), false);
		assert.equal(compilePattern('/news/')('Inbox/Newsletters'), true);
	});

	test('a broken regular expression throws with the pattern named', () => {
		assert.throws(() => compilePattern('/([a-z/'), /Invalid regular expression \/\(\[a-z\//);
	});
});

describe('validateSelectionRules', () => {
	test('null, undefined and empty lists store as null', () => {
		for (const input of [null, undefined, {}, { mailboxes: { include: ['  ', ''] } }]) {
			const result = validateSelectionRules(input);
			assert.deepEqual(result, { ok: true, rules: null });
		}
	});

	test('trims, deduplicates and drops unknown keys', () => {
		const result = validateSelectionRules({
			mailboxes: { include: [' a@x.com ', 'a@x.com'], skipIf: ['disabled', 'disabled'] },
			folders: { exclude: ['Junk*'] },
			unknown: true,
		});
		assert.deepEqual(result, {
			ok: true,
			rules: {
				mailboxes: { include: ['a@x.com'], skipIf: ['disabled'] },
				folders: { exclude: ['Junk*'] },
			},
		});
	});

	test('refuses wrong shapes, unknown conditions, broken and oversized patterns', () => {
		const bad: unknown[] = [
			'text',
			[],
			{ mailboxes: { include: 'a@x.com' } },
			{ mailboxes: { include: [1] } },
			{ mailboxes: { skipIf: ['guest'] } },
			{ folders: { exclude: ['/(unclosed/'] } },
			{ tags: { exclude: ['x'.repeat(MAX_PATTERN_LENGTH + 1)] } },
			{
				folders: {
					include: Array.from({ length: MAX_PATTERNS_PER_LIST + 1 }, (_, i) => `f${i}`),
				},
			},
		];
		for (const input of bad) {
			const result = validateSelectionRules(input);
			assert.equal(result.ok, false, JSON.stringify(input));
		}
	});
});

describe('selectMailboxes', () => {
	const users = [
		user('ann@corp.com', {
			aliases: ['ann@old.corp.com'],
			licensed: true,
			accountEnabled: true,
		}),
		user('bob@corp.com', { licensed: false, accountEnabled: true }),
		user('carl@corp.com', { licensed: true, accountEnabled: false }),
		user('info@corp.com'),
		user('dee@partner.com'),
	];
	const addresses = (selection: { selected: { primaryEmail: string }[] }) =>
		selection.selected.map((u) => u.primaryEmail);

	test('no rules selects every mailbox', () => {
		assert.deepEqual(
			addresses(selectMailboxes(null, users)),
			users.map((u) => u.primaryEmail)
		);
	});

	test('include list keeps only matches; empty include means all', () => {
		const r = rules({ mailboxes: { include: ['*@corp.com'] } });
		assert.deepEqual(addresses(selectMailboxes(r, users)), [
			'ann@corp.com',
			'bob@corp.com',
			'carl@corp.com',
			'info@corp.com',
		]);
	});

	test('exclude wins over include, and aliases count', () => {
		const r = rules({ mailboxes: { include: ['*@corp.com'], exclude: ['*@old.corp.com'] } });
		const selection = selectMailboxes(r, users);
		assert.equal(addresses(selection).includes('ann@corp.com'), false);
		assert.deepEqual(
			selection.skipped.find((s) => s.address === 'ann@corp.com'),
			{
				address: 'ann@corp.com',
				reason: 'excluded by pattern',
			}
		);
	});

	test('Google: a suspended or archived user is skipped as disabled', () => {
		const r = rules({ mailboxes: { skipIf: ['disabled'] } });
		const selection = selectMailboxes(r, users, new Map(), 'google_workspace');
		assert.deepEqual(selection.skipped, [
			{ address: 'carl@corp.com', reason: 'account disabled' },
		]);
	});

	// Every listed mailbox, as Exchange has already answered for it (no type unless given).
	const answered = (stated: Record<string, string> = {}) =>
		new Map<string, any>(
			users.map((u) => [
				u.primaryEmail,
				stated[u.primaryEmail]
					? { kind: stated[u.primaryEmail], checked: true }
					: { checked: true },
			])
		);

	test('Microsoft: disabled only applies to mailboxes known to be a person', () => {
		const r = rules({ mailboxes: { skipIf: ['disabled'] } });
		// Exchange answered without a type: archived, a missing fact never skips.
		assert.deepEqual(selectMailboxes(r, users, answered(), 'microsoft_365').skipped, []);
		// Exchange says it is a shared mailbox: still archived, disabled is not about it.
		const shared = answered({ 'carl@corp.com': 'shared' });
		assert.deepEqual(selectMailboxes(r, users, shared, 'microsoft_365').skipped, []);
		// Exchange says it is a person: skipped.
		const person = answered({ 'carl@corp.com': 'user' });
		assert.deepEqual(selectMailboxes(r, users, person, 'microsoft_365').skipped, [
			{ address: 'carl@corp.com', reason: 'account disabled' },
		]);
	});

	test('the license state is not a skip condition any more', () => {
		const result = validateSelectionRules({ mailboxes: { skipIf: ['unlicensed'] } });
		assert.equal(result.ok, false);
	});

	test('type conditions skip stated types; user and unknown types never skip', () => {
		const r = rules({ mailboxes: { include: ['*'], skipIf: ['shared', 'room'] } });
		const types = answered({
			'info@corp.com': 'shared',
			'dee@partner.com': 'unknown',
			'ann@corp.com': 'user',
		});
		const selection = selectMailboxes(r, users, types, 'microsoft_365');
		assert.equal(addresses(selection).includes('info@corp.com'), false);
		assert.equal(addresses(selection).includes('dee@partner.com'), true);
		assert.equal(addresses(selection).includes('ann@corp.com'), true);
		assert.deepEqual(selection.waiting, []);
	});

	test('Microsoft: a mailbox Exchange has not been asked about yet waits', () => {
		const r = rules({ mailboxes: { skipIf: ['shared'] } });
		const types = new Map<string, any>([
			['ann@corp.com', { kind: 'user', checked: true }],
			['bob@corp.com', { checked: true }],
			['carl@corp.com', { checked: false }],
			// info@ is not in the registry at all; an administrator marked dee@ as shared.
			['dee@partner.com', { kind: 'shared', checked: false }],
		]);
		const selection = selectMailboxes(r, users, types, 'microsoft_365');
		assert.deepEqual(addresses(selection), ['ann@corp.com', 'bob@corp.com']);
		assert.deepEqual(selection.waiting, ['carl@corp.com', 'info@corp.com']);
		assert.deepEqual(selection.skipped, [
			{ address: 'dee@partner.com', reason: 'shared mailbox' },
		]);
	});

	test('Microsoft: with only disabled ticked, only disabled accounts wait', () => {
		const r = rules({ mailboxes: { skipIf: ['disabled'] } });
		const selection = selectMailboxes(r, users, new Map(), 'microsoft_365');
		// carl@ is the only disabled account; enabled accounts cannot match "disabled".
		assert.deepEqual(selection.waiting, ['carl@corp.com']);
		assert.equal(addresses(selection).length, 4);
	});

	test('a pattern decides before waiting, and Google never waits', () => {
		const r = rules({ mailboxes: { exclude: ['carl@*'], skipIf: ['shared', 'disabled'] } });
		const microsoft = selectMailboxes(r, users, new Map(), 'microsoft_365');
		assert.equal(microsoft.waiting.includes('carl@corp.com'), false);
		assert.deepEqual(selectMailboxes(r, users, new Map(), 'google_workspace').waiting, []);
	});
});

describe('rulesNeedMailboxTypes', () => {
	test('Microsoft needs types for every skip condition, disabled included', () => {
		for (const condition of ['disabled', 'shared', 'room', 'equipment']) {
			assert.equal(
				rulesNeedMailboxTypes('microsoft_365', { mailboxes: { skipIf: [condition] } }),
				true,
				condition
			);
		}
	});

	test('Google needs types only for shared, not for suspended users', () => {
		assert.equal(
			rulesNeedMailboxTypes('google_workspace', { mailboxes: { skipIf: ['shared'] } }),
			true
		);
		assert.equal(
			rulesNeedMailboxTypes('google_workspace', { mailboxes: { skipIf: ['disabled'] } }),
			false
		);
	});

	test('no skip conditions, no types needed', () => {
		assert.equal(rulesNeedMailboxTypes('microsoft_365', null), false);
		assert.equal(
			rulesNeedMailboxTypes('microsoft_365', { mailboxes: { exclude: ['*@x.com'] } }),
			false
		);
	});
});

describe('matching time', () => {
	// Folder names and labels come from mailbox users, so no pattern may be able to stall the
	// worker on a crafted value. Each case finished in seconds or never with a backtracking engine.
	const quick = (name: string, run: () => unknown) =>
		test(name, () => {
			const started = Date.now();
			run();
			assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
		});

	quick('many stars against a long non-matching value', () => {
		assert.equal(compilePattern('*a*a*a*a*a*b')('a'.repeat(1000)), false);
	});
	// Kept below MAX_VALUE_LENGTH: a longer value is cut first, which would drop the final
	// character that makes these fail to match.
	quick('a nested quantifier in a regular expression', () => {
		assert.equal(compilePattern('/^(a+)+$/')('a'.repeat(900) + 'b'), false);
		assert.equal(
			compilePattern('/^(\\w+\\.?)+@old\\.example\\.com$/')('a'.repeat(900) + '!'),
			false
		);
	});

	test('lookahead and backreferences are refused on save', () => {
		for (const pattern of ['/^(?=a)b/', '/(a)\\1/']) {
			assert.equal(validateSelectionRules({ folders: { exclude: [pattern] } }).ok, false);
		}
	});
});

describe('folders and tags', () => {
	test('folder include and exclude, exclude winning', () => {
		const r = rules({
			folders: { include: ['Inbox*', 'Sent'], exclude: ['Inbox/Newsletters*'] },
		});
		assert.equal(folderAllowed(r, 'INBOX'), true);
		assert.equal(folderAllowed(r, 'Inbox/Projects'), true);
		assert.equal(folderAllowed(r, 'Inbox/Newsletters/2024'), false);
		assert.equal(folderAllowed(r, 'Sent'), true);
		assert.equal(folderAllowed(r, 'Archive'), false);
		assert.equal(folderAllowed(null, 'Anything'), true);
	});

	test('Gmail labels: any excluded label leaves the message out; include needs one match', () => {
		const r = rules({
			folders: { include: ['INBOX', 'SENT'], exclude: ['CATEGORY_PROMOTIONS'] },
		});
		assert.equal(labelsAllowed(r, ['INBOX', 'IMPORTANT']), true);
		assert.equal(labelsAllowed(r, ['INBOX', 'CATEGORY_PROMOTIONS']), false);
		assert.equal(labelsAllowed(r, ['Receipts']), false);
	});

	test('tag exclude applies to Gmail labels and to JMAP tags alike', () => {
		const r = rules({ tags: { exclude: ['Receipts*'] } });
		assert.equal(labelsAllowed(r, ['INBOX', 'Receipts/2024']), false);
		assert.equal(messageAllowed(r, 'jmap', { path: 'Inbox', tags: ['Receipts/2024'] }), false);
		assert.equal(messageAllowed(r, 'jmap', { path: 'Inbox', tags: ['Work'] }), true);
	});

	test('JMAP tag exclude does not depend on which mailbox the server lists first', () => {
		const r = rules({ tags: { exclude: ['Newsletters'] } });
		assert.equal(messageAllowed(r, 'jmap', { path: 'Inbox', tags: ['Newsletters'] }), false);
		assert.equal(messageAllowed(r, 'jmap', { path: 'Newsletters', tags: ['Inbox'] }), false);
	});

	test('messageAllowed judges Gmail by labels and others by path', () => {
		const r = rules({ folders: { exclude: ['SPAM', 'Junk*'] } });
		assert.equal(messageAllowed(r, 'google_workspace', { path: '', tags: ['SPAM'] }), false);
		assert.equal(messageAllowed(r, 'google_workspace', { path: '', tags: ['INBOX'] }), true);
		assert.equal(messageAllowed(r, 'generic_imap', { path: 'Junk E-Mail' }), false);
		assert.equal(messageAllowed(r, 'generic_imap', { path: 'INBOX' }), true);
		assert.equal(messageAllowed(null, 'generic_imap', { path: 'Junk' }), true);
	});
});
