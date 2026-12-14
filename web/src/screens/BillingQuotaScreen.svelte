<script lang="ts">
  import { locale } from "../lib/i18n/locale";
  import { quotaMessages } from "../lib/i18n/quota";
  import { trialText } from "../lib/i18n/trial-text";
  const copy = $derived(quotaMessages[$locale].account);
  import { startIdleRefresh } from "../lib/idle-refresh";
  import { onMount } from "svelte";
  import {
    ArrowLeft,
    Building2,
    Clock3,
    RefreshCw,
    ShieldCheck,
  } from "@lucide/svelte";
  import type { QuotaApiBillingView } from "@surreal-ck/shared/native-quota";
  import { loadBillingQuota } from "../lib/quota/client";
  import {
    capacityPresentation,
    formatQuotaDate,
    quotaApiErrorMessage,
    syncPresentation,
  } from "../lib/quota/presentation";

  let {
    accountKey,
    onback,
    onopenworkspace,
  }: {
    accountKey: string;
    onback?: () => void;
    onopenworkspace?: (slug: string) => void;
  } = $props();

  let view = $state<QuotaApiBillingView | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let reading = $state(false);
  let failure = $state.raw<{ cause: unknown } | null>(null);
  const error = $derived(failure ? quotaApiErrorMessage(failure.cause, $locale) : "");

  async function load(force: boolean): Promise<"ok" | "backoff"> {
    if (reading) return "ok";
    reading = true;
    if (force) refreshing = true;
    else if (!view) loading = true;
    failure = null;
    try {
      view = await loadBillingQuota(accountKey, force);
      return "ok";
    } catch (cause) {
      failure = { cause };
      return "backoff";
    } finally {
      loading = false;
      refreshing = false;
      reading = false;
    }
  }

  onMount(() => startIdleRefresh("quota", () => load(false)));
</script>

