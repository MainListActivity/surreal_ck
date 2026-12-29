<script lang="ts">
  import { onMount } from "svelte";
  import { contentReaderExchangeRequestSchema } from "@surreal-ck/shared";
  import { LegalSearchTimeoutError, type LegalSearchFilters, type LegalSearchResult, type LegalSearchState } from "../lib/content-search";
  import { createBrowserContentSearch, searchBrowserLegalSemantics } from "../lib/content-search-browser";
  import type { LegalRetrievalHit, LegalRetrievalResponse } from "@surreal-ck/shared";
  import { contentCatalog, contentMatchReason } from "../lib/i18n/content";
  import { localeTag } from "../lib/i18n/locale";
  import { getSurreal } from "../lib/surreal";

  let { onopen }: { onopen: (publicId: string) => void } = $props();
  const copy = $derived($contentCatalog.messages.entry);
  const common = $derived($contentCatalog.messages.common);
  const language = $derived($contentCatalog.language);
  const searcher = createBrowserContentSearch();
  let pointer = $state("");
  let invalid = $state(false);
  let filters = $state<LegalSearchFilters>({ keyword: "", kind: "all", publishedFrom: "", publishedUntil: "", jurisdiction: "", effectiveOn: "" });
  let searchStatus = $state<LegalSearchState | "loading">("loading");
  let results = $state<LegalSearchResult[]>([]);
  let total = $state(0);
  let cursor = $state<string | null>(null);
  let busy = $state(false);
  let semantic = $state(false);
  let semanticHits = $state<LegalRetrievalHit[]>([]);
  let retrieval = $state<Pick<LegalRetrievalResponse, "capability" | "notice"> | null>(null);
  const retrievalNotice = $derived(retrieval ? language === "zh" ? retrieval.notice
    : copy.searchCapability[retrieval.capability] + (semanticHits.length < 3 ? copy.fewMatches : "") : "");
  let error = $state<false | "unavailable" | "timeout">(false);
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let saved = $state<Array<{ id: string; content_public_id: string; content_version_id: string; title: string; locator?: string; note?: string }>>([]);
  let savedError = $state(false);
  let savedReady = $state(false);
  let savedLoading = $state(false);
  let savedDisposed = false;

  async function loadSaved() {
    if (savedLoading || savedDisposed) return;
    savedLoading = true;
    try {
      const rows = await getSurreal().query<typeof saved[number]>("SELECT id, created_at, content_public_id, content_version_id, title, locator, note FROM legal_reference ORDER BY created_at DESC LIMIT 100;");
      if (savedDisposed) return;
      saved = rows;
      savedReady = true;
      savedError = false;
    } catch {
      if (!savedDisposed) savedError = true;
    } finally {
      if (!savedDisposed) savedLoading = false;
    }
  }

  async function openSearch() {
    if (expiryTimer) clearTimeout(expiryTimer);
    searchStatus = "loading"; error = false;
    try {
      searchStatus = await searcher.open();
      if (searchStatus === "ready") {
        const remaining = Math.max(0, searcher.deadlineSeconds() * 1000 - Date.now());
        expiryTimer = setTimeout(() => {
          results = []; semanticHits = []; cursor = null; searchStatus = "unavailable";
          void searcher.close();
        }, remaining);
        await runSearch(false);
      }
    } catch { searchStatus = "unavailable"; }
  }
  async function runSearch(append: boolean) {
    busy = true; error = false;
    try {
      semanticHits = []; retrieval = null;
      if (semantic && filters.keyword.trim()) {
        const page = await searchBrowserLegalSemantics({
          query: filters.keyword, kind: filters.kind, jurisdiction: filters.jurisdiction,
          effectiveOn: filters.effectiveOn, publishedFrom: filters.publishedFrom, publishedUntil: filters.publishedUntil,
        });
        results = []; semanticHits = page.items; retrieval = { capability: page.capability, notice: page.notice };
        total = page.items.length; cursor = null;
        return;
      }
      const page = await searcher.search(filters, append ? cursor : null);
      results = append ? [...results, ...page.items] : page.items;
      total = page.total; cursor = page.nextCursor;
    } catch (failure) {
      error = failure instanceof LegalSearchTimeoutError ? "timeout" : "unavailable";
      semanticHits = []; if (!append) results = [];
    }
    finally { busy = false; }
  }
  function submitPointer(event: SubmitEvent) {
    event.preventDefault();
    const result = contentReaderExchangeRequestSchema.safeParse({ contentPublicId: pointer });
    invalid = !result.success;
    if (result.success) onopen(result.data.contentPublicId);
  }
  onMount(() => { void openSearch(); void loadSaved(); return () => { savedDisposed = true; if (expiryTimer) clearTimeout(expiryTimer); void searcher.close(); }; });
