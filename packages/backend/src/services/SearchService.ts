import {
	Index,
	MeiliSearch,
	MeiliSearchApiError,
	MeiliSearchTaskTimeOutError,
	SearchParams,
	type TaskType,
} from 'meilisearch';
import { config } from '../config';
import type {
	SearchQuery,
	SearchResult,
	SearchFilters,
	SearchScope,
	EmailDocument,
	TopSender,
	User,
	SearchInstanceOverview,
	SearchIndexInfo,
	SearchTasksResult,
	SearchTaskStatus,
	SearchTaskType,
} from '@open-archiver/types';
import { buildEmailSearchFilter } from '../helpers/meiliFilter';
import { FilterBuilder } from './FilterBuilder';
import { AuditService } from './AuditService';
import { IngestionService } from './IngestionService';
import { logger } from '../config/logger';
import { db } from '../database';
import { archivedEmails } from '../database/schema';
import { and, count, inArray, isNotNull, sql } from 'drizzle-orm';
import { normalizeEmailAddress } from '../helpers/emailAddress';

export class SearchService {
	private client: MeiliSearch;
	private auditService: AuditService;

	constructor() {
		this.client = new MeiliSearch({
			host: config.search.host,
			apiKey: config.search.apiKey,
		});
		this.auditService = new AuditService();
	}

	public async getIndex<T extends Record<string, any>>(name: string): Promise<Index<T>> {
		return this.client.index<T>(name);
	}

	/**
	 * Enqueues documents into a Meilisearch index and returns the EnqueuedTask.
	 * NOTE: this only queues the write — call waitForTask() with the returned
	 * task's uid to confirm the documents were actually indexed. The primary key
	 * is set once at index creation (configureEmailIndex), not per call.
	 */
	public async addDocuments<T extends Record<string, any>>(
		indexName: string,
		documents: T[],
		primaryKey?: string
	) {
		const index = await this.getIndex<T>(indexName);
		return index.addDocuments(documents, primaryKey ? { primaryKey } : undefined);
	}