<div class="billing-page">
  <header class="topbar">
    <button type="button" class="back" onclick={() => onback?.()}>
      <ArrowLeft size={16} />{copy.back}
    </button>
    <div class="brand"><Building2 size={17} /><strong>{copy.title}</strong></div>
    <button type="button" class="refresh" disabled={reading} onclick={() => void load(true)}>
      <span class:spinning={refreshing}><RefreshCw size={14} /></span>{copy.refresh}
    </button>
  </header>

  <main>
    {#if error}
      <section class="empty error">
        <h1>{copy.unavailable}</h1>
        <p>{error}</p>
        <button type="button" onclick={() => void load(false)}>{copy.retry}</button>
      </section>
    {:else if loading}
      <section class="empty"><p>{copy.loading}</p></section>
    {:else if view}
      <section class="hero">
        <span class="eyebrow"><ShieldCheck size={13} />{copy.eyebrow}</span>
        <h1>{view.billing_account.name}</h1>
        <p>{view.billing_account.account_key} · {copy.covers(view.workspaces.length)}</p>
        <small><Clock3 size={12} />{copy.observed} {formatQuotaDate(view.observed_at, $locale)}</small>
      </section>

      <section class="allocation">
        <div class="section-head">
          <div>
            <h2>{copy.allocation}</h2>
            <p>{copy.intro}</p>
          </div>
        </div>

        <div class="table" role="table" aria-label={copy.label}>
          <div class="table-head" role="row">
            <span>{copy.workspace}</span><span>{copy.plan}</span><span>{copy.capacity}</span><span>{copy.sync}</span><span>{copy.data}</span>
          </div>
          {#each view.workspaces as item (item.workspace.id)}
            {@const capacity = capacityPresentation(item.utilization.capacity, $locale)}
            {@const sync = syncPresentation(item.statuses.sync, $locale)}
            <button
              type="button"
              class="table-row"
              role="row"
              onclick={() => onopenworkspace?.(item.workspace.slug)}
            >
              <div>
                <strong>{item.workspace.name}</strong>
                <small>{item.workspace.slug}</small>
              </div>
              <div>
                <strong>{item.plan_name ? trialText(item.plan_name, $locale) : copy.none}</strong>
                <small>
                  {item.subscription_status ?? copy.status}
                  {#if item.subscription?.grace_until} · {copy.grace} {formatQuotaDate(item.subscription.grace_until, $locale)}
                  {:else if item.subscription?.cancel_at} · {copy.cancel} {formatQuotaDate(item.subscription.cancel_at, $locale)}
                  {:else if item.subscription?.current_period_end} · {copy.period} {formatQuotaDate(item.subscription.current_period_end, $locale)}
                  {/if}
                </small>
              </div>
              <div>
                <strong data-tone={capacity.tone}>{capacity.label}</strong>
                <small>{item.utilization.highest_percent === null ? copy.unknown : `${item.utilization.highest_percent}%`}</small>
              </div>
              <div>
                <strong data-tone={sync.tone}>{sync.label}</strong>
                <small>{item.statuses.ledger ?? copy.ledger}</small>
              </div>
              <div>
                <strong>{item.utilization.usage_trusted ? copy.trusted : copy.unsure}</strong>
                <small>{item.utilization.stale ? copy.stale : copy.recent}</small>
              </div>
            </button>
          {:else}
            <div class="no-rows">{copy.empty}</div>
          {/each}
        </div>
      </section>
    {/if}
  </main>
</div>

<style>
  .billing-page { min-height: 100vh; background: var(--bg); color: var(--text-1); }
  .topbar {
    position: sticky;
    z-index: 10;
    top: 0;
    display: grid;
    height: 58px;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    padding: 0 24px;
    border-bottom: 1px solid var(--border);
    background: rgba(251, 250, 245, .92);
    backdrop-filter: blur(14px);
  }
  button { font: inherit; }
  .back, .refresh {
    display: inline-flex;
    width: max-content;
    height: 34px;
    align-items: center;
    gap: 7px;
    padding: 0 11px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface-2);
    color: var(--text-2);
    font-size: 12px;
    cursor: pointer;
  }
  .refresh { justify-self: end; }
  .brand { display: flex; align-items: center; gap: 8px; color: var(--primary); font-size: 13px; }
  main { width: min(1120px, calc(100% - 40px)); margin: 0 auto; padding: 44px 0 70px; }
  .hero { padding: 10px 2px 30px; }
  .eyebrow { display: inline-flex; align-items: center; gap: 6px; color: var(--primary); font-size: 11px; font-weight: 750; letter-spacing: .12em; text-transform: uppercase; }
  h1, h2, p { margin: 0; }
  h1 { margin-top: 8px; font-size: clamp(28px, 4vw, 42px); letter-spacing: -.035em; }
  .hero p { margin-top: 8px; color: var(--text-2); font-size: 13px; }
  .hero small { display: flex; align-items: center; gap: 5px; margin-top: 14px; color: var(--text-3); font-size: 11px; }
  .allocation { overflow: hidden; border: 1px solid var(--border); border-radius: 17px; background: var(--surface-2); box-shadow: 0 16px 42px -34px rgba(34, 30, 23, .5); }
  .section-head { padding: 20px 22px; border-bottom: 1px solid var(--border); }
  .section-head h2 { font-size: 16px; }
  .section-head p { margin-top: 5px; color: var(--text-3); font-size: 11px; }
  .table-head, .table-row {
    display: grid;
    grid-template-columns: 1.25fr 1fr .8fr .8fr .65fr;
    gap: 18px;
    align-items: center;
  }
  .table-head { padding: 10px 18px; background: var(--surface); color: var(--text-3); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
  .table-row {
    width: 100%;
    padding: 15px 18px;
    border: 0;
    border-top: 1px solid var(--border);
    background: var(--surface-2);
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .table-row:hover { background: #f9fbf6; }
  .table-row div { display: grid; min-width: 0; gap: 4px; }
  .table-row strong { overflow: hidden; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
  .table-row small { color: var(--text-3); font-size: 11px; }
  [data-tone="positive"] { color: var(--success); }
  [data-tone="warning"] { color: var(--warning); }
  [data-tone="critical"] { color: #b63f33; }
  [data-tone="unknown"] { color: var(--text-3); }
  .no-rows, .empty { padding: 48px 24px; color: var(--text-3); text-align: center; }
  .empty { display: grid; min-height: 50vh; place-content: center; gap: 10px; }
  .empty button { justify-self: center; padding: 8px 14px; border: 0; border-radius: 8px; background: var(--primary); color: #fff; cursor: pointer; }
  .empty.error h1 { color: var(--text-1); font-size: 22px; }
  .spinning { display: inline-flex; animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 780px) {
    .table-head { display: none; }
    .table-row { grid-template-columns: 1fr 1fr; }
    .topbar { padding: 0 12px; }
    .brand strong { display: none; }
  }

  @media (max-width: 960px) {
    button { min-height: 40px; min-width: 40px; }
  }
</style>
