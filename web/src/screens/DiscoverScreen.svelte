<script lang="ts">
  import { onMount } from "svelte";
  import type { DiscoverEvaluation, DiscoverOverview } from "@surreal-ck/shared";
  import {
    askDiscover,
    coverageLabel,
    DiscoverClientError,
    fetchDiscoverOverview,
    kindLabel,
    sendDiscoverEvent,
  } from "../lib/discover";
  import { isAuthenticated } from "../lib/auth";
  import { contentCatalog } from "../lib/i18n/content";
  import { errorCatalog } from "../lib/i18n/errors";
  import { localeTag } from "../lib/i18n/locale";

  /**
   * LCA11 公开发现页：访客和登录成员共用。
   * 访客看到覆盖范围、安全聚合、策划示例与有限元数据；
   * 登录成员额外得到有依据的覆盖结论（full/partial/locked/unavailable）
   * 和至多一个下一步建议。页面不展示正文、摘要或裁判结论。
   */
  let { onlogin }: { onlogin?: () => void } = $props();
  const copy = $derived($contentCatalog.messages.discover);
  const language = $derived($contentCatalog.language);

  let overview = $state<DiscoverOverview | null>(null);
  let overviewError = $state(false);
  let question = $state("");
  let asking = $state(false);
  let askError = $state<{ detail?: string; limited: boolean } | null>(null);
  let result = $state<DiscoverEvaluation | null>(null);
  let suggestionDismissed = $state(false);
  let suggestionActed = $state<string | null>(null);

  const member = $derived(isAuthenticated());
  const askErrorText = $derived(askError && (
    askError.limited && $errorCatalog.language === language ? $errorCatalog.messages.codes["public-rate-limited"]
      : (language === "zh" && askError.detail) || copy.askFailed
  ));

  async function ask() {
    const q = question.trim();
    if (!q || asking) return;
    asking = true;
    askError = null;
    result = null;
    suggestionDismissed = false;
    suggestionActed = null;
    try {
      const next = await askDiscover(q, member);
      result = { coverage: "unavailable", coveredCollections: [], gapCollections: [], suggestion: null, entry: { kind: "none", planKey: null }, retainedNote: "", ...next };
    } catch (error) {
      askError = {
        detail: error instanceof Error ? error.message : undefined,
        limited: error instanceof DiscoverClientError && error.status === 429,
      };
    } finally {
      asking = false;
    }
  }

  function dismissSuggestion() {
    if (!result?.suggestion) return;
    suggestionDismissed = true;
    void sendDiscoverEvent({
      kind: "suggestion_dismissed",
      scopeKinds: result.scope.kinds,
      scopeCollections: result.scope.collectionKeys,
      planKey: result.suggestion.planKey,
      moduleKey: null,
      conversion: "dismissed",
    });
  }

  function actOnSuggestion() {
    const suggestion = result?.suggestion;
    if (!suggestion) return;
    suggestionActed = result?.entry.kind === "upgrade" ? "upgrade" : "request";
    void sendDiscoverEvent({
      kind: result?.entry.kind === "upgrade" ? "entry_click" : "entry_request",
      scopeKinds: result?.scope.kinds ?? [],
      scopeCollections: result?.suggestion?.coversCollections ?? [],
      planKey: suggestion.planKey,
      moduleKey: null,
      conversion: result?.entry.kind === "upgrade" ? "clicked" : "requested",
    });
  }

  onMount(() => {
    void fetchDiscoverOverview()
      .then((value) => { overview = value; })
      .catch(() => { overviewError = true; });
  });
</script>

