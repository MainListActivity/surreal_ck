<script lang="ts">
  import { localTimestamp } from "../lib/local-time";
  import { caseMoney } from "../lib/i18n/case-money";
  import { claimLabels } from "../lib/i18n/claim-labels";
  import { claimsInterestErrorsEn } from "../lib/i18n/claims-interest-errors.en";
  import { localeTag } from "../lib/i18n/locale";
  import { claimsInterestCatalog } from "../lib/i18n/claims-interest";
  import { shellCatalog } from "../lib/i18n/shell";
  import { handleOverlayClick, modalDialog } from "../lib/modal-dialog";
  import { Calculator, RefreshCw, X } from "@lucide/svelte";
  import { untrack } from "svelte";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { DateTime } from "surrealdb";
  import { claimIdentityHint, claimReceiptNo } from "@surreal-ck/shared/claims-portal";
  import { loadBankruptcyCase } from "../lib/bankruptcy-case";
  import {
    listClaimSubmissions,
    listInterestCalculations,
    capInterestEnd,
    recalculateSubmission,
    type ClaimSubmissionListItem,
    type InterestCalculationRow,
    type RecalculateResult,
  } from "../lib/claims-interest";
  import { getSurreal } from "../lib/surreal";

  const interestCopy = $derived($claimsInterestCatalog.messages);
  const language = $derived($claimsInterestCatalog.language);
  const statuses = $derived(claimLabels[language].submission);
  let currencyCode = $state<string>();
  const money = $derived(caseMoney(language, currencyCode));

  let { onclose, layout = "modal" }: { onclose?: () => void; layout?: "modal" | "page" } = $props();

  let busy = $state(false);
  let error = $state<string | null>(null);
  let loadedForDb = $state("");
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let submissions = $state<ClaimSubmissionListItem[]>([]);
  let selected = $state<ClaimSubmissionListItem | null>(null);
  let calculations = $state<InterestCalculationRow[]>([]);
  let lastResult = $state<RecalculateResult | null>(null);
  let recalcBusyId = $state<string | null>(null);
  let acceptanceDate = $state<string | null>(null);
  let interestStartOverride = $state("");
  let interestEndOverride = $state("");
  let annualRateOverride = $state<number>();

  function submissionLabel(item: ClaimSubmissionListItem): string {
    return [claimReceiptNo(item.id), claimIdentityHint(item.identity_code)].filter(Boolean).join(" · ");
  }

  function fmtAmount(value: number | null | undefined): string {
    if (typeof value !== "number") return "—";
    return money.format(value);
  }

  function fmtTime(value: unknown): string {
    if (value instanceof DateTime) return localTimestamp(value.toDate());
    if (typeof value === "string") return localTimestamp(value);
    return "—";
  }

  async function loadCalculations(submissionId: string) {
    const db = getSurreal();
    calculations = await listInterestCalculations(db, submissionId);
  }

  async function selectSubmission(item: ClaimSubmissionListItem) {
    selected = item;
    interestStartOverride = "";
    interestEndOverride = "";
    annualRateOverride = undefined;
    lastResult = null;
    error = null;
    calculations = [];
    try {
      await loadCalculations(item.id);
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : interestCopy.operationFailed;
    }
  }

  async function recalc(item: ClaimSubmissionListItem) {
    if (busy || recalcBusyId) return;
    recalcBusyId = item.id;
    error = null;
    lastResult = null;
    try {
      const db = getSurreal();
      const res = await recalculateSubmission(db, item.id, {
        interestStartOverride, interestEndOverride, annualRateOverride,
      });
      lastResult = res;
      if (res.ok) await loadCalculations(item.id);
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : interestCopy.operationFailed;
    } finally {
      recalcBusyId = null;
    }
  }

  async function loadSubmissions() {
    const targetDb = workspaceDb;
    busy = true;
    error = null;
    try {
      const db = getSurreal();
      const [records, caseRecord] = await Promise.all([listClaimSubmissions(db), loadBankruptcyCase(db)]);
      if (workspaceDb !== targetDb) return;
      submissions = records;
      acceptanceDate = caseRecord?.acceptance_date ?? null;
      currencyCode = caseRecord?.currency_code;
      loadedForDb = targetDb;
    } catch (cause) {
      error = language === "zh" ? (cause instanceof Error ? cause.message : String(cause)) : interestCopy.operationFailed;
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (loadedForDb === db || busy) return;
      void loadSubmissions();
    });
  });
