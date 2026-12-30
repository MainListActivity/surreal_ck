<script lang="ts">
  import { untrack } from "svelte";
  import { bankruptcyCalendarDate } from "@surreal-ck/shared/bankruptcy-deadlines";
  import type { DateTime } from "surrealdb";
  import { reorgConversionHistory } from "./BankruptcyCasePanel.svelte";
  import type { ProcedureConversion } from "../lib/bankruptcy-case";
  import {
    effectiveReorgMilestoneStatus, loadReorgExecution, REORG_MILESTONE_GROUPS, DEFAULT_REORG_MILESTONE_GROUP,
    saveReorgInvestor, saveReorgMilestone,
    saveReorgSupervisionReport, summarizeReorgExecution, syncForfeitedDepositToEstateAsset,
    type ReorgInvestor, type ReorgInvestorInput, type ReorgMilestone, type ReorgMilestoneInput,
  } from "../lib/reorg-execution";
  import { bankruptcyCaseCatalog } from "../lib/i18n/bankruptcy-case";
  import { CaseExecutionError } from "../lib/case-execution-error";
  import { caseExecutionCatalog } from "../lib/i18n/case-execution";
  import { caseMoney } from "../lib/i18n/case-money";
  import { getSurreal, type SurrealConn } from "../lib/surreal";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  let { timeZone, canEdit, closeout = false, conversions = [], currencyCode, onconvert, onupdated }: {
    timeZone?: string;
    canEdit: boolean;
    closeout?: boolean;
    conversions?: readonly ProcedureConversion[];
    currencyCode?: string;
    onconvert?: () => void;
    onupdated?: () => void;
  } = $props();
  const { messages, language } = $derived($caseExecutionCatalog);
  const copy = $derived(messages.reorg);
  const money = $derived(caseMoney(language, currencyCode));
  let ledger = $state<Awaited<ReturnType<typeof loadReorgExecution>>>();
  let investor = $state<{ prior?: ReorgInvestor; data: ReorgInvestorInput }>();
  let milestone = $state<{ prior?: ReorgMilestone; data: ReorgMilestoneInput }>();
  let report = $state<{ summary: string; updatedAt: DateTime }>();
  let referenceDate = $state("");
  let busy = $state(false);
  let error = $state<{ cause: unknown }>();
  const visibleError = $derived(error && (error.cause instanceof CaseExecutionError ? messages.errors[error.cause.code]
    : language === "zh" && error.cause instanceof Error
    && /^(请|台账记录)/u.test(error.cause.message) ? error.cause.message : copy.failed));
  let notice = $state("");

  const totals = $derived(ledger && summarizeReorgExecution(ledger.investors, ledger.milestones, referenceDate));

  async function reload(conn: SurrealConn) {
    ledger = await loadReorgExecution(conn);
    referenceDate = bankruptcyCalendarDate(new Date(), timeZone) ?? "";
  }

  async function run(operation: (conn: SurrealConn) => Promise<void>) {
    if (busy) return;
    busy = true;
    error = undefined;
    notice = "";
    try {
      await operation(getSurreal());
    } catch (cause) {
      error = { cause };
    } finally {
      busy = false;
    }
  }

  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let loadedForDb = $state("");

  $effect(() => {
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    untrack(() => {
      if (busy || loadedForDb === db) return;
      void run(async (conn) => {
        await reload(conn);
        if (workspaceDb === db) loadedForDb = db;
      });
    });
  });

  function editInvestor(prior?: ReorgInvestor) {
    investor = { prior, data: {
      ...(prior ?? { investor_name: "", investor_role: "strategic", committed_amount: 0, deposit_amount: 0, paid_amount: 0, status: "intended" }),
      deposit_disposition: prior?.deposit_disposition ?? "held", deposit_disposition_amount: prior?.deposit_disposition_amount ?? 0,
      deposit_disposition_note: prior?.deposit_disposition_note ?? "",
    } };
  }

  function syncDeposit(row: ReorgInvestor) {
    if (!canEdit) return;
    void run(async (conn) => {
      await syncForfeitedDepositToEstateAsset(conn, row);
      onupdated?.();
      await reload(conn);
      notice = copy.synced;
    });
  }

  function editMilestone(prior?: ReorgMilestone) {
    milestone = { prior, data: prior ? { ...prior } : {
      installment_title: "", target_group: DEFAULT_REORG_MILESTONE_GROUP, due_date: "", planned_amount: 0, actual_paid_amount: 0, status: "pending",
    } };
  }

  function save(event: SubmitEvent, kind: "investor" | "milestone" | "report") {
    event.preventDefault();
    if (!canEdit || (closeout && kind !== "investor")) return;
    const nextInvestor = investor;
    const nextMilestone = milestone;
    const nextReport = report;
    void run(async (conn) => {
      if (kind === "investor" && nextInvestor) {
        await saveReorgInvestor(conn, nextInvestor.data, nextInvestor.prior);
        investor = undefined;
      } else if (kind === "milestone" && nextMilestone) {
        await saveReorgMilestone(conn, nextMilestone.data, nextMilestone.prior);
        milestone = undefined;
      } else if (kind === "report" && nextReport) {
        await saveReorgSupervisionReport(conn, nextReport.summary, nextReport.updatedAt);
        report = undefined;
      }
      await reload(conn);
      onupdated?.();
    });
  }