</script>

<section class="entry" lang={localeTag(language)}>
  <span class="eyebrow">{copy.eyebrow}</span>
  <h1>{copy.title}</h1>
  <p>{copy.intro}</p>
  {#if searchStatus === "loading"}
    <p role="status">{copy.loading}</p>
  {:else if searchStatus === "not_member"}
    <p role="alert">{copy.notMember}</p>
  {:else if searchStatus === "not_authorized"}
    <p role="alert">{copy.notAuthorized}</p>
  {:else if searchStatus === "unavailable"}
    <p role="alert">{copy.unavailable}</p>
    <button type="button" onclick={() => void openSearch()}>{copy.retry}</button>
  {:else if searchStatus === "empty"}
    <p role="status">{copy.empty}</p>
    <button type="button" onclick={() => void openSearch()}>{copy.refresh}</button>
  {:else}
    <form class="filters" onsubmit={(event) => { event.preventDefault(); void runSearch(false); }}>
      <label>{copy.keywords}<input bind:value={filters.keyword} placeholder={copy.keywordPlaceholder} /></label>
      <label><span>{copy.mode}</span><select bind:value={semantic}><option value={false}>{copy.keyword}</option><option value={true}>{copy.hybrid}</option></select></label>
      <label>{copy.type}<select bind:value={filters.kind}><option value="all">{copy.all}</option><option value="legislation">{copy.kinds.legislation}</option><option value="judicial_document">{copy.kinds.judicial_document}</option></select></label>
      <label>{copy.publishedFrom}<input type="date" bind:value={filters.publishedFrom} /></label>
      <label>{copy.publishedUntil}<input type="date" bind:value={filters.publishedUntil} /></label>
      <label>{copy.jurisdiction}<input bind:value={filters.jurisdiction} placeholder={copy.jurisdictionPlaceholder} /></label>
      <label>{copy.effectiveDate}<input type="date" bind:value={filters.effectiveOn} /></label>
      <button type="submit" disabled={busy}>{busy ? copy.searchPending : copy.search}</button>
    </form>
    {#if error === "timeout"}
      <p role="alert">{copy.searchTimedOut}</p>
      <button type="button" onclick={() => void runSearch(false)}>{copy.retry}</button>
    {:else if error}
      <p role="alert">{copy.searchFailed}</p>
      <button type="button" onclick={() => void openSearch()}>{common.reverify}</button>
    {:else if busy}
      <p role="status">{copy.searching}</p>
    {:else if results.length === 0 && semanticHits.length === 0}
      <p role="status">{copy.noMatches}</p>
      {#if retrievalNotice}<p role="status">{retrievalNotice}</p>{/if}
    {:else}
      <p role="status">{copy.resultCount(total)}</p>
      {#if retrievalNotice}<p role="status">{retrievalNotice}</p>{/if}
    {/if}
    {#if !error && (semanticHits.length > 0 || results.length > 0)}
      <p class="coverage">{copy.originalLanguage}</p>
      <ul class="results">
        {#each semanticHits as hit (hit.versionId)}
          <li>
            <button type="button" onclick={() => onopen(hit.publicId)}><span data-source-text>{hit.title}</span></button>
            <small>{hit.versionLabel ?? common.revision(hit.revision)} · {hit.explanation.map(reason => contentMatchReason(reason, copy)).join(" · ")}</small>
            {#each hit.sources as source (source.versionId)}
              <small>{copy.source(source.sourceUrl)} · <button type="button" onclick={() => onopen(source.publicId)}>{copy.openVersion}</button></small>
            {/each}
          </li>
        {/each}
        {#each results as item (item.id)}
          <li>
            <button type="button" onclick={() => onopen(item.publicId)}><span data-source-text>{item.title}</span></button>
            <small>{item.kind === "legislation" ? copy.kinds.legislation : copy.kinds.judicial_document} · {item.versionLabel ?? common.revision(item.revision)} · {item.publishedOn ?? copy.missingPublished} · {item.jurisdiction ?? copy.missingJurisdiction} · {item.effectiveOn ?? copy.missingEffective}</small>
            <small>{copy.source(item.sourceUrl)}</small>
          </li>
        {/each}
      </ul>
      {#if cursor}<button type="button" disabled={busy} onclick={() => void runSearch(true)}>{copy.more}</button>{/if}
      {#if results.some((item) => !item.jurisdiction || !item.publishedOn || !item.effectiveOn)}<p class="coverage">{copy.partialMetadata}</p>{/if}
    {/if}
  {/if}
  <section class="saved" aria-label={copy.savedRegion}>
    <h2>{copy.saved}</h2>
    {#if savedError}
      <p role="alert">{copy.savedUnavailable}</p>
      {#if savedReady}<p role="status">{copy.savedLastRead}</p>{/if}
      {#if savedLoading}<p role="status">{copy.savedLoading}</p>{/if}
      <button type="button" disabled={savedLoading} onclick={() => void loadSaved()}>{copy.retry}</button>
    {:else if savedLoading || !savedReady}
      <p role="status">{copy.savedLoading}</p>
    {:else if saved.length === 0}<p>{copy.noSaved}</p>{/if}
    <ul class="results">
      {#each saved as card (String(card.id))}
        <li>
          <button type="button" onclick={() => onopen(card.content_public_id)}><span data-source-text>{card.title}</span></button>
          <small>{copy.savedVersion(card.content_version_id, card.locator ?? common.fullText)}</small>
          {#if card.note}<p>{card.note}</p>{/if}
        </li>
      {/each}
    </ul>
  </section>
  <details>
    <summary>{copy.openByPointer}</summary>
    <form class="pointer" onsubmit={submitPointer}>
      <label for="content-public-id">{copy.publicId}</label>
      <input id="content-public-id" bind:value={pointer} autocomplete="off" spellcheck="false" aria-invalid={invalid} />
      <button type="submit">{copy.verifyAndOpen}</button>
      {#if invalid}<small role="alert">{copy.invalidPointer}</small>{/if}
    </form>
  </details>
</section>

<style>
  .entry { max-width: 900px; padding: 44px; }
  .eyebrow { color: var(--brand-strong); font-size: 12px; font-weight: 700; letter-spacing: .07em; }
  h1 { font-family: var(--font-serif); font-size: 32px; margin: 12px 0; }
  p { color: var(--text-2); line-height: 1.7; }
  .filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 24px 0; }
  label { display: grid; gap: 7px; font-weight: 600; }
  input, select { min-width: 0; border: 1px solid var(--border); border-radius: 9px; background: var(--surface); padding: 10px; }
  button { border: 0; border-radius: 9px; background: var(--primary); color: white; padding: 10px 16px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  .results { list-style: none; padding: 0; display: grid; gap: 12px; }
  .results li { display: grid; gap: 6px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 16px; }
  .results button { justify-self: start; background: transparent; color: var(--brand-strong); padding: 0; text-align: left; font-weight: 700; }
  small, .coverage { color: var(--text-3); overflow-wrap: anywhere; }
  details { margin-top: 30px; border-top: 1px solid var(--border); padding-top: 16px; }
  .saved { margin-top: 30px; border-top: 1px solid var(--border); padding-top: 16px; }
  .pointer { display: grid; gap: 10px; margin-top: 12px; }
  @media (max-width: 640px) { .entry { padding: 24px; } .filters { grid-template-columns: 1fr; } }
</style>