<main class="discover" lang={localeTag(language)}>
  <span class="eyebrow">{copy.eyebrow}</span>
  <h1>{copy.title}</h1>
  <p>{copy.intro}</p>

  <form class="ask" onsubmit={(event) => { event.preventDefault(); void ask(); }}>
    <label for="discover-question">{copy.question}</label>
    <textarea id="discover-question" bind:value={question} rows="3" maxlength="500"
      placeholder={copy.placeholder}></textarea>
    <button type="submit" disabled={asking || !question.trim()}>{asking ? copy.asking : copy.ask}</button>
  </form>
  {#if askErrorText}<p role="alert">{askErrorText}</p>{/if}

  {#if result}
    <section class="scope" aria-label={copy.explanation}>
      <h2>{copy.scope}</h2>
      {#if result.scope.matchedCount === 0}
        <p>{copy.noMatches}</p>
      {:else}
        <p>
          {copy.matched(result.scope.matchedCount,
            result.scope.kinds.map(kind => kindLabel(kind, copy)).join(copy.separator),
            result.scope.jurisdictions.join(copy.separator))}
        </p>
        <ul class="items">
          {#each result.matchedItems as item (item.publicId)}
            <li>
              <strong>{item.title}</strong>
              <small>
                {kindLabel(item.kind, copy)}
                {#if item.jurisdiction} · {item.jurisdiction}{/if}
                {#if item.publishedOn} · {copy.published(item.publishedOn)}{/if}
                · {item.sourceLabel}
              </small>
              {#if item.collectionKeys.length}
                <small>{copy.collectionList(item.collectionKeys.join(copy.separator))}</small>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}

      {#if member}
        <section class="coverage-card" aria-label={copy.coverageTitle}>
          <h3>{copy.coverage(coverageLabel(result.coverage, copy))}</h3>
          <p>{language === "zh" ? result.retainedNote : result.coveredCollections.length
            ? copy.retained(result.coveredCollections.join(copy.separator)) : copy.noConfirmedCoverage}</p>
          {#if result.gapCollections.length}
            <p>{copy.gaps(result.gapCollections.join(copy.separator))}</p>
          {/if}
          {#if result.suggestion && !suggestionDismissed}
            <div class="suggestion">
              <p>{copy.suggestedPlan(result.suggestion.planName, result.suggestion.coversCollections.join(copy.separator))}</p>
              {#if suggestionActed}
                <p role="status">{copy.recorded}</p>
              {:else if result.entry.kind === "upgrade"}
                <button type="button" onclick={actOnSuggestion}>{copy.requestUpgrade(result.suggestion.planName)}</button>
              {:else if result.entry.kind === "request_admin"}
                <button type="button" onclick={actOnSuggestion}>{copy.askAdmin(result.suggestion.planName)}</button>
              {/if}
              <button type="button" class="ghost" onclick={dismissSuggestion}>{copy.dismiss}</button>
            </div>
          {:else if !result.suggestion && (result.coverage === "partial" || result.coverage === "locked")}
            <p>{copy.noPlan}</p>
          {/if}
        </section>
      {:else}
        <p class="login-hint">
          {copy.signInHint}
          {#if onlogin}<button type="button" class="ghost" onclick={onlogin}>{copy.signIn}</button>{/if}
        </p>
      {/if}
    </section>
  {/if}

  <section class="aggregates" aria-label={copy.aggregates}>
    <h2>{copy.coverageScope}</h2>
    {#if overviewError}
      <p role="alert">{copy.overviewFailed}</p>
    {:else if !overview}
      <p role="status">{copy.overviewLoading}</p>
    {:else}
      <p>{copy.publishedTotal(overview.aggregates.totalItems, overview.aggregates.latestPublishedOn)}</p>
      {#if overview.aggregates.kinds.length}
        <p>{copy.kindTotals(overview.aggregates.kinds.map((k) => `${kindLabel(k.key, copy)} ${k.count}`).join(copy.aggregateSeparator))}</p>
      {/if}
      {#if overview.aggregates.jurisdictions.length}
        <p>{copy.jurisdictionTotals(overview.aggregates.jurisdictions.map((j) => `${j.key} ${j.count}`).join(copy.aggregateSeparator))}</p>
      {/if}
      {#if overview.aggregates.collections.length}
        <p>{copy.collectionList(overview.aggregates.collections.map((c) => `${c.key} ${c.count}`).join(copy.aggregateSeparator))}</p>
      {/if}
    {/if}
  </section>

  {#if overview?.examples.length}
    <section class="examples" aria-label={copy.examplesRegion}>
      <h2>{copy.examples}</h2>
      <ul class="items">
        {#each overview.examples as example (example.key)}
          <li>
            <strong>{example.title}</strong>
            <p>{example.summary}</p>
            {#if example.citationLabels.length}
              <small>{copy.publicReferences(example.citationLabels.join(copy.separator))}</small>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</main>

<style>
  .discover { max-width: 900px; padding: 44px; margin: 0 auto; }
  .eyebrow { color: var(--brand-strong); font-size: 12px; font-weight: 700; letter-spacing: .07em; }
  h1 { font-family: var(--font-serif); font-size: 32px; margin: 12px 0; }
  h2 { font-size: 20px; margin: 24px 0 8px; }
  h3 { font-size: 16px; margin: 0 0 8px; }
  p { color: var(--text-2); line-height: 1.7; }
  .ask { display: grid; gap: 10px; margin: 20px 0; }
  label { font-weight: 600; }
  textarea { border: 1px solid var(--border); border-radius: 9px; background: var(--surface); padding: 10px; font: inherit; resize: vertical; }
  button { border: 0; border-radius: 9px; background: var(--primary); color: white; padding: 10px 16px; cursor: pointer; justify-self: start; }
  button:disabled { opacity: .6; cursor: wait; }
  button.ghost { background: transparent; color: var(--brand-strong); font-weight: 700; padding: 10px 0; }
  .items { list-style: none; padding: 0; display: grid; gap: 12px; }
  .items li { display: grid; gap: 6px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 16px; }
  small { color: var(--text-3); overflow-wrap: anywhere; }
  .coverage-card { border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 16px; margin-top: 16px; }
  .suggestion { border-top: 1px dashed var(--border); margin-top: 12px; padding-top: 12px; }
  .login-hint { margin-top: 16px; }
  .aggregates, .examples { margin-top: 32px; border-top: 1px solid var(--border); padding-top: 16px; }
  @media (max-width: 640px) { .discover { padding: 24px; } }
</style>