	/**
	 * Waits for a Meilisearch task to reach a terminal state and returns it, whatever that state
	 * is: a `failed` or `canceled` task is returned, not thrown, so callers must check `status`.
	 * Throws `MeiliSearchTaskTimeOutError` when MEILI_WAIT_FOR_TASK_TIMEOUT passes first.
	 *
	 * An own loop rather than the client's `waitForTask`, which gives up on the first failed
	 * status request. One dropped poll then failed the job while Meilisearch went on to commit
	 * the task, so the documents were in the index and the rows still unmarked (#522). Here a
	 * failed poll is asked again until the deadline; only a definite answer about the task
	 * itself (404, or any other 4xx that a retry cannot change) is thrown at once.
	 */
	public async waitForTask(taskUid: number) {
		const timeout = config.meili.waitForTaskTimeoutMs;
		const deadline = Date.now() + timeout;
		// The client polls every 50 ms for as long as the task runs. Tasks on a large index run
		// for minutes, so the pause grows instead.
		let pause = 50;

		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new MeiliSearchTaskTimeOutError(taskUid, timeout);
			}
			try {
				// Each request gets its own limit: one that never answers would otherwise hold the
				// wait until Node's 300 s header timeout, past the deadline.
				const task = await this.client.tasks.getTask(taskUid, {
					signal: AbortSignal.timeout(Math.min(remaining, 30_000)),
				});
				if (task.status !== 'enqueued' && task.status !== 'processing') {
					return task;
				}
			} catch (error) {
				const status =
					error instanceof MeiliSearchApiError ? error.response?.status : undefined;
				const transient =
					!(error instanceof MeiliSearchApiError) ||
					status === 408 ||
					status === 429 ||
					(status !== undefined && status >= 500);
				if (!transient) {
					throw error;
				}
				logger.debug(
					{ taskUid, error: error instanceof Error ? error.message : String(error) },
					'Meilisearch task status request failed; asking again'
				);
			}
			await new Promise((resolve) =>
				setTimeout(resolve, Math.min(pause, Math.max(0, deadline - Date.now())))
			);
			pause = Math.min(pause * 2, 2_000);
		}
	}

	/**
	 * Number of documents currently present in an index (exact).
	 */
	public async getIndexedCount(indexName: string): Promise<number> {
		const index = await this.getIndex(indexName);
		const stats = await index.getStats();
		return stats.numberOfDocuments;
	}

	/**
	 * One page of document ids, in the index's own document order.
	 *
	 * Only the primary key is fetched. An email document carries its whole body and the extracted
	 * text of every attachment, each capped at INDEXING_MAX_TEXT_BYTES, so walking an index for its
	 * ids without this projection would move gigabytes to learn 36 bytes per document.
	 *
	 * `offset` is the only way through: this client version has no cursor for documents, and search
	 * cannot substitute because `pagination.maxTotalHits` is left at Meilisearch's default of 1000.
	 * Deleting during such a walk therefore shifts every later page — see IndexMaintenanceService,
	 * which is the only caller and compensates for exactly that.
	 */
	public async getDocumentIds(
		indexName: string,
		params: { limit: number; offset: number }
	): Promise<{ ids: string[]; total: number }> {
		const index = await this.getIndex<EmailDocument>(indexName);
		const page = await index.getDocuments<EmailDocument>({
			fields: ['id'],
			limit: params.limit,
			offset: params.offset,
		});
		return {
			ids: page.results.map((d) => d.id).filter((id): id is string => typeof id === 'string'),
			total: page.total,
		};
	}

	/**
	 * The subset of the given ids that have a document in the index.
	 *
	 * A primary-key lookup through `POST /indexes/{uid}/documents/fetch` with `ids`, which needs
	 * Meilisearch 1.14 or newer; `id` does not have to be filterable. Called directly rather than
	 * through `index.getDocuments({ ids })`, because this client only takes the POST route when a
	 * `filter` is present and otherwise puts every id in a GET query string — unusable for a page
	 * of thousands of UUIDs. `limit` is set explicitly: the server's default of 20 would report
	 * every id past the twentieth as missing.
	 */
	public async getExistingDocumentIds(indexName: string, ids: string[]): Promise<Set<string>> {
		if (ids.length === 0) {
			return new Set();
		}
		const index = await this.getIndex<EmailDocument>(indexName);
		const page = await index.httpRequest.post<{ results: { id?: unknown }[] }>({
			path: `indexes/${indexName}/documents/fetch`,
			body: { ids, fields: ['id'], limit: ids.length },
		});
		return new Set(
			page.results.map((d) => d.id).filter((id): id is string => typeof id === 'string')
		);
	}

	/**
	 * Instance-level overview of the search engine for the admin index page:
	 * host, version, health, database size, and the `emails` index metadata.
	 * Never exposes the API key. Best-effort — a failing sub-call degrades that
	 * field rather than failing the whole overview.
	 */
	public async getInstanceOverview(): Promise<SearchInstanceOverview> {
		const [statsRes, versionRes, healthRes, rawInfoRes, indexStatsRes, facetRes, archivedRes] =
			await Promise.allSettled([
				this.client.getStats(),
				this.client.getVersion(),
				this.client.health(),
				this.getIndex('emails').then((i) => i.getRawInfo()),
				this.getIndex('emails').then((i) => i.getStats()),
				// Per-source document counts straight from the search index (facet
				// distribution on the filterable `ingestionSourceId` attribute).
				this.getIndex<EmailDocument>('emails').then((i) =>
					i.search('', { facets: ['ingestionSourceId'], limit: 0 })
				),
				// The database side of the same question. Shown next to the document count so a
				// surplus of documents over rows is visible, which is what orphaned entries look
				// like from the outside.
				db.select({ total: count() }).from(archivedEmails),
			]);

		const stats = statsRes.status === 'fulfilled' ? statsRes.value : null;
		const version = versionRes.status === 'fulfilled' ? versionRes.value : null;
		const health =
			healthRes.status === 'fulfilled' && healthRes.value.status === 'available'
				? 'available'
				: 'unavailable';

		// Per-source document counts from the search index, enriched with names for
		// display (names come from the DB purely as labels; the COUNTS are Meilisearch's).
		let documentsBySource: SearchInstanceOverview['documentsBySource'] = [];
		if (facetRes.status === 'fulfilled') {
			const dist = facetRes.value.facetDistribution?.ingestionSourceId ?? {};
			const entries = Object.entries(dist).map(([ingestionSourceId, count]) => ({
				ingestionSourceId,
				count: count as number,
			}));
			const names = await IngestionService.getSourceNames(
				entries.map((e) => e.ingestionSourceId)
			).catch(() => ({}) as Record<string, string>);
			documentsBySource = entries
				.map((e) => ({ ...e, name: names[e.ingestionSourceId] ?? null }))
				.sort((a, b) => b.count - a.count);
		}

		let index: SearchIndexInfo | null = null;
		if (rawInfoRes.status === 'fulfilled' && indexStatsRes.status === 'fulfilled') {
			const raw = rawInfoRes.value;
			const iStats = indexStatsRes.value;
			index = {
				uid: raw.uid,
				primaryKey: raw.primaryKey ?? null,
				numberOfDocuments: iStats.numberOfDocuments,
				isIndexing: iStats.isIndexing,
				fieldDistribution: iStats.fieldDistribution,
				rawDocumentDbSize: iStats.rawDocumentDbSize,
				avgDocumentSize: iStats.avgDocumentSize,
				createdAt: raw.createdAt ?? null,
				updatedAt: raw.updatedAt ?? null,
			};
		}

		return {
			host: config.search.host,
			version: version
				? {
						pkgVersion: version.pkgVersion,
						commitSha: version.commitSha,
						commitDate: version.commitDate,
					}
				: null,
			health,
			databaseSize: stats?.databaseSize ?? 0,
			usedDatabaseSize: stats?.usedDatabaseSize ?? 0,
			lastUpdate: stats?.lastUpdate ?? null,
			index,
			documentsBySource,
			archivedCount:
				archivedRes.status === 'fulfilled' ? (archivedRes.value[0]?.total ?? 0) : 0,
		};
	}

	/**
	 * Cursor-paginated Meilisearch task list, scoped to the `emails` index.
	 */
	public async getTasks(query: {
		limit: number;
		from?: number;
		statuses?: SearchTaskStatus[];
		types?: SearchTaskType[];
	}): Promise<SearchTasksResult> {
		const result = await this.client.tasks.getTasks({
			limit: query.limit,
			from: query.from,
			indexUids: ['emails'],
			...(query.statuses && query.statuses.length ? { statuses: query.statuses } : {}),
			...(query.types && query.types.length ? { types: query.types as TaskType[] } : {}),
		});

		return {
			results: result.results.map((t) => ({
				uid: t.uid,
				indexUid: t.indexUid,
				status: t.status,
				type: t.type,
				enqueuedAt: t.enqueuedAt,
				startedAt: t.startedAt,
				finishedAt: t.finishedAt,
				duration: t.duration,
				error: t.error
					? {
							message: t.error.message,
							code: t.error.code,
							type: t.error.type,
							link: t.error.link,
						}
					: null,
				details: t.details
					? {
							receivedDocuments: t.details.receivedDocuments,
							indexedDocuments: t.details.indexedDocuments,
							deletedDocuments: t.details.deletedDocuments,
							primaryKey: t.details.primaryKey,
						}
					: undefined,
			})),
			total: result.total,
			limit: result.limit,
			from: result.from,
			next: result.next,
		};
	}

	public async search<T extends Record<string, any>>(
		indexName: string,
		query: string,
		options?: any
	) {
		const index = await this.getIndex<T>(indexName);
		return index.search(query, options);
	}

	public async deleteDocuments(indexName: string, ids: string[]) {
		const index = await this.getIndex(indexName);
		return index.deleteDocuments(ids);
	}

	public async deleteDocumentsByFilter(indexName: string, filter: string | string[]) {
		const index = await this.getIndex(indexName);
		return index.deleteDocuments({ filter });
	}

	/** Maps a SearchScope to the index attributes it covers. */
	private static readonly SEARCH_SCOPE_ATTRIBUTES: Record<SearchScope, string[]> = {
		subject: ['subject'],
		body: ['body'],
		attachment_name: ['attachments.filename'],
		attachment_content: ['attachments.content'],
		from: ['from', 'fromName'],
		to: ['to', 'cc', 'bcc'],
	};

	/**
	 * Expands each ingestion source ID to its full merge group and dedupes the union,
	 * so including or excluding any member of a merged group covers the whole group.
	 */
	private async expandSourceGroups(sourceIds: string[]): Promise<string[]> {
		const groups = await Promise.all(
			sourceIds.map(async (id) => {
				try {
					return await IngestionService.findGroupSourceIds(id);
				} catch {
					// Unknown id (findGroupSourceIds throws): keep it as-is so an include
					// matches nothing and an exclude has no effect, instead of 500-ing.
					return [id];
				}
			})
		);
		return Array.from(new Set(groups.flat()));
	}

	public async searchEmails(
		dto: SearchQuery,
		userId: string,
		actorIp: string
	): Promise<SearchResult> {
		const {
			query,
			filters,
			searchIn,
			sort,
			page = 1,
			limit = 10,
			matchingStrategy = 'last',
		} = dto;
		const index = await this.getIndex<EmailDocument>('emails');

		const searchParams: SearchParams = {
			limit,
			offset: (page - 1) * limit,
			attributesToHighlight: ['*'],
			showMatchesPosition: true,
			matchingStrategy,
		};

		// Sorting: default stays newest-first; 'relevance' omits sort so Meilisearch ranking applies.
		if (sort === 'date_asc') {
			searchParams.sort = ['timestamp:asc'];
		} else if (sort !== 'relevance') {
			searchParams.sort = ['timestamp:desc'];
		}

		// Field-scoped keyword search (e.g. only subject, or only attachments).
		if (searchIn && searchIn.length > 0) {
			searchParams.attributesToSearchOn = Array.from(
				new Set(searchIn.flatMap((scope) => SearchService.SEARCH_SCOPE_ATTRIBUTES[scope]))
			);
		}

		// Structured user filters, built injection-safe. Source include/exclude lists are
		// expanded to their merge groups first (a DB lookup the pure builder cannot do).
		let userFilter: string | undefined;
		if (filters) {
			const expanded: SearchFilters = { ...filters };
			if (filters.sources?.length) {
				expanded.sources = await this.expandSourceGroups(filters.sources);
			}
			if (filters.excludeSources?.length) {
				expanded.excludeSources = await this.expandSourceGroups(filters.excludeSources);
			}
			userFilter = buildEmailSearchFilter(expanded);
		}

		// Access-control filter: the user may only search emails they are allowed to see.
		// Both sides are parenthesized — the permission filter can contain top-level OR,
		// and unparenthesized concatenation would corrupt precedence.
		// Both actions are named because the route admits the request on `search` alone. Asking
		// only for `read` rules would leave a search-only role with no rules at all, which used
		// to compile to an empty filter and expose the whole archive.
		const { searchFilter } = await FilterBuilder.create(userId, 'archive', ['read', 'search']);
		// undefined = full access (admin); '' = a permission query that compiled to
		// nothing (e.g. an unsupported operator) → fail closed, deny everything.
		const accessFilter = searchFilter === '' ? 'ingestionSourceId = "-1"' : searchFilter;
		if (userFilter && accessFilter) {
			searchParams.filter = `(${userFilter}) AND (${accessFilter})`;
		} else {
			searchParams.filter = userFilter ?? accessFilter;
		}

		const searchResults = await index.search(query, searchParams);

		await this.auditService.createAuditLog({
			actorIdentifier: userId,
			actionType: 'SEARCH',
			targetType: 'ArchivedEmail',
			targetId: '',
			actorIp,
			details: {
				query,
				filters,
				searchIn,
				sort,
				page,
				limit,
				matchingStrategy,
			},
		});

		return {
			hits: searchResults.hits,
			total: searchResults.estimatedTotalHits ?? searchResults.hits.length,
			page,
			limit,
			totalPages: Math.ceil(
				(searchResults.estimatedTotalHits ?? searchResults.hits.length) / limit
			),
			processingTimeMs: searchResults.processingTimeMs,
		};
	}

	public async getTopSenders(limit = 10): Promise<TopSender[]> {
		const index = await this.getIndex<EmailDocument>('emails');
		const searchResults = await index.search('', {
			facets: ['from'],
			limit: 0,
		});

		if (!searchResults.facetDistribution?.from) {
			return [];
		}

		// Sort and take top N
		const sortedSenders = Object.entries(searchResults.facetDistribution.from)
			.sort(([, countA], [, countB]) => countB - countA)
			.slice(0, limit)
			.map(([sender, count]) => ({ sender, count }));

		// Enrich each address with its display name from Postgres so the widget shows
		// resolved names (e.g. Exchange senders whose address is an X.500 DN) instead of
		// the raw address. The COUNTS remain Meilisearch's; names are labels only, resolved
		// from the DB so this works on already-indexed data with no reindex (#413).
		// Matched on the normalized address: the facet values come from the search index while the
		// names come from Postgres, and the two only agree byte-for-byte if the provider was
		// consistent about casing. Without this the lookup silently misses and every sender falls
		// back to showing its raw address.
		const normalizedSenderEmail = sql<string>`lower(btrim(${archivedEmails.senderEmail}))`;
		const addresses = sortedSenders.map((s) => normalizeEmailAddress(s.sender));
		const nameRows = addresses.length
			? await db
					.selectDistinctOn([normalizedSenderEmail], {
						senderEmail: normalizedSenderEmail,
						senderName: archivedEmails.senderName,
					})
					.from(archivedEmails)
					.where(
						and(
							inArray(normalizedSenderEmail, addresses),
							isNotNull(archivedEmails.senderName)
						)
					)
			: [];
		const nameByAddress = new Map(nameRows.map((r) => [r.senderEmail, r.senderName]));

		return sortedSenders.map((s) => ({
			...s,
			senderName: nameByAddress.get(normalizeEmailAddress(s.sender)) ?? null,
		}));
	}

	/** Maps a public facet field name to the filterable index attribute it queries. */
	private static readonly FACET_FIELDS: Record<string, string> = {
		mailboxes: 'userEmail',
		from: 'from',
	};

	/**
	 * Typo-tolerant suggestions for a facet field, used for typeahead inputs (e.g. the
	 * Mailboxes filter). Scoped to the caller's permission filter so a user never sees
	 * values they aren't allowed to search. Returns distinct field values ranked by
	 * frequency; `[]` for an unknown field.
	 *
	 * Uses a normal search restricted to the field (not `searchForFacetValues`, which only
	 * prefix-matches the whole value) so that any token matches — e.g. typing "gmail"
	 * matches "abc@gmail.com" because Meilisearch tokenizes the address on `@`/`.`. The
	 * facet distribution over the matching documents yields the distinct values.
	 */
	public async searchFacetValues(
		field: string,
		query: string,
		userId: string
	): Promise<string[]> {
		const facetName = SearchService.FACET_FIELDS[field];
		if (!facetName) {
			return [];
		}
		const index = await this.getIndex<EmailDocument>('emails');
		// Facets are reached through the same `search` permission as the search route itself.
		const { searchFilter } = await FilterBuilder.create(userId, 'archive', ['read', 'search']);
		// undefined = full access; '' = a permission query that compiled to nothing → deny.
		const accessFilter = searchFilter === '' ? 'ingestionSourceId = "-1"' : searchFilter;
		const result = await index.search(query || '', {
			attributesToSearchOn: [facetName],
			facets: [facetName],
			limit: 0,
			...(accessFilter ? { filter: accessFilter } : {}),
		});
		const distribution = result.facetDistribution?.[facetName] ?? {};
		return Object.entries(distribution)
			.sort(([, a], [, b]) => (b as number) - (a as number))
			.slice(0, 10)
			.map(([value]) => value);
	}

	public async configureEmailIndex() {
		// Ensure the index exists with the correct primary key. Doing this once at
		// startup (instead of on every addDocuments call) avoids a fire-and-forget
		// update racing with document writes on a fresh index.
		//
		// IMPORTANT: createIndex() enqueues an `indexCreation` task that fails
		// asynchronously with "Index `emails` already exists" when the index is
		// already there — it does NOT throw synchronously, so a try/catch cannot
		// suppress it. That produced a failed Meilisearch task on every boot.
		// Check for existence first and only create when actually missing.
		try {
			await this.client.getIndex('emails');
		} catch (error: any) {
			// meilisearch-js surfaces the API error code under `cause.code`
			// (older versions used `code`); check both for robustness.
			const code = error?.cause?.code ?? error?.code;
			if (code === 'index_not_found') {
				await this.client.createIndex('emails', { primaryKey: 'id' });
			} else {
				logger.warn({ error }, 'Failed to check whether the emails index exists');
			}
		}

		const index = await this.getIndex('emails');
		await index.updateSettings({
			searchableAttributes: [
				'subject',
				'body',
				'from',
				'fromName',
				'to',
				'cc',
				'bcc',
				'attachments.filename',
				'attachments.content',
				'userEmail',
			],
			filterableAttributes: [
				'from',
				'to',
				'cc',
				'bcc',
				'timestamp',
				'ingestionSourceId',
				'userEmail',
				'hasAttachments',
				// The halves of each address, so the `*@domain` and `name@*` filters are exact
				// facet matches rather than a scan of every value (#438).
				'fromDomain',
				'fromLocalPart',
				'recipientDomains',
				'recipientLocalParts',
				'userEmailDomain',
				'userEmailLocalPart',
			],
			sortableAttributes: ['timestamp'],
			// Faceting defaults in Meilisearch are hostile to our "Top N" widgets:
			//   - maxValuesPerFacet defaults to 100
			//   - sortFacetValuesBy defaults to 'alpha' (lexicographic)
			// So a facetDistribution over `from` returns only the alphabetically-first
			// 100 senders out of the (many thousands of) distinct addresses in a large
			// archive. getTopSenders() then sorts THAT arbitrary slice by count, which
			// surfaces the top of an alphabetical subset — not the real top senders
			// (observed: max count of ~25 across a 200k-email index). Sorting facet
			// values by count makes Meilisearch return the highest-frequency values,
			// so getTopSenders / getFacetValues see the true leaders.
			faceting: {
				maxValuesPerFacet: 1000,
				sortFacetValuesBy: { '*': 'count' },
			},
		});
	}
}
