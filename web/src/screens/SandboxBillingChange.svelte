<script lang="ts">
  import { onDestroy } from "svelte";
  import type { BillingMessages } from "../lib/i18n/billing.zh";
  import {
    confirmSandboxBillingChange, quoteSandboxBillingChange, readSandboxBillingChange, SandboxBillingIssue,
    type SandboxBillingQuote, type SandboxBillingRequest, type SandboxBillingState,
  } from "../lib/workspace-billing";

  let { slug, copy, languageTag, periodEnd, onapplied }: {
    slug: string; copy: BillingMessages; languageTag: string; periodEnd: string | null; onapplied?: () => void;
  } = $props();
  const controller = new AbortController();
  onDestroy(() => controller.abort());

  let open = $state(false);
  let loading = $state(false);
  let declinedOrPending = $state<SandboxBillingState>(null);
  let current = $state<{ activePlan: string; seats: number } | null>(null);
  let seats = $state<number | undefined>(undefined);
  let quote = $state<SandboxBillingQuote | null>(null);
  let uiError = $state<keyof typeof copy.change | null>(null);

  const canPrepare = $derived(current && !loading && !quote
    && declinedOrPending !== "accepted" && declinedOrPending !== "dispatching" && declinedOrPending !== "unknown");
  const dateFormat = $derived(new Intl.DateTimeFormat(languageTag, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }));
  function money(minor: string) {
    if (!/^\d{1,18}$/u.test(minor)) return "—";
    const n = BigInt(minor);
    return new Intl.NumberFormat(languageTag, { style: "currency", currency: "USD", currencyDisplay: "code" })
      .formatToParts(n / 100n).map((p) => p.type === "fraction" ? String(n % 100n).padStart(2, "0") : p.value).join("");
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    uiError = null;
    try {
      const result = await readSandboxBillingChange(slug, controller.signal);
      current = result;
      const newlyApplied = result.state === "applied" && declinedOrPending !== "applied";
      declinedOrPending = result.state;
      if (newlyApplied) onapplied?.();
      seats = Math.min(result.seats + 1, 100);
    } catch {
      if (!controller.signal.aborted) uiError = "missing";
    } finally { loading = false; }
  }

  async function requestQuote(request: SandboxBillingRequest) {
    if (!canPrepare) return;
    loading = true;
    uiError = null;
    try { quote = await quoteSandboxBillingChange(slug, controller.signal, request); }
    catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof SandboxBillingIssue && error.code === "paddle-change-pending") declinedOrPending = "unknown";
      else uiError = "quoteFailed";
    } finally { loading = false; }
  }

  async function confirm() {
    if (loading || !quote) return;
    if (Date.parse(quote.expiresAt) <= Date.now()) {
      quote = null;
      uiError = "quoteExpired";
      return;
    }
    loading = true;
    uiError = null;
    const quoted = quote;
    quote = null;
    try {
      const result = await confirmSandboxBillingChange(slug, controller.signal, quoted.quoteId);
      declinedOrPending = result.state;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof SandboxBillingIssue && error.code === "paddle-change-refresh-required") {
        uiError = "quoteExpired";
      } else {
        // On a lost response we must not send a second confirmation.
        declinedOrPending = "unknown";
      }
    } finally { loading = false; }
  }
</script>

<section class="sandbox-change" aria-label={copy.change.title}>
  <button type="button" class="change-button" onclick={() => { open = !open; if (open && !current) void refresh(); }}>
    {copy.change.title}
  </button>
  {#if open}
    <div class="change-body">
      <p>{copy.change.sandboxOnly}</p>
      {#if uiError}<p role="alert">{copy.change[uiError]}</p>{/if}
      {#if declinedOrPending}
        <p role="status">{copy.change[declinedOrPending]}</p>
        <button type="button" class="change-button" onclick={refresh} disabled={loading}>{copy.change.refresh}</button>
      {/if}
      {#if current}
        <p>{copy.plan}：{copy.plans[current.activePlan as keyof typeof copy.plans] ?? copy.unavailable} · {copy.seats}：{current.seats}</p>
      {/if}
      {#if quote}
        <dl aria-label={copy.change.review}>
          <dt>{copy.plan}</dt><dd>{copy.plans[quote.planCode as keyof typeof copy.plans] ?? copy.unavailable}</dd>
          <dt>{copy.seats}</dt><dd>{quote.seats}</dd>
          <dt>{copy.change.dueNow}</dt><dd>{money(quote.dueNowMinor)}</dd>
          <dt>{copy.change.nextBill}</dt><dd>{money(quote.nextDueMinor)} · {dateFormat.format(new Date(quote.nextBilledAt))} UTC</dd>
        </dl>
        <p>{copy.change.confirmNote}</p>
        <div class="change-actions">
          <button type="button" class="change-button" onclick={confirm} disabled={loading}>{copy.change.confirmCharge}</button>
          <button type="button" class="change-button" onclick={() => { quote = null; }}>{copy.change.closeQuote}</button>
        </div>
      {:else if canPrepare && current}
        <div class="change-actions">
          {#if current.activePlan.startsWith("team_")}
            <button type="button" class="change-button" onclick={() => requestQuote({ kind: "plan", tier: "business" })}>{copy.change.previewUpgrade}</button>
          {/if}
          {#if current.seats < 100}
            <label for="sandbox-change-seats">{copy.change.newSeats}</label>
            <input id="sandbox-change-seats" type="number" min={current.seats + 1} max="100" step="1" bind:value={seats} />
            <button type="button" class="change-button"
              disabled={typeof seats !== "number" || !Number.isInteger(seats) || seats <= current.seats || seats > 100}
              onclick={() => typeof seats === "number" && requestQuote({ kind: "seats", seats })}>{copy.change.previewSeats}</button>
          {/if}
        </div>
      {/if}
      {#if loading}<p role="status">{copy.change.loading}</p>{/if}
      <p>{copy.change.reductionOff}
        {#if periodEnd}{copy.change.currentPeriodEnd} <time datetime={periodEnd}>{dateFormat.format(new Date(periodEnd))} UTC</time>.{/if}
      </p>
    </div>
  {/if}
</section>

<style>
  .sandbox-change { border-top: 1px solid var(--border); margin: 0 22px 16px; padding: 14px 0 0; }
  .change-body { margin-top: 10px; display: grid; gap: 10px; }
  .change-body p, .change-body dl { margin: 0; }
  .change-body dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 10px; }
  .change-body dd { margin: 0; }
  .change-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .change-actions input { width: 78px; font: inherit; color: var(--text-1); background: var(--bg); }
  .change-button { border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--text-1); padding: 5px 9px; }
</style>
