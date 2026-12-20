<script lang="ts">
  import { onDestroy } from "svelte";
  import { periodEndCancelDeadline, periodEndControls, periodEndErrorKey } from "../lib/sandbox-period-end";
  import type { BillingMessages } from "../lib/i18n/billing.zh";
  import {
    cancelSandboxPeriodEndChange,
    confirmSandboxBillingChange,
    quoteSandboxBillingChange,
    readSandboxBillingChange,
    readSandboxPeriodEndChange,
    scheduleSandboxPeriodEndChange,
    SandboxBillingIssue,
    type SandboxBillingQuote,
    type SandboxBillingRequest,
    type SandboxBillingState,
    type SandboxPeriodEndChange,
    type SandboxPeriodEndRequest,
  } from "../lib/workspace-billing";

  let { slug, copy, languageTag, currentPeriodEnd, periodEndEnabled, onapplied }: {
    slug: string;
    copy: BillingMessages;
    languageTag: string;
    currentPeriodEnd: string | null;
    periodEndEnabled: boolean;
    onapplied?: () => void;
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
  let periodEndChange = $state<SandboxPeriodEndChange | null>(null);
  let periodEndSeats = $state<number | undefined>(undefined);
  let periodEndLoading = $state(false);
  let periodEndChecked = $state(false);
  let periodEndErrorCode = $state<string | null>(null);
  let periodEndNeedsRefresh = $state(false);
  let periodEndRefreshNotice = $state<string | null>(null);
  let periodEndDraft = $state<SandboxPeriodEndRequest | null>(null);

  const periodEndAvailability = $derived(periodEndControls({
    enabled: periodEndEnabled, checked: periodEndChecked, needsRefresh: periodEndNeedsRefresh,
    inFlight: periodEndChange?.inFlight === true, cancelable: periodEndChange?.cancelable === true,
  }));
  const periodEndUnverified = $derived(periodEndAvailability.unverified);
  const canPrepare = $derived(current && !loading && !quote && !periodEndUnverified && !periodEndLoading
    && periodEndAvailability.canImmediate && declinedOrPending !== "accepted"
    && declinedOrPending !== "dispatching" && declinedOrPending !== "unknown");
  const dateFormat = $derived(new Intl.DateTimeFormat(languageTag, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }));
  function money(minor: string) {
    if (!/^\d{1,18}$/u.test(minor)) return "—";
    const n = BigInt(minor);
    return new Intl.NumberFormat(languageTag, { style: "currency", currency: "USD", currencyDisplay: "code" })
      .formatToParts(n / 100n).map((p) => p.type === "fraction" ? String(n % 100n).padStart(2, "0") : p.value).join("");
  }
  function formatDate(value: string | null) {
    if (!value) return copy.unavailable;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? copy.unavailable : dateFormat.format(date) + " UTC";
  }
  function periodEndStateCopy(state: Exclude<SandboxPeriodEndChange["state"], null>) {
    switch (state) {
      case "pending": return copy.periodEnd.states.pending;
      case "executing": return copy.periodEnd.states.executing;
      case "retryable": return copy.periodEnd.states.retryable;
      case "applied": return copy.periodEnd.states.applied;
      case "failed": return copy.periodEnd.states.failed;
      case "missed": return copy.periodEnd.states.missed;
      case "canceled": return copy.periodEnd.states.canceled;
    }
  }
  function periodEndErrorMessage(code: string | null) {
    return code ? copy.periodEnd.errors[periodEndErrorKey(code)] : null;
  }
  function periodEndCancelDeadlinePreview() {
    return formatDate(periodEndCancelDeadline(currentPeriodEnd));
  }

  async function refreshPeriodEnd() {
    if (!periodEndEnabled) {
      periodEndChecked = true;
      return;
    }
    periodEndLoading = true;
    const refreshNotice = periodEndRefreshNotice;
    periodEndRefreshNotice = null;
    periodEndErrorCode = null;
    periodEndNeedsRefresh = false;
    try {
      const next = await readSandboxPeriodEndChange(slug, controller.signal);
      periodEndChange = next;
      periodEndChecked = true;
      periodEndNeedsRefresh = false;
      periodEndErrorCode = refreshNotice;
      if (next.inFlight) periodEndDraft = null;
      if (next.effectiveProjectionAt) void refresh();
    } catch (error) {
      if (!controller.signal.aborted) {
        periodEndChecked = false;
        periodEndNeedsRefresh = true;
        periodEndErrorCode = "period-end-read-failed";
      }
    } finally {
      if (!controller.signal.aborted) periodEndLoading = false;
    }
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
      periodEndSeats = Math.max(3, result.seats - 1);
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
      else if (error instanceof SandboxBillingIssue && (error.code === "paddle-change-period-end-pending" || error.code === "paddle-change-immediate-pending")) {
        periodEndRefreshNotice = error.code;
        void refreshPeriodEnd();
      } else uiError = "quoteFailed";
    } finally { loading = false; }
  }

  async function schedulePeriodEnd(request: SandboxPeriodEndRequest) {
    if (!periodEndEnabled || periodEndLoading || !periodEndChecked || periodEndChange?.inFlight === true) return;
    periodEndLoading = true;
    periodEndErrorCode = null;
    periodEndNeedsRefresh = false;
    try {
      const result = await scheduleSandboxPeriodEndChange(slug, controller.signal, request);
      periodEndChange = {
        state: result.state, inFlight: true, targetPlan: result.planCode, targetSeats: result.seats,
        effectiveAt: result.effectiveAt, cancelDeadlineAt: result.cancelDeadlineAt,
        effectiveProjectionAt: null, providerAppliedAt: null, cancelable: true,
      };
      periodEndDraft = null;
      periodEndChecked = true;
    } catch (error) {
      if (!controller.signal.aborted) {
        periodEndErrorCode = error instanceof SandboxBillingIssue ? error.code : "unknown";
        periodEndNeedsRefresh = true;
        periodEndChecked = false;
      }
    } finally {
      if (!controller.signal.aborted) periodEndLoading = false;
    }
  }

  async function cancelPeriodEnd() {
    if (!periodEndAvailability.canCancel || periodEndLoading) return;
    periodEndLoading = true;
    periodEndErrorCode = null;
    periodEndNeedsRefresh = false;
    try {
      await cancelSandboxPeriodEndChange(slug, controller.signal);
      await refreshPeriodEnd();
    } catch (error) {
      if (!controller.signal.aborted) {
        periodEndErrorCode = error instanceof SandboxBillingIssue ? error.code : "unknown";
        periodEndNeedsRefresh = true;
        periodEndChecked = false;
      }
    } finally {
      if (!controller.signal.aborted) periodEndLoading = false;
    }
  }

  function choosePeriodEnd(request: SandboxPeriodEndRequest) {
    periodEndDraft = request;
    periodEndErrorCode = null;
    periodEndNeedsRefresh = false;
  }

  function clearPeriodEndDraft() {
    periodEndDraft = null;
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
      if (error instanceof SandboxBillingIssue && error.code === "paddle-change-refresh-required") uiError = "quoteExpired";
      else declinedOrPending = "unknown";
    } finally { loading = false; }
  }
