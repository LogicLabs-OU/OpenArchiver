<script lang="ts">
	import type { PageData } from './$types';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import * as Select from '$lib/components/ui/select';
	import {
		Card,
		CardContent,
		CardHeader,
		CardTitle,
		CardDescription,
	} from '$lib/components/ui/card';
	import * as Table from '$lib/components/ui/table';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import type { MatchingStrategy } from '@open-archiver/types';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import * as Alert from '$lib/components/ui/alert/index.js';
	import { t } from '$lib/translations';
	import * as Pagination from '$lib/components/ui/pagination/index.js';
	import ChevronLeft from 'lucide-svelte/icons/chevron-left';
	import ChevronRight from 'lucide-svelte/icons/chevron-right';
	import Paperclip from 'lucide-svelte/icons/paperclip';
	import AdvancedSearchPanel from '$lib/components/search/AdvancedSearchPanel.svelte';
	import EmptyStateIcon from '$lib/components/custom/EmptyStateIcon.svelte';
	import Search from 'lucide-svelte/icons/search';
	import SearchX from 'lucide-svelte/icons/search-x';
	import { formatDateTimeStore } from '$lib/stores/dateFormat.store';

	let { data }: { data: PageData } = $props();
	let searchResult = $derived(data.searchResult);
	let keywords = $state(data.keywords || '');
	let page = $derived(data.page);

	// Results per page. Lives in the URL (`limit`) so pagination, reloads and shared links keep
	// it; the last choice is also remembered and applied when the URL doesn't specify one.
	const pageSizes = [10, 50, 100] as const;
	const defaultPageSize = 10;
	const pageSizeStorageKey = 'openarchiver:search:page-size';
	let pageSize = $state(data.limit ?? defaultPageSize);
	let error = $derived(data.error);
	let matchingStrategy: MatchingStrategy = $state(
		(data.matchingStrategy as MatchingStrategy) || 'last'
	);

	type ViewMode = 'detailed' | 'list';
	let viewMode: ViewMode = $state('list');

	type ListColumn = 'subject' | 'from' | 'to' | 'cc' | 'date' | 'mailbox';
	const listColumnStorageKey = 'openarchiver:search:list-columns';
	const listColumnLabels: Record<ListColumn, () => string> = {
		subject: () => $t('app.archived_emails_page.subject'),
		from: () => $t('app.search.from'),
		to: () => $t('app.search.to'),
		cc: () => $t('app.search.cc'),
		date: () => $t('app.archived_emails_page.date'),
		mailbox: () => $t('app.search.mailbox'),
	};
	// Width classes for the fixed-layout table; columns without one share the remaining space.
	const listColumnWidths: Record<ListColumn, string> = {
		subject: 'w-[30%]',
		from: '',
		to: '',
		cc: '',
		date: 'w-44',
		mailbox: 'w-40',
	};
	let visibleColumns: Record<ListColumn, boolean> = $state({
		subject: true,
		from: true,
		to: true,
		cc: false,
		date: true,
		mailbox: false,
	});

	function toggleColumn(column: ListColumn, value: boolean) {
		const visibleCount = Object.values(visibleColumns).filter(Boolean).length;
		if (!value && visibleCount <= 1) return;
		visibleColumns[column] = value;
		try {
			localStorage.setItem(listColumnStorageKey, JSON.stringify(visibleColumns));
		} catch {
			// Storage may be unavailable (private mode, quota); the choice still applies.
		}
	}

	// --- Advanced filter state, hydrated from the URL-derived load data ---
	const initial = data.filterParams ?? {};
	const csvToList = (value?: string) =>
		value
			? value
					.split(',')
					.map((v) => v.trim())
					.filter(Boolean)
			: [];
	let selectedSources = $state(csvToList(initial.sources));
	let excludedSources = $state(csvToList(initial.excludeSources));
	let fromAddresses = $state(csvToList(initial.from));
	let notFromAddresses = $state(csvToList(initial.notFrom));
	let toAddresses = $state(csvToList(initial.to));
	let notToAddresses = $state(csvToList(initial.notTo));
	let ccAddresses = $state(csvToList(initial.cc));
	let bccAddresses = $state(csvToList(initial.bcc));
	let mailboxes = $state(csvToList(initial.mailboxes));
	let dateFrom = $state(initial.dateFrom ?? '');
	let dateTo = $state(initial.dateTo ?? '');
	let searchIn = $state(csvToList(initial.searchIn));
	let hasAttachments = $state(initial.hasAttachments ?? 'any');
	let sort = $state(initial.sort ?? 'date_desc');

	/** Serializes the full search state (keywords, options, filters) into URL params. */
	function buildSearchParams(pageNum: number): URLSearchParams {
		const params = new URLSearchParams();
		if (keywords) params.set('keywords', keywords);
		params.set('page', String(pageNum));
		params.set('matchingStrategy', matchingStrategy);
		const setCsv = (key: string, values: string[]) => {
			if (values.length > 0) params.set(key, values.join(','));
		};
		setCsv('sources', selectedSources);
		setCsv('excludeSources', excludedSources);
		setCsv('from', fromAddresses);
		setCsv('notFrom', notFromAddresses);
		setCsv('to', toAddresses);
		setCsv('notTo', notToAddresses);
		setCsv('cc', ccAddresses);
		setCsv('bcc', bccAddresses);
		setCsv('mailboxes', mailboxes);
		if (dateFrom) params.set('dateFrom', dateFrom);
		if (dateTo) params.set('dateTo', dateTo);
		setCsv('searchIn', searchIn);
		if (hasAttachments === 'true' || hasAttachments === 'false') {
			params.set('hasAttachments', hasAttachments);
		}
		if (sort !== 'date_desc') params.set('sort', sort);
		if (pageSize !== defaultPageSize) params.set('limit', String(pageSize));
		return params;
	}

	const buildPageUrl = (pageNum: number) => `/dashboard/search?${buildSearchParams(pageNum)}`;

	const strategies = [
		{ value: 'last', label: $t('app.search.strategy_fuzzy') },
		{ value: 'all', label: $t('app.search.strategy_verbatim') },
		{ value: 'frequency', label: $t('app.search.strategy_frequency') },
	];

	const triggerContent = $derived(
		strategies.find((s) => s.value === matchingStrategy)?.label ??
			$t('app.search.select_strategy')
	);

	let isMounted = $state(false);
	onMount(() => {
		isMounted = true;

		try {
			const stored = localStorage.getItem(listColumnStorageKey);
			if (stored) {
				visibleColumns = { ...visibleColumns, ...JSON.parse(stored) };
			}
		} catch {
			// Ignore unavailable storage or malformed stored preferences; keep the defaults.
		}

		// Apply the remembered page size when the URL doesn't set one, re-running the
		// current search with it so the first page already has the preferred length.
		if (!new URL(location.href).searchParams.has('limit')) {
			let stored = NaN;
			try {
				stored = Number(localStorage.getItem(pageSizeStorageKey));
			} catch {
				// Storage unavailable; keep the default.
			}
			if ((pageSizes as readonly number[]).includes(stored) && stored !== pageSize) {
				pageSize = stored;
				if (searchResult) {
					goto(buildPageUrl(1), { replaceState: true, keepFocus: true, noScroll: true });
				}
			}
		}
	});

	function changePageSize(value: string) {
		const size = Number(value);
		if (!(pageSizes as readonly number[]).includes(size) || size === pageSize) return;
		pageSize = size;
		try {
			localStorage.setItem(pageSizeStorageKey, String(size));
		} catch {
			// Storage may be unavailable; the choice still applies to this search.
		}
		// The current page number means something different at another size; start over.
		goto(buildPageUrl(1), { keepFocus: true, noScroll: true });
	}

	// Escape all HTML, then restore only Meilisearch's <em> highlight tags. Prevents
	// XSS from attacker-controlled field content (subjects, addresses, attachment names)
	// that is otherwise injected verbatim via innerHTML below.
	function highlightToSafeHtml(html: string): string {
		const escaped = html
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
		return escaped.replace(/&lt;(\/?)em&gt;/g, '<$1em>');
	}

	function shadowRender(node: HTMLElement, html: string | undefined) {
		if (html === undefined) return;

		const shadow = node.attachShadow({ mode: 'open' });
		const style = document.createElement('style');
		style.textContent = `em { background-color: #fde047; font-style: normal; color: #1f2937; }`; // yellow-300, gray-800
		shadow.appendChild(style);
		const content = document.createElement('div');
		content.innerHTML = highlightToSafeHtml(html);
		shadow.appendChild(content);

		return {
			update(newHtml: string | undefined) {
				if (newHtml === undefined) return;
				content.innerHTML = highlightToSafeHtml(newHtml);
			},
		};
	}

	function handleSearch(e: SubmitEvent) {
		e.preventDefault();
		goto(buildPageUrl(1), { keepFocus: true });
	}

	/** Resets keywords, matching strategy, and every advanced filter, then returns to the
	 *  empty search page. Wired to the no-results empty state. */
	function clearSearch() {
		keywords = '';
		matchingStrategy = 'last';
		selectedSources = [];
		excludedSources = [];
		fromAddresses = [];
		notFromAddresses = [];
		toAddresses = [];
		notToAddresses = [];
		ccAddresses = [];
		bccAddresses = [];
		mailboxes = [];
		dateFrom = '';
		dateTo = '';
		searchIn = [];
		hasAttachments = 'any';
		sort = 'date_desc';
		goto('/dashboard/search');
	}

	function getHighlightedSnippets(text: string | undefined, snippetLength = 80): string[] {
		if (!text || !text.includes('<em>')) {
			return [];
		}

		const snippets: string[] = [];
		const regex = /<em>.*?<\/em>/g;
		let match;
		let lastIndex = 0;

		while ((match = regex.exec(text)) !== null) {
			if (match.index < lastIndex) {
				continue;
			}

			const matchIndex = match.index;
			const matchLength = match[0].length;

			const start = Math.max(0, matchIndex - snippetLength);
			const end = Math.min(text.length, matchIndex + matchLength + snippetLength);

			lastIndex = end;

			let snippet = text.substring(start, end);

			// Then, balance them
			const openCount = (snippet.match(/<em/g) || []).length;
			const closeCount = (snippet.match(/<\/em>/g) || []).length;

			if (openCount > closeCount) {
				snippet += '</em>';
			}

			if (closeCount > openCount) {
				snippet = '<em>' + snippet;
			}

			// Finally, add ellipsis
			if (start > 0) {
				snippet = '...' + snippet;
			}
			if (end < text.length) {
				snippet += '...';
			}

			snippets.push(snippet);
		}

		return snippets;
	}
