<script lang="ts">
  import { onMount } from "svelte";
  import TrialNotice from "./TrialNotice.svelte";
  import { loadTrialStatus, type TrialStatus } from "../../lib/quota/trial";
  import { startIdleRefresh } from "../../lib/idle-refresh";
  import {
    AlertTriangle,
    ArrowRight,
    CheckCircle2,
    Clock3,
    Database,
    Gauge,
    RefreshCw,
    ShieldAlert,
  } from "@lucide/svelte";
  import type {
    QuotaApiCustomerView,
    QuotaApiOperatorView,
    QuotaApiWorkspaceView,
  } from "@surreal-ck/shared/native-quota";
  import { locale, localeTag } from "../../lib/i18n/locale";
  import { quotaMessages } from "../../lib/i18n/quota";
  import { api } from "../../lib/api";
  import type { CustomerProductEntitlementView } from "@surreal-ck/shared";
  import { loadWorkspaceQuota } from "../../lib/quota/client";
  import { getWorkspaceWriteStatus } from "../../lib/workspace-store.svelte";
  import { loadTranscriptionUsage, type TranscriptionUsage as Usage } from "../../lib/transcription-usage";
  import TranscriptionUsage from "./TranscriptionUsage.svelte";
  import {
    formatQuotaAiActions,
    formatQuotaCount,
    formatQuotaDate,
    productEntitlementPresentation,
    productPlanLabel,
    resourcePlanLabel,
    quotaApiErrorMessage,
    quotaResourceLabel,
    statusCards,
    summarizeQuotaMatches,
  } from "../../lib/quota/presentation";

  const copy = $derived(quotaMessages[$locale]);

  let { slug }: { slug: string } = $props();

  let view = $state<QuotaApiWorkspaceView | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let error = $state("");
  let reading = $state(false);
  const lifetime = new AbortController();
  let product = $state<CustomerProductEntitlementView | null>(null);
  let transcription = $state<Usage | null>(null);
  const productCopy = $derived(product ? productEntitlementPresentation(product, $locale) : null);
  let productError = $state("");
  let trial = $state<TrialStatus | null>(null);
  let trialError = $state("");
  async function loadTrial() {
    try {
      const current = await loadTrialStatus(slug, lifetime.signal);
      if (lifetime.signal.aborted) return false;
      const changed = trial?.state === "active" && current?.state !== trial.state;
      trial = current;
      trialError = "";
      if (changed && !refreshing) void loadProduct(slug);
      return true;
    } catch {
      if (lifetime.signal.aborted) return false;
      trial = null;
      trialError = copy.trialError;
      return false;
    }
  }

  const detailed = $derived<
    QuotaApiCustomerView | QuotaApiOperatorView | null
  >(
    view?.view === "workspace_admin" || view?.view === "operator"
      ? view
      : null,
  );
  const cards = $derived(detailed ? statusCards(detailed.statuses, $locale, {
    writeStatus: getWorkspaceWriteStatus(),
    trialEnded: trial?.state === "ended",
    subscriptionStatus: detailed.billing_account?.subscription.status ?? null,
  }) : []);
  const pendingChange = $derived(
    detailed?.desired
      && detailed.applied
      && (
        detailed.desired.entitlement_revision
          !== detailed.applied.entitlement_revision
        || detailed.desired.plan_key !== detailed.applied.plan_key
      )
      ? detailed.desired
      : null,
  );

  async function load(force: boolean) {
    if (!slug || reading) return false;
    reading = true;
    if (force) {
      refreshing = true;
      void loadProduct(slug);
    } else if (!view) loading = true;
    error = "";
    try {
      // Each source has its own failure state. An unreachable quota ledger is not trial expiry.
      const [quota, trialOk, usage] = await Promise.allSettled([
        loadWorkspaceQuota(slug, force),
        loadTrial(),
        loadTranscriptionUsage(slug, lifetime.signal),
      ]);
      if (lifetime.signal.aborted) return false;
      view = quota.status === "fulfilled" ? quota.value : null;
      if (quota.status === "rejected") error = quotaApiErrorMessage(quota.reason, $locale);
      transcription = usage.status === "fulfilled" ? usage.value : null;
      return quota.status === "fulfilled" && trialOk.status === "fulfilled" && trialOk.value && usage.status === "fulfilled";
    } finally {
      loading = false;
      refreshing = false;
      reading = false;
    }
  }

  function utilizationWidth(percent: number | null): number {
    return percent === null ? 0 : Math.max(0, Math.min(percent, 100));
  }

  let productRevision = 0;
  async function loadProduct(current: string) {
    const revision = ++productRevision;
    product = null;
    productError = "";
    try {
      const response = await api.api.workspaces[":slug"]["product-entitlement"].$get({ param: { slug: current } });
      if (!response.ok) throw new Error("entitlement-unavailable");
      const next = await response.json() as CustomerProductEntitlementView;
      if (revision === productRevision && !lifetime.signal.aborted) product = next;
    } catch {
      if (revision === productRevision && !lifetime.signal.aborted) productError = copy.contentError;
    }
  }

  // WorkspaceSettingsScreen keys this component by slug.
  onMount(() => {
    const current = slug;
    if (!current) return;
    let first = true;
    const stop = startIdleRefresh("quota", async () => {
      if (first) {
        first = false;
        void loadProduct(current);
      }
      return await load(false) ? "ok" : "backoff";
    });
    return () => {
      stop();
      lifetime.abort();
    };
  });