</script>

<section class="sandbox-change" aria-label={copy.change.title}>
  <button type="button" class="change-button" onclick={() => {
    open = !open;
    if (open) {
      if (!current) void refresh();
      if (periodEndEnabled) void refreshPeriodEnd();
    }
  }}>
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
          <button type="button" class="change-button" onclick={confirm} disabled={loading || periodEndUnverified}>{copy.change.confirmCharge}</button>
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

      {#if periodEndEnabled}
        <section class="period-end" aria-label={copy.periodEnd.title}>
          <h3>{copy.periodEnd.title}</h3>
          {#if periodEndLoading}<p role="status">{copy.periodEnd.loading}</p>{/if}
          {#if periodEndErrorCode}
            <p role="alert">{periodEndErrorMessage(periodEndErrorCode)}</p>
            {#if periodEndNeedsRefresh}
              <button type="button" class="change-button" onclick={refreshPeriodEnd} disabled={periodEndLoading}>{copy.periodEnd.refresh}</button>
            {/if}
          {/if}
          {#if periodEndDraft}
            <div class="period-end-confirm" role="group" aria-label={copy.periodEnd.title}>
              <p>{copy.periodEnd.confirm}</p>
              <p>{copy.periodEnd.target}：
                {#if periodEndDraft.kind === "plan"}{copy.plans.business_usd_monthly} → {copy.plans.team_usd_monthly} · {current?.seats ?? copy.unavailable} {copy.seats}
                {:else}{periodEndDraft.seats} {copy.seats}{/if}
              </p>
              <p>{copy.periodEnd.confirmCancelRule}</p>
              <dl aria-label={copy.periodEnd.title}>
                <dt>{copy.periodEnd.effectiveAt}</dt><dd>{formatDate(currentPeriodEnd)}</dd>
                <dt>{copy.periodEnd.cancelDeadlineAt}</dt><dd>{periodEndCancelDeadlinePreview()}</dd>
              </dl>
              <p>{copy.periodEnd.confirmDetails}</p>
              <div class="period-end-actions">
                <button type="button" class="change-button" onclick={() => periodEndDraft && schedulePeriodEnd(periodEndDraft)}
                  disabled={periodEndLoading || periodEndUnverified}>{copy.periodEnd.confirmButton}</button>
                <button type="button" class="change-button" onclick={clearPeriodEndDraft} disabled={periodEndLoading}>{copy.periodEnd.back}</button>
              </div>
            </div>
          {:else if periodEndChange?.inFlight === true && periodEndChange.state}
            <p role="status">{periodEndStateCopy(periodEndChange.state)}</p>
            <dl aria-label={copy.periodEnd.target}>
              <dt>{copy.periodEnd.target}</dt>
              <dd>{periodEndChange.targetPlan ? (copy.plans[periodEndChange.targetPlan as keyof typeof copy.plans] ?? periodEndChange.targetPlan) : copy.unavailable}
                · {periodEndChange.targetSeats ?? copy.unavailable} {copy.seats}</dd>
              <dt>{copy.periodEnd.effectiveAt}</dt><dd>{formatDate(periodEndChange.effectiveAt)}</dd>
              <dt>{copy.periodEnd.cancelDeadlineAt}</dt><dd>{formatDate(periodEndChange.cancelDeadlineAt)}</dd>
            </dl>
            {#if periodEndChange.cancelable}
              <button type="button" class="change-button" onclick={cancelPeriodEnd} disabled={periodEndLoading || !periodEndAvailability.canCancel}>{copy.periodEnd.cancel}</button>
            {/if}
          {:else}
            {#if periodEndChange?.state === "canceled"}<p role="status">{copy.periodEnd.canceled}</p>{/if}
            {#if periodEndChange?.state === "applied" && periodEndChange.effectiveProjectionAt}
              <p role="status">{copy.periodEnd.appliedAt.replace("{time}", () => formatDate(periodEndChange?.effectiveAt ?? null))}</p>
            {/if}
            {#if periodEndChange?.state === "failed"}
              <p role="alert">{copy.periodEnd.states.failed}</p>
            {/if}
            {#if periodEndChange?.state === "missed"}
              <p role="alert">{copy.periodEnd.states.missed}</p>
            {/if}
            <div class="period-end-actions">
              {#if current?.activePlan.startsWith("business_")}
                <button type="button" class="change-button" onclick={() => choosePeriodEnd({ kind: "plan", tier: "team" })}
                  disabled={!periodEndAvailability.canSchedule || periodEndLoading}>{copy.periodEnd.scheduleTeam}</button>
              {/if}
              {#if current && current.seats > 3}
                <label for="period-end-seats">{copy.change.newSeats}</label>
                <input id="period-end-seats" type="number" min="3" max={current.seats - 1} step="1" bind:value={periodEndSeats} />
                <button type="button" class="change-button"
                  disabled={!periodEndAvailability.canSchedule || periodEndLoading || typeof periodEndSeats !== "number"
                    || !Number.isInteger(periodEndSeats) || periodEndSeats < 3 || periodEndSeats >= current.seats}
                  onclick={() => typeof periodEndSeats === "number" && choosePeriodEnd({ kind: "seats", seats: periodEndSeats })}>{copy.periodEnd.scheduleSeats}</button>
              {/if}
            </div>
          {/if}
          <p>{copy.periodEnd.periodEnds} <time datetime={currentPeriodEnd ?? undefined}>{formatDate(currentPeriodEnd)}</time></p>
        </section>
      {:else}
        <p>{copy.periodEnd.unavailable}</p>
      {/if}
    </div>
  {/if}
</section>

<style>
  .sandbox-change { border-top: 1px solid var(--border); margin: 0 22px 16px; padding: 14px 0 0; }
  .change-body { margin-top: 10px; display: grid; gap: 10px; }
  .change-body p, .change-body dl { margin: 0; }
  .change-body dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 10px; }
  .change-body dd { margin: 0; }
  .change-actions, .period-end-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .period-end { border-top: 1px solid var(--border); padding-top: 12px; display: grid; gap: 10px; }
  .period-end h3 { margin: 0; font-size: 1rem; }
  .period-end-confirm { border: 1px solid var(--border); border-radius: 6px; padding: 10px; display: grid; gap: 8px; }
  .change-actions input, .period-end-actions input { width: 78px; min-width: 0; min-height: 32px; box-sizing: border-box; border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; font: inherit; color: var(--text-1); background: var(--bg); }
  .change-button { border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--text-1); padding: 5px 9px; cursor: pointer; }
  .change-button:disabled { opacity: 0.5; cursor: not-allowed; }
  .period-end > .change-button { justify-self: start; }
  @media (max-width: 420px) {
    .sandbox-change { margin-inline: 14px; }
    .change-actions, .period-end-actions { align-items: stretch; }
    .change-actions .change-button, .period-end-actions .change-button { flex: 1 1 100%; min-height: 40px; }
    .period-end > .change-button { justify-self: stretch; min-height: 40px; }
    .change-actions input, .period-end-actions input { width: 100%; min-height: 40px; }
  }
</style>