</script>

<svelte:head>
	<title>{$t('app.search.title')} | Open Archiver</title>
	<meta name="description" content={$t('app.search.description')} />
</svelte:head>

<div class="container mx-auto p-4 md:p-8">
	<h1 class="mb-4 text-2xl font-bold">{$t('app.search.email_search')}</h1>

	<form onsubmit={(e) => handleSearch(e)}>
		<!-- Prominent keyword bar spanning the top -->
		<div class="mb-6 flex items-center gap-2">
			<Input
				type="search"
				name="keywords"
				placeholder={$t('app.search.placeholder')}
				class=" h-12 flex-grow"
				bind:value={keywords}
			/>
			<Button type="submit" class="h-12 cursor-pointer"
				>{$t('app.search.search_button')}</Button
			>
		</div>

		<!-- Filter-centric two-pane layout: persistent filter sidebar + results -->
		<div class="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
			<aside
				class="space-y-3 lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto lg:pr-1"
			>
				<div class="space-y-1.5">
					<div class="text-xs font-medium">{$t('app.search.search_options')}</div>
					<Select.Root
						type="single"
						name="matchingStrategy"
						bind:value={matchingStrategy}
					>
						<Select.Trigger class="w-full cursor-pointer">
							{triggerContent}
						</Select.Trigger>
						<Select.Content>
							{#each strategies as strategy (strategy.value)}
								<Select.Item
									value={strategy.value}
									label={strategy.label}
									class="cursor-pointer"
								>
									{strategy.label}
								</Select.Item>
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
				<AdvancedSearchPanel
					availableSources={data.ingestionSources}
					bind:selectedSources
					bind:excludedSources
					bind:fromAddresses
					bind:notFromAddresses
					bind:toAddresses
					bind:notToAddresses
					bind:ccAddresses
					bind:bccAddresses
					bind:mailboxes
					bind:dateFrom
					bind:dateTo
					bind:searchIn
					bind:hasAttachments
					bind:sort
				/>
				<!-- Second search trigger so users don't have to scroll back up after
				     setting filters; submits the same form as the top Search button. -->
				<Button type="submit" class="w-full cursor-pointer">
					{$t('app.search.search_button')}
				</Button>
			</aside>

			<div class="min-w-0">
				{#if error}
					<Alert.Root variant="destructive">
						<CircleAlertIcon class="size-4" />
						<Alert.Title>{$t('app.search.error')}</Alert.Title>
						<Alert.Description>{error}</Alert.Description>
					</Alert.Root>
				{/if}

				{#if searchResult}
					{#if searchResult.total > 0}
						<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
							<p class="text-muted-foreground">
								{$t('app.search.found_results_in', {
									total: searchResult.total,
									seconds: searchResult.processingTimeMs / 1000,
								} as any)}
							</p>

							<div class="flex items-center gap-2">
								<span class="text-muted-foreground text-xs font-medium"
									>{$t('app.search.view_label')}:</span
								>
								<div class="flex gap-1">
									<Button
										variant={viewMode === 'detailed' ? 'default' : 'outline'}
										size="sm"
										class="cursor-pointer"
										onclick={() => (viewMode = 'detailed')}
									>
										{$t('app.search.view_detailed')}
									</Button>
									<Button
										variant={viewMode === 'list' ? 'default' : 'outline'}
										size="sm"
										class="cursor-pointer"
										onclick={() => (viewMode = 'list')}
									>
										{$t('app.search.view_list')}
									</Button>
								</div>

								{#if viewMode === 'list'}
									<DropdownMenu.Root>
										<DropdownMenu.Trigger>
											{#snippet child({ props })}
												<Button
													{...props}
													variant="outline"
													size="sm"
													class="cursor-pointer"
												>
													{$t('app.search.columns_label')}
												</Button>
											{/snippet}
										</DropdownMenu.Trigger>
										<DropdownMenu.Content align="end">
											{#each Object.keys(visibleColumns) as ListColumn[] as column}
												<DropdownMenu.CheckboxItem
													checked={visibleColumns[column]}
													onCheckedChange={(value) =>
														toggleColumn(column, value)}
												>
													{listColumnLabels[column]()}
												</DropdownMenu.CheckboxItem>
											{/each}
										</DropdownMenu.Content>
									</DropdownMenu.Root>
								{/if}

								<span class="text-muted-foreground ml-2 text-xs font-medium"
									>{$t('app.search.per_page')}:</span
								>
								<Select.Root
									type="single"
									value={String(pageSize)}
									onValueChange={changePageSize}
								>
									<Select.Trigger size="sm" class="w-[72px] cursor-pointer">
										{pageSize}
									</Select.Trigger>
									<Select.Content>
										{#each pageSizes as size (size)}
											<Select.Item
												value={String(size)}
												label={String(size)}
												class="cursor-pointer"
											>
												{size}
											</Select.Item>
										{/each}
									</Select.Content>
								</Select.Root>
							</div>
						</div>

						{#if viewMode === 'list'}
							<div class="rounded-md border">
								<!-- Fixed layout keeps the table inside the results pane (beside the
								     filter sidebar): date and mailbox get fixed widths, the text
								     columns share the rest and truncate, full value on hover. -->
								<Table.Root class="table-fixed">
									<Table.Header>
										<Table.Row>
											{#each Object.keys(visibleColumns) as ListColumn[] as column}
												{#if visibleColumns[column]}
													<Table.Head class={listColumnWidths[column]}
														>{listColumnLabels[column]()}</Table.Head
													>
												{/if}
											{/each}
										</Table.Row>
									</Table.Header>
									<Table.Body class="text-sm">
										{#each searchResult.hits as hit}
											<Table.Row
												class="hover:bg-muted/50 cursor-pointer"
												onclick={() =>
													goto(`/dashboard/archived-emails/${hit.id}`)}
											>
												{#if visibleColumns.subject}
													<Table.Cell>
														<div class="truncate" title={hit.subject}>
															<a
																class="link"
																href={`/dashboard/archived-emails/${hit.id}`}
															>
																{hit.subject}
															</a>
														</div>
													</Table.Cell>
												{/if}
												{#if visibleColumns.from}
													<Table.Cell>
														<div class="truncate" title={hit.from}>
															{hit.fromName || hit.from}
														</div>
													</Table.Cell>
												{/if}
												{#if visibleColumns.to}
													{@const to = hit.to.filter(Boolean).join(', ')}
													<Table.Cell>
														<div class="truncate" title={to}>{to}</div>
													</Table.Cell>
												{/if}
												{#if visibleColumns.cc}
													{@const cc = (hit.cc ?? [])
														.filter(Boolean)
														.join(', ')}
													<Table.Cell>
														<div class="truncate" title={cc}>{cc}</div>
													</Table.Cell>
												{/if}
												{#if visibleColumns.date}
													<Table.Cell
														>{new Date(
															hit.timestamp
														).toLocaleString()}</Table.Cell
													>
												{/if}
												{#if visibleColumns.mailbox}
													<Table.Cell>
														<div class="truncate" title={hit.userEmail}>
															{hit.userEmail}
														</div>
													</Table.Cell>
												{/if}
											</Table.Row>
										{/each}
									</Table.Body>
								</Table.Root>
							</div>
						{:else}
							<div class="grid gap-4">
								{#each searchResult.hits as hit}
									{@const _formatted = hit._formatted || {}}
									<a href="/dashboard/archived-emails/{hit.id}" class="block">
										<Card>
											<CardHeader>
												<CardTitle>
													{#if !isMounted}
														<Skeleton class="h-6 w-3/4" />
													{:else}
														<div
															use:shadowRender={_formatted.subject ||
																hit.subject}
														></div>
													{/if}
												</CardTitle>
												<CardDescription
													class="divide-forground flex flex-wrap items-center space-x-2 divide-x"
												>
													<span class="pr-2">
														<span>{$t('app.search.from')}:</span>
														{#if !isMounted}
															<span
																class="bg-accent h-4 w-40 animate-pulse rounded-md"
															></span>
														{:else}
															<span
																class="inline-block"
																use:shadowRender={_formatted.fromName ||
																	hit.fromName ||
																	_formatted.from ||
																	hit.from}
															></span>
														{/if}
													</span>
													<span class="pr-2">
														<span>{$t('app.search.to')}:</span>
														{#if !isMounted}
															<span
																class="bg-accent h-4 w-40 animate-pulse rounded-md"
															></span>
														{:else}
															<span
																class="inline-block"
																use:shadowRender={_formatted.to?.join(
																	', '
																) || hit.to.join(', ')}
															></span>
														{/if}
													</span>
													<span class="pr-2">
														<span>{$t('app.search.mailbox')}:</span>
														{#if !isMounted}
															<span
																class="bg-accent h-4 w-40 animate-pulse rounded-md"
															></span>
														{:else}
															<span class="inline-block"
																>{hit.userEmail}</span
															>
														{/if}
													</span>
													<span>
														{#if !isMounted}
															<span
																class="bg-accent h-4 w-40 animate-pulse rounded-md"
															></span>
														{:else}
															<span class="inline-block">
																{new Date(
																	hit.timestamp
																).toLocaleString()}
															</span>
														{/if}
													</span>
												</CardDescription>
											</CardHeader>
											<CardContent class="space-y-2">
												<!-- Body matches -->
												{#if _formatted.body}
													{#each getHighlightedSnippets(_formatted.body) as snippet}
														<div
															class="space-y-2 rounded-md bg-slate-100 p-2 dark:bg-slate-800"
														>
															<p class="text-sm text-gray-500">
																{$t('app.search.in_email_body')}:
															</p>
															{#if !isMounted}
																<Skeleton
																	class="my-2 h-5 w-full bg-gray-200"
																/>
															{:else}
																<p
																	class="font-mono text-sm"
																	use:shadowRender={snippet}
																></p>
															{/if}
														</div>
													{/each}
												{/if}

												<!-- Attachment matches: show the (highlighted) file name whenever the
							     attachment's name OR its content matched, plus any content snippets. -->
												{#if _formatted.attachments}
													{#each _formatted.attachments as attachment, i (i)}
														{@const filenameHtml =
															attachment?.filename ?? ''}
														{@const nameHit =
															filenameHtml.includes('<em>')}
														{@const contentSnippets =
															attachment?.content
																? getHighlightedSnippets(
																		attachment.content
																	)
																: []}
														{#if attachment && (nameHit || contentSnippets.length > 0)}
															<div
																class="space-y-2 rounded-md bg-slate-100 p-2 dark:bg-slate-800"
															>
																<p
																	class="flex flex-wrap items-center gap-1 text-sm text-gray-500"
																>
																	<Paperclip
																		class="size-3.5 shrink-0"
																	/>
																	<span
																		>{$t(
																			'app.search.in_attachment_label'
																		)}:</span
																	>
																	{#if !isMounted}
																		<Skeleton
																			class="h-4 w-40 bg-gray-200"
																		/>
																	{:else}
																		<span
																			class="text-foreground break-all font-medium"
																			use:shadowRender={filenameHtml}
																		></span>
																	{/if}
																</p>
																{#each contentSnippets as snippet}
																	{#if !isMounted}
																		<Skeleton
																			class="my-2 h-5 w-full bg-gray-200"
																		/>
																	{:else}
																		<p
																			class="font-mono text-sm"
																			use:shadowRender={snippet}
																		></p>
																	{/if}
																{/each}
															</div>
														{/if}
													{/each}
												{/if}
											</CardContent>
										</Card>
									</a>
								{/each}
							</div>
						{/if}

						{#if searchResult.total > searchResult.limit}
							<div class="mt-8">
								<Pagination.Root
									count={searchResult.total}
									perPage={searchResult.limit}
									{page}
								>
									{#snippet children({ pages, currentPage })}
										<Pagination.Content>
											<Pagination.Item>
												<a href={buildPageUrl(currentPage - 1)}>
													<Pagination.PrevButton>
														<ChevronLeft class="h-4 w-4" />
														<span class="hidden sm:block"
															>{$t('app.search.prev')}</span
														>
													</Pagination.PrevButton>
												</a>
											</Pagination.Item>
											{#each pages as page (page.key)}
												{#if page.type === 'ellipsis'}
													<Pagination.Item>
														<Pagination.Ellipsis />
													</Pagination.Item>
												{:else}
													<Pagination.Item>
														<a href={buildPageUrl(page.value)}>
															<Pagination.Link
																{page}
																isActive={currentPage ===
																	page.value}
															>
																{page.value}
															</Pagination.Link>
														</a>
													</Pagination.Item>
												{/if}
											{/each}
											<Pagination.Item>
												<a href={buildPageUrl(currentPage + 1)}>
													<Pagination.NextButton>
														<span class="hidden sm:block"
															>{$t('app.search.next')}</span
														>
														<ChevronRight class="h-4 w-4" />
													</Pagination.NextButton>
												</a>
											</Pagination.Item>
										</Pagination.Content>
									{/snippet}
								</Pagination.Root>
							</div>
						{/if}
					{:else}
						<EmptyStateIcon
							icon={SearchX}
							header={$t('app.search.no_results_title')}
							text={$t('app.search.no_results_text')}
							buttonText={$t('app.search.clear_search')}
							click={clearSearch}
						/>
					{/if}
				{:else if !error}
					<EmptyStateIcon
						icon={Search}
						header={$t('app.search.search_prompt_title')}
						text={$t('app.search.search_prompt_text')}
					/>
				{/if}
			</div>
		</div>
	</form>
</div>