</script>

<section class="quota-section" aria-label={copy.aria}>
  {#if trial && !loading}
    <TrialNotice {trial} language={$locale} admin={Boolean(detailed)} details={Boolean(detailed)} />
  {:else if trialError}<p role="status">{trialError}</p>{/if}
  <header class="quota-head">
    <div>
      <span class="eyebrow"><Gauge size={13} />{copy.aria}</span>
      <h2>{copy.heading}</h2>
      <p>{copy.intro}</p>
    </div>
    <button
      type="button"
      class="refresh-button"
      disabled={loading || reading}
      onclick={() => void load(true)}
    >
      <span class:spinning={refreshing}><RefreshCw size={14} /></span>
      {refreshing ? copy.refreshing : copy.refresh}
    </button>
  </header>

  {#if error}
    <div class="notice error" role="alert">
      <AlertTriangle size={17} />
      <div><strong>{copy.loadError}</strong><span>{error}</span></div>
    </div>
  {:else if loading}
    <div class="loading-grid" aria-label={copy.loading}>
      {#each [1, 2, 3, 4] as item (item)}
        <span></span>
      {/each}
    </div>
  {:else if view?.view === "participant"}
    <div class="participant-card">
      <ShieldAlert size={22} />
      <div>
        <strong>{copy.participant}</strong>
        <p>{copy.participantHint}</p>
      </div>
    </div>
  {:else if view?.view === "billing_admin"}
    <div class="billing-summary">
      <div>
        <span>{copy.plan}</span>
        <strong>{view.plan_name ? resourcePlanLabel(view.plan_name, view.plan_key, $locale) : copy.unassigned}</strong>
        <small>{view.subscription_status ?? copy.unknownStatus}</small>
      </div>
      <div>
        <span>{copy.utilization}</span>
        <strong>{view.utilization.highest_percent === null ? copy.unknownCount : `${view.utilization.highest_percent}%`}</strong>
        <small>{copy.aggregationHint}</small>
      </div>
      {#if view.utilization.stale || !view.utilization.usage_trusted}
        <div class="notice warning">
          <Clock3 size={16} />
          <span>{copy.aggregationWarning}</span>
        </div>
      {/if}
    </div>
  {:else if detailed}
    <div class="plan-row">
      <article class="plan-card current">
        <div class="plan-icon"><Database size={19} /></div>
        <div>
          <span>{copy.applied}</span>
          <h3>{detailed.applied?.plan_name ? resourcePlanLabel(detailed.applied.plan_name, detailed.applied.plan_key, $locale) : copy.noPlan}</h3>
          {#if detailed.applied}
            <p>{copy.revision(formatQuotaCount(detailed.applied.plan_revision, $locale))}</p>
          {:else}
            <p>{copy.provisioning}</p>
          {/if}
        </div>
        {#if detailed.applied}
          <span class="plan-check"><CheckCircle2 size={17} /></span>
        {/if}
      </article>

      {#if pendingChange}
        <span class="plan-arrow"><ArrowRight size={18} /></span>
        <article class="plan-card pending">
          <div>
            <span>{copy.pending}</span>
            <h3>{resourcePlanLabel(pendingChange.plan_name, pendingChange.plan_key, $locale)}</h3>
            <p>{copy.effective(formatQuotaDate(pendingChange.effective_at, $locale))}</p>
          </div>
          <Clock3 size={17} />
        </article>
      {/if}
    </div>

    {#if detailed.billing_account}
      <a
        class="billing-link"
        href={`/billing/${encodeURIComponent(detailed.billing_account.account_key)}/quota`}
      >
        <span>
          {copy.billingAccount}<strong>{detailed.billing_account.name}</strong>
          · {detailed.billing_account.subscription.status}
        </span>
        <ArrowRight size={14} />
      </a>
    {/if}

    {#if detailed.stale || !detailed.usage_trusted}
      <div class="notice warning" role="status">
        <AlertTriangle size={17} />
        <div>
          <strong>{detailed.stale ? copy.stale : copy.untrusted}</strong>
          <span>{copy.unknownHint}</span>
        </div>
      </div>
    {/if}

    <div class="status-grid">
      {#each cards as card (card.key)}
        <article class="status-card" data-tone={card.tone}>
          <span>{card.title}</span>
          <strong>{card.label}</strong>
          <p>{card.description}</p>
        </article>
      {/each}
    </div>

    <div class="usage-head">
      <div>
        <h3>{copy.usage}</h3>
        <p>
          {copy.observed(formatQuotaDate(detailed.observed_at, $locale))}
          {#if detailed.cache_age_ms !== null} · {copy.cache(Math.round(detailed.cache_age_ms / 1000))}{/if}
        </p>
      </div>
      <span class:trusted={detailed.usage_trusted}>
        {detailed.usage_trusted ? copy.trusted : copy.unknownLedger}
      </span>
    </div>

    <details class="resource-details" open={detailed.resources.length <= 12}>
      <summary>{copy.details(formatQuotaCount(detailed.resources.length, $locale))}</summary>
      <div class="resource-list">
        {#each detailed.resources as resource (resource.key)}
          <article class="resource-card">
            <div class="resource-title">
              <div>
                <span class="resource-kind">{resource.resource}</span>
                <strong>{quotaResourceLabel(resource, $locale)}</strong>
                <p>{resource.description ?? (resource.selector.kind === "exact" && resource.selector.table
                  ? copy.selectorExact(resource.selector.table)
                  : resource.selector.description === quotaMessages.zh.selectorRegex ? copy.selectorRegex : resource.selector.description)}</p>
              </div>
              <div class="resource-count">
                <strong>{formatQuotaCount(resource.usage.used, $locale)}</strong>
                <span>
                  / {resource.usage.kind === "unlimited" ? copy.unlimited : formatQuotaCount(resource.usage.limit, $locale)}
                </span>
              </div>
            </div>
            <div
              class="meter"
              class:unknown={resource.usage.utilization_percent === null}
              class:over={resource.usage.over_limit}
            >
              <span style={`width: ${utilizationWidth(resource.usage.utilization_percent)}%`}></span>
            </div>
            <div class="resource-meta">
              <span>
                {#if resource.usage.kind === "finite"}
                  {copy.remaining(formatQuotaCount(resource.usage.remaining, $locale))}
                {:else}
                  {copy.noLimit}
                {/if}
              </span>
              {#if resource.selector.kind === "regex" && resource.selector.pattern}
                <code>{resource.selector.pattern}</code>
                {#if resource.selector.matched_tables?.length}
                  {@const matches = summarizeQuotaMatches(resource.selector.matched_tables)}
                  <span class="matched-tables">{copy.matched(matches.names.join(copy.listSeparator))}{#if matches.more > 0} · {copy.more(formatQuotaCount(matches.more, $locale))}{/if}</span>
                {/if}
              {:else if resource.selector.kind === "exact" && resource.selector.table}
                <code>{resource.selector.table}</code>
              {/if}
            </div>
          </article>
        {:else}
          <div class="empty-usage">{copy.empty}</div>
        {/each}
      </div>
    </details>
  {/if}

  {#if view && view.view !== "participant"}
  <div class="product-entitlement">
    <div class="usage-head">
      <div>
        <h3>{copy.content}</h3>
        <p>{copy.contentHint}</p>
      </div>
    </div>
    {#if productError}
      <div class="notice error" role="alert"><AlertTriangle size={17} /><span>{productError}</span></div>
    {:else if !product || !productCopy}
      <p class="product-waiting">{copy.readingContent}</p>
    {:else}
      {@const { planKey, planNameEn, planName } = product.baseSource}
      <div class="product-grid">
        <article>
          <span>{copy.contentScope}</span>
          <strong>{productCopy.summary}</strong>
          {#if productCopy.contentDetail}<p>{productCopy.contentDetail}</p>{/if}
        </article>
        <article>
          <span>{copy.source}</span>
          <strong>{product.content.sources.map((source) => source.kind === "base" ? productPlanLabel(source.label, planKey, $locale, planNameEn) : source.label).join(copy.listSeparator) || copy.noSource}</strong>
          <p>{productPlanLabel(planName ?? copy.noProduct, planKey, $locale, planNameEn)}{#if product.baseSource.planRevision} · v{product.baseSource.planRevision}{/if}</p>
        </article>
        <article>
          <span>{copy.aiCredits}</span>
          <strong>{product.ai.ledger === "ok" && product.ai.consumableAllowance !== null ? copy.available(formatQuotaCount(product.ai.consumableAllowance, $locale)) : productCopy.aiLedger}</strong>
          {#if product.ai.ledger === "ok" && product.ai.consumableAllowance === 0 && product.ai.actions.length}
            <p role="status">{copy.aiEmpty}</p>
          {/if}
          <p>{formatQuotaAiActions(product.ai.actions, $locale)}{typeof product.ai.settled === "number" ? ` · ${copy.settled(formatQuotaCount(product.ai.settled, $locale))}` : ""}</p>
          <TranscriptionUsage usage={transcription} languageTag={localeTag($locale)} />
        </article>
        <article>
          <span>{copy.resourceCapacity}</span>
          <strong>{product.resource.appliedPlanName ? resourcePlanLabel(product.resource.appliedPlanName, product.resource.appliedPlanKey, $locale) : copy.notApplied}</strong>
          <p>{productCopy.resourceStatus}</p>
        </article>
      </div>
    {/if}
    {#if !product && transcription}
      <TranscriptionUsage usage={transcription} languageTag={localeTag($locale)} />
    {/if}
  </div>
  {/if}
</section>

<style>
  .resource-details > summary { cursor: pointer; margin-bottom: 12px; }
  .matched-tables { overflow-wrap: anywhere; }

  .quota-section {
    flex-shrink: 0;
    border: 1px solid var(--border);
    border-radius: 18px;
    background: var(--surface-2);
    box-shadow: 0 14px 36px -30px rgba(34, 30, 23, .35);
    overflow: hidden;
  }

  .quota-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 20px;
    padding: 24px 26px 20px;
    border-bottom: 1px solid var(--border);
    background: linear-gradient(135deg, rgba(231, 240, 228, .85), rgba(255, 255, 255, .9));
  }

  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
    color: var(--primary);
    font-size: 11px;
    font-weight: 750;
    letter-spacing: .12em;
    text-transform: uppercase;
  }

  h2, h3, p { margin: 0; }
  h2 { font-size: 20px; }
  .quota-head p, .usage-head p { margin-top: 5px; color: var(--text-3); font-size: 12px; }
  .product-entitlement { padding: 8px 26px 24px; border-top: 1px solid var(--border); }
  .product-waiting { margin: 8px 0 0; color: var(--text-3); font-size: 13px; }
  .product-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .product-grid article { padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .product-grid span, .product-grid p { color: var(--text-3); font-size: 12px; }
  .product-grid strong { display: block; margin: 4px 0; font-size: 15px; }
  @media (max-width: 720px) { .product-grid { grid-template-columns: 1fr; } }

  .refresh-button {
    display: inline-flex;
    height: 36px;
    align-items: center;
    gap: 7px;
    padding: 0 12px;
    border: 1px solid var(--border-dark);
    border-radius: 10px;
    background: rgba(255, 255, 255, .75);
    color: var(--text-2);
    font: inherit;
    font-size: 12px;
    font-weight: 650;
    cursor: pointer;
  }

  .refresh-button:disabled { opacity: .55; cursor: default; }
  .spinning { display: inline-flex; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .loading-grid, .status-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    padding: 22px 26px;
  }
  .loading-grid span { height: 102px; border-radius: 13px; background: var(--soft); animation: pulse 1.2s ease-in-out infinite alternate; }
  @keyframes pulse { to { opacity: .45; } }

  .notice, .participant-card {
    display: flex;
    align-items: flex-start;
    gap: 11px;
    margin: 18px 26px 0;
    padding: 13px 14px;
    border: 1px solid rgba(204, 107, 58, .24);
    border-radius: 12px;
    background: #fff8ed;
    color: #8b4a2a;
    font-size: 12px;
  }
  .notice > div, .participant-card > div { display: grid; gap: 3px; }
  .notice span, .participant-card p { line-height: 1.5; }
  .notice.error { border-color: rgba(184, 55, 55, .22); background: #fff2f0; color: #9b3030; }
  .participant-card { margin-bottom: 20px; }
  .participant-card strong { color: var(--text-1); }
  .participant-card p { color: var(--text-2); }

  .plan-row {
    display: flex;
    align-items: stretch;
    gap: 12px;
    padding: 22px 26px 0;
  }
  .plan-card {
    position: relative;
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    gap: 13px;
    padding: 17px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface);
  }
  .plan-card.current { border-color: rgba(47, 122, 76, .28); background: var(--success-bg); }
  .plan-card.pending { border-style: dashed; }
  .plan-icon { display: grid; width: 38px; height: 38px; place-items: center; border-radius: 11px; background: var(--surface-2); color: var(--primary); }
  .plan-card span { color: var(--text-3); font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; }
  .plan-card h3 { margin-top: 3px; font-size: 17px; }
  .plan-card p { margin-top: 3px; color: var(--text-2); font-size: 11px; }
  .plan-check { margin-left: auto; color: var(--success); }
  .plan-arrow { align-self: center; color: var(--text-3); }
  .billing-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin: 10px 26px 0;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    color: var(--text-2);
    font-size: 11px;
    text-decoration: none;
  }
  .billing-link:hover { border-color: var(--primary); color: var(--primary); }

  .status-card {
    min-height: 104px;
    padding: 14px;
    border: 1px solid var(--border);
    border-radius: 13px;
    background: var(--surface);
  }
  .status-card > span { color: var(--text-3); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
  .status-card strong { display: block; margin-top: 7px; font-size: 14px; }
  .status-card p { margin-top: 6px; color: var(--text-3); font-size: 11px; line-height: 1.45; }
  .status-card[data-tone="positive"] strong { color: var(--success); }
  .status-card[data-tone="warning"] strong { color: var(--warning); }
  .status-card[data-tone="critical"] strong { color: #b63f33; }
  .status-card[data-tone="unknown"] strong { color: var(--text-3); }

  .usage-head {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    padding: 4px 26px 12px;
  }
  .usage-head h3 { font-size: 14px; }
  .usage-head > span { padding: 4px 8px; border-radius: 999px; background: var(--soft); color: var(--text-3); font-size: 11px; font-weight: 700; }
  .usage-head > span.trusted { background: var(--success-bg); color: var(--success); }

  .resource-list { display: grid; gap: 9px; padding: 0 26px 26px; }
  .resource-card { padding: 15px 16px; border: 1px solid var(--border); border-radius: 13px; background: var(--surface-2); }
  .resource-title { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
  .resource-title > div:first-child { min-width: 0; }
  .resource-kind { margin-right: 7px; padding: 2px 5px; border-radius: 5px; background: var(--primary-light); color: var(--primary); font-size: 11px; font-weight: 750; text-transform: uppercase; }
  .resource-title strong { font-size: 13px; }
  .resource-title p { margin-top: 5px; color: var(--text-3); font-size: 11px; }
  .resource-count { flex-shrink: 0; color: var(--text-3); font-size: 11px; }
  .resource-count strong { color: var(--text-1); font-size: 18px; font-variant-numeric: tabular-nums; }

  .meter { height: 7px; margin-top: 13px; overflow: hidden; border-radius: 999px; background: var(--soft); }
  .meter span { display: block; height: 100%; border-radius: inherit; background: var(--primary); }
  .meter.over span { background: #b63f33; }
  .meter.unknown { background: repeating-linear-gradient(135deg, var(--soft), var(--soft) 5px, #e2dccf 5px, #e2dccf 10px); }

  .resource-meta { display: flex; min-width: 0; flex-wrap: wrap; gap: 8px 12px; margin-top: 8px; color: var(--text-3); font-size: 11px; }
  .resource-meta code { max-width: 100%; overflow: hidden; padding: 2px 5px; border-radius: 4px; background: var(--soft); color: var(--text-2); text-overflow: ellipsis; white-space: nowrap; }
  .empty-usage { padding: 24px; border: 1px dashed var(--border-dark); border-radius: 13px; color: var(--text-3); font-size: 12px; text-align: center; }

  .billing-summary { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; padding: 22px 26px; }
  .billing-summary > div:not(.notice) { display: grid; gap: 5px; padding: 16px; border: 1px solid var(--border); border-radius: 13px; }
  .billing-summary span, .billing-summary small { color: var(--text-3); font-size: 11px; }
  .billing-summary strong { font-size: 17px; }
  .billing-summary .notice { grid-column: 1 / -1; margin: 0; }

  @media (max-width: 900px) {
    .status-grid, .loading-grid { grid-template-columns: repeat(2, 1fr); }
    .plan-row { flex-direction: column; }
    .plan-arrow { transform: rotate(90deg); }
  }
  @media (max-width: 620px) {
    .quota-head { flex-direction: column; }
    .status-grid, .loading-grid, .billing-summary { grid-template-columns: 1fr; }
  }

  @media (max-width: 960px) {
    .refresh-button { min-height: 40px; }
  }
</style>