</script>

{#snippet content()}
    <header class="header">
      <div class="title-wrap">
        <Calculator size={18} />
        <h2 id="claims-interest-title">{interestCopy.title}</h2>
      </div>
      {#if layout !== "page"}
        <button type="button" class="icon-btn" aria-label="{interestCopy.close}" disabled={busy} onclick={() => onclose?.()}>
          <X size={16} />
        </button>
      {/if}
    </header>

    <p class="hint">
      {interestCopy.help}
    </p>

    <section class="panel">
      <h3>{interestCopy.submissions}</h3>
      {#if busy}
        <p class="muted">{interestCopy.loading}</p>
      {:else if submissions.length === 0}
        <p class="muted">{interestCopy.empty}</p>
      {:else}
        <table class="submissions">
          <thead>
            <tr><th>{interestCopy.receipt}</th><th>{interestCopy.principal}</th><th>{interestCopy.status}</th></tr>
          </thead>
          <tbody>
            {#each submissions as item}
              <tr class:selected={selected?.id === item.id}>
                <td>
                  <button type="button" class="link" disabled={recalcBusyId !== null} onclick={() => void selectSubmission(item)}>
                    {submissionLabel(item)}
                  </button>
                </td>
                <td class="num">{fmtAmount(item.principal)}</td>
                <td>{language === "en" && Object.hasOwn(statuses, item.status) ? statuses[item.status as keyof typeof statuses] : item.status}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>

    {#if selected}
      <section class="panel">
        <h3>{interestCopy.calculateFor} {submissionLabel(selected)}</h3>
        <div class="interest-fields">
          <label>{interestCopy.overrideStart}<input type="date" bind:value={interestStartOverride} /></label>
          <label>{interestCopy.overrideEnd}<input type="date" bind:value={interestEndOverride} max={acceptanceDate ?? undefined} /></label>
          <label>{interestCopy.overrideRate}<input type="number" min="0" step="any" bind:value={annualRateOverride} placeholder="0.05" /></label>
        </div>
        <p class="hint">
          {interestCopy.filedRange(selected.interest_start ?? interestCopy.missing, selected.interest_end ?? interestCopy.missing)}
          {#if acceptanceDate}{interestCopy.acceptanceDate} {acceptanceDate} {interestCopy.acceptanceHint}{:else}{interestCopy.noAcceptanceDate}{/if}
        </p>
        <div class="interest-actions">
          <button type="button" class="link" disabled={!acceptanceDate || recalcBusyId !== null}
            onclick={() => { interestEndOverride = capInterestEnd(interestEndOverride || selected?.interest_end || null, acceptanceDate) ?? ""; }}>
            {interestCopy.capInterest}
          </button>
          <button type="button" class="primary sm" disabled={busy || recalcBusyId !== null}
            onclick={() => { if (selected) void recalc(selected); }}>
            <RefreshCw size={13} />{recalcBusyId ? interestCopy.calculating : interestCopy.calculate}
          </button>
        </div>
        {#if lastResult && !lastResult.ok}
          <div class="status error" role="alert">
            {interestCopy.calculationFailed}{language === "en"
              ? " " + claimsInterestErrorsEn[lastResult.error.code]
              : lastResult.error.code + " · " + lastResult.error.message}
          </div>
        {/if}
        {#if lastResult?.ok}
          <table class="segments">
            <thead>
              <tr><th>{interestCopy.segment}</th><th>{interestCopy.start}</th><th>{interestCopy.endExclusive}</th><th class="num">{interestCopy.days}</th><th class="num">{interestCopy.base}</th><th class="num">{interestCopy.annualRate}</th><th class="num">{interestCopy.interest}</th></tr>
            </thead>
            <tbody>
              {#each lastResult.result.segments as seg}
                <tr>
                  <td>{seg.index + 1}</td><td>{seg.start}</td><td>{seg.end}</td>
                  <td class="num">{seg.days}</td><td class="num">{fmtAmount(seg.base)}</td>
                  <td class="num">{seg.annual_rate}</td><td class="num">{fmtAmount(seg.interest)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <div class="totals">
            <span>{interestCopy.totalInterest} <strong>{fmtAmount(lastResult.result.total_interest)}</strong></span>
            <span>{interestCopy.penalty} <strong>{fmtAmount(lastResult.result.penalty_amount)}</strong></span>
            <span>{interestCopy.total} <strong>{fmtAmount(lastResult.result.total_amount)}</strong></span>
            <span class="muted">{interestCopy.version} {lastResult.result.rule_version} {interestCopy.snapshot} {lastResult.calculation_id}</span>
          </div>
        {/if}

        <h3 class="history-title">{interestCopy.history(calculations.length)}</h3>
        {#if calculations.length === 0}
          <p class="muted">{interestCopy.emptyHistory}</p>
        {:else}
          <ul class="history">
            {#each calculations as calc}
              <li>
                <span class="mono">{calc.rule_version}</span> · {fmtTime(calc.calculated_at)} {interestCopy.historyInterest} {fmtAmount(calc.total_interest)} {interestCopy.historyPenalty} {fmtAmount(calc.penalty_amount)} {interestCopy.historyTotal} {fmtAmount(calc.total_amount)} ·
                {calc.days_total} {interestCopy.daysSeparator} {calc.segments.length} {interestCopy.segment}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}

    {#if error}
      <div class="status error" role="alert">
        <span>{error}</span>
        <button type="button" class="link" disabled={busy} onclick={() => void loadSubmissions()}>{$shellCatalog.messages.retry}</button>
      </div>
    {/if}
{/snippet}

{#if layout === "page"}
  <section class="dialog page-layout" aria-labelledby="claims-interest-title" lang={localeTag(language)}>
    {@render content()}
  </section>
{:else}
<div class="overlay" role="presentation" onclick={(event) => handleOverlayClick(event, busy, onclose)}>
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    use:modalDialog={{ onescape: () => !busy && onclose?.() }}
    aria-labelledby="claims-interest-title" lang={localeTag(language)}
  >
    {@render content()}
  </div>
</div>
{/if}

<style>
  .interest-fields, .interest-actions { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; }
  .interest-fields label { display: grid; gap: 4px; }
  .interest-fields input { padding: 6px; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--surface-2); color: inherit; }
  .dialog.page-layout {
    width: 100%;
    max-width: none;
    max-height: none;
    overflow: visible;
    box-shadow: none;
    border: 1px solid var(--border);
  }

  .overlay {
    position: fixed;
    inset: 0;
    background: rgba(15, 23, 42, 0.45);
    display: grid;
    place-items: center;
    z-index: 80;
    padding: 24px;
  }
  .dialog {
    width: min(760px, 100%);
    max-height: 86vh;
    overflow-y: auto;
    background: var(--surface);
    color: var(--text-1);
    border-radius: 16px;
    box-shadow: 0 24px 64px rgba(15, 23, 42, 0.28);
    padding: 20px 22px 22px;
    display: grid;
    gap: 14px;
  }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .title-wrap { display: flex; align-items: center; gap: 8px; }
  h2 { margin: 0; font-size: 16px; font-weight: 650; }
  h3 { margin: 0 0 10px; font-size: 13px; font-weight: 600; }
  .history-title { margin-top: 14px; }
  .hint { margin: 0; font-size: 13px; line-height: 1.5; color: var(--text-2); }
  .muted { color: var(--text-2); font-size: 12.5px; margin: 0; }
  .mono { font-family: ui-monospace, monospace; font-size: 12px; }
  .panel {
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    background: var(--surface-2);
  }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--border); }
  th { font-weight: 600; color: var(--text-2); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  tr.selected td { background: rgba(37, 99, 235, 0.06); }
  button.link {
    background: none; border: none; padding: 0; cursor: pointer;
    color: var(--primary); font: inherit; text-decoration: underline;
  }
  button.primary {
    display: inline-flex; align-items: center; gap: 6px;
    border: none; border-radius: 8px; cursor: pointer; font: inherit;
    background: var(--primary); color: #fff; padding: 6px 12px; font-size: 12.5px;
  }
  button.primary.sm { padding: 4px 10px; }
  button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
  button.icon-btn {
    display: inline-flex; align-items: center; justify-content: center;
    border: none; background: none; cursor: pointer; color: var(--text-2);
    border-radius: 6px; padding: 4px;
  }
  .status { border-radius: 10px; padding: 10px 12px; font-size: 13px; background: var(--soft); }
  .status.error { background: var(--error-bg); color: var(--error); }
  .totals { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 10px; font-size: 13px; align-items: baseline; }
  .history { margin: 0; padding-left: 18px; font-size: 12.5px; display: grid; gap: 4px; }
</style>