</script>

<section class="ledger" aria-labelledby="reorg-ledger-heading">
  <header class="toolbar">
    <h3 id="reorg-ledger-heading">{closeout ? copy.closeout : copy.title}</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload)}>{copy.refresh}</button>
  </header>
  {#if visibleError}<p class="error" role="alert">{visibleError}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {@render reorgConversionHistory(conversions, $bankruptcyCaseCatalog.messages, money)}
  {#if ledger && totals}
    <div class="facts">
      <div><strong>{copy.investmentProgress}</strong><span>{money.format(totals.investment.actual)} / {money.format(totals.investment.planned)} · {totals.investment.pct?.toFixed(2) ?? "—"}{totals.investment.pct !== null ? "%" : ""}</span></div>
      <div><strong>{copy.repaymentProgress}</strong><span>{money.format(totals.repayment.actual)} / {money.format(totals.repayment.planned)} · {totals.repayment.pct?.toFixed(2) ?? "—"}{totals.repayment.pct !== null ? "%" : ""}</span></div>
    </div>
    {#if !closeout && (totals.defaultedInvestors || totals.atRiskMilestones)}
      <div class="risk" role="status">
        <p>{copy.risk(totals.defaultedInvestors, totals.atRiskMilestones)}</p>
        {#if onconvert}<button type="button" disabled={busy} onclick={onconvert}>{copy.recordConversion}</button>{/if}
      </div>
    {/if}

    <div class="toolbar"><h4>{copy.investors}</h4>{#if canEdit && !closeout}<button type="button" disabled={busy} onclick={() => editInvestor()}>{copy.addInvestor}</button>{/if}</div>
    {#if investor && canEdit}
      <form class="fields" onsubmit={(event) => save(event, "investor")}>
        <label>{copy.investorName}<input required maxlength="256" readonly={closeout} bind:value={investor.data.investor_name} /></label>
        <label>{copy.investorRole}<select disabled={closeout} bind:value={investor.data.investor_role}>
          {#each Object.entries(copy.roles) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>{money.label(copy.commitment)}<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.committed_amount} /></label>
        <label>{money.label(copy.deposit)}<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.deposit_amount} /></label>
        <label>{money.label(copy.funded)}<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.paid_amount} /></label>
        <label>{copy.performance}<select bind:value={investor.data.status}>
          {#each Object.entries(copy.statuses) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>{copy.disposition}<select bind:value={investor.data.deposit_disposition}>
          {#each Object.entries(copy.depositDispositions) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>{money.label(copy.dispositionAmount)}<input type="number" min="0" max={investor.data.deposit_amount} step="0.01"
          required disabled={investor.data.deposit_disposition === "held"} bind:value={investor.data.deposit_disposition_amount} /></label>
        <label class="wide">{copy.dispositionBasis}<textarea maxlength="1000" rows="2" bind:value={investor.data.deposit_disposition_note}></textarea></label>
        {#if !closeout}<label class="wide">{copy.contactNote}<textarea maxlength="2000" rows="2" bind:value={investor.data.contact_note}></textarea></label>{/if}
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>{copy.saveInvestor}</button><button type="button" onclick={() => { investor = undefined; }}>{copy.cancel}</button></div>
      </form>
    {/if}
    {#if ledger.investors.length}
      <div class="table-scroll">
        <table aria-label={copy.investors}>
          <thead><tr><th>{copy.name}</th><th>{copy.type}</th><th>{copy.commitment}</th><th>{copy.deposit}</th><th>{copy.funded}</th><th>{copy.status}</th><th>{copy.contactNote}</th>
            <th>{copy.disposition}</th><th>{copy.dispositionAmount}</th><th>{copy.dispositionBasis}</th><th>{copy.linkedAsset}</th>{#if canEdit}<th>{copy.actions}</th>{/if}</tr></thead>
          <tbody>{#each ledger.investors as row (String(row.id))}
            <tr><td>{row.investor_name}</td><td>{copy.roles[row.investor_role]}</td><td>{row.committed_amount.toFixed(2)}</td>
              <td>{row.deposit_amount.toFixed(2)}</td><td>{row.paid_amount.toFixed(2)}</td><td>{copy.statuses[row.status]}</td>
              <td>{row.contact_note ?? "—"}</td><td>{copy.depositDispositions[row.deposit_disposition ?? "held"]}</td>
              <td>{(row.deposit_disposition_amount ?? 0).toFixed(2)}</td><td>{row.deposit_disposition_note ?? "—"}</td>
              <td>{row.deposit_asset_exists ? copy.linked : row.linked_estate_asset_id ? copy.missingAsset : copy.unlinked}</td>
              {#if canEdit}<td><div class="toolbar deposit-actions">
                <button type="button" disabled={busy} onclick={() => editInvestor(row)}>{closeout ? copy.editDisposition : copy.edit}</button>
                {#if row.deposit_disposition === "forfeited_to_estate" && (row.deposit_disposition_amount ?? 0) > 0}
                  <button type="button" disabled={busy || Boolean(investor)} onclick={() => syncDeposit(row)}>
                    {row.deposit_asset_exists ? copy.resync : copy.sync}
                  </button>
                {/if}
              </div></td>{/if}
            </tr>
          {/each}</tbody>
        </table>
      </div>
    {:else}<p class="muted">{copy.noInvestors}</p>{/if}

    <div class="toolbar"><h4>{copy.installments}</h4>{#if canEdit && !closeout}<button type="button" disabled={busy} onclick={() => editMilestone()}>{copy.addInstallment}</button>{/if}</div>
    {#if milestone && canEdit && !closeout}
      <form class="fields" onsubmit={(event) => save(event, "milestone")}>
        <label>{copy.installmentName}<input required maxlength="256" bind:value={milestone.data.installment_title} /></label>
        <label>{copy.repaymentGroup}<select bind:value={milestone.data.target_group}>
          {#each REORG_MILESTONE_GROUPS as value (value)}<option {value}>{copy.repaymentGroups[value]}</option>{/each}
        </select></label>
        <label>{copy.dueDate}<input required type="date" bind:value={milestone.data.due_date} /></label>
        <label>{money.label(copy.plannedAmount)}<input required type="number" min="0" step="0.01" bind:value={milestone.data.planned_amount} /></label>
        <label>{money.label(copy.actualAmount)}<input required type="number" min="0" step="0.01" bind:value={milestone.data.actual_paid_amount} /></label>
        <label>{copy.executionStatus}<select bind:value={milestone.data.status}>
          {#each Object.entries(copy.milestoneStatuses) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label class="wide">{copy.supervisionNote}<textarea maxlength="2000" rows="2" bind:value={milestone.data.supervision_note}></textarea></label>
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>{copy.saveInstallment}</button><button type="button" onclick={() => { milestone = undefined; }}>{copy.cancel}</button></div>
      </form>
    {/if}
    {#if ledger.milestones.length}
      <div class="table-scroll">
        <table aria-label={copy.installments}>
          <thead><tr><th>{copy.installment}</th><th>{copy.group}</th><th>{copy.dueDate}</th><th>{copy.planned}</th><th>{copy.actual}</th><th>{copy.status}</th><th>{copy.supervisionNote}</th>{#if canEdit && !closeout}<th>{copy.actions}</th>{/if}</tr></thead>
          <tbody>{#each ledger.milestones as row (String(row.id))}
            <tr><td>{row.installment_title}</td><td>{copy.repaymentGroups[row.target_group] ?? row.target_group}</td><td>{row.due_date}</td><td>{row.planned_amount.toFixed(2)}</td>
              <td>{row.actual_paid_amount.toFixed(2)}</td><td>{copy.milestoneStatuses[effectiveReorgMilestoneStatus(row, referenceDate)]}</td>
              <td>{row.supervision_note ?? "—"}</td>{#if canEdit && !closeout}<td><button type="button" disabled={busy} onclick={() => editMilestone(row)}>{copy.edit}</button></td>{/if}</tr>
          {/each}</tbody>
        </table>
      </div>
    {:else}<p class="muted">{copy.noInstallments}</p>{/if}

    <div class="toolbar">
      <h4>{copy.summary}</h4>
      {#if canEdit && !closeout && ledger.report && report === undefined}
        {@const currentReport = ledger.report}
        <button type="button" disabled={busy} onclick={() => {
          report = { summary: currentReport.reorg_supervision_report ?? "", updatedAt: currentReport.updated_at };
        }}>{copy.editSummary}</button>
      {/if}
    </div>
    {#if report !== undefined && canEdit && !closeout}
      <form class="fields" onsubmit={(event) => save(event, "report")}>
        <label class="wide">{copy.report}<textarea rows="4" maxlength="4000" bind:value={report.summary}></textarea></label>
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>{copy.saveSummary}</button><button type="button" onclick={() => { report = undefined; }}>{copy.cancel}</button></div>
      </form>
    {:else}<p class="report">{ledger.report?.reorg_supervision_report || copy.noSummary}</p>{/if}
  {/if}
</section>

<style>
  .ledger { display: grid; gap: 12px; min-width: 0; padding: 16px; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  h3, h4, p { margin: 0; }
  .toolbar, .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .facts > div { flex: 1 1 220px; display: grid; gap: 4px; background: var(--soft); padding: 8px 10px; border-radius: var(--radius-control); }
  .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); gap: 8px; }
  .wide { grid-column: 1 / -1; }
  label { display: grid; gap: 4px; }
  input, button, select, textarea { min-width: 0; border: 1px solid var(--border-dark); border-radius: var(--radius-control); padding: 6px 9px; background: var(--surface-2); color: inherit; font: inherit; }
  button { cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
  th, td { padding: 7px 8px; text-align: left; border-bottom: 1px solid var(--border); }
  .deposit-actions { min-width: 11rem; }
  .risk { display: grid; gap: 8px; justify-items: start; color: var(--warning); }
  .muted { color: var(--text-3); }
  .error { color: var(--error); }
  .report { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
