<script lang="ts">
  import { onMount } from "svelte";
  import { bankruptcyCalendarDate } from "@surreal-ck/shared/bankruptcy-deadlines";
  import type { DateTime } from "surrealdb";
  import { reorgConversionHistory } from "./BankruptcyCasePanel.svelte";
  import type { ProcedureConversion } from "../lib/bankruptcy-case";
  import {
    effectiveReorgMilestoneStatus, loadReorgExecution, REORG_DEPOSIT_DISPOSITIONS, REORG_INVESTOR_ROLES, REORG_INVESTOR_STATUSES,
    REORG_MILESTONE_GROUPS, REORG_MILESTONE_STATUSES, saveReorgInvestor, saveReorgMilestone,
    saveReorgSupervisionReport, summarizeReorgExecution, syncForfeitedDepositToEstateAsset,
    type ReorgInvestor, type ReorgInvestorInput, type ReorgMilestone, type ReorgMilestoneInput,
  } from "../lib/reorg-execution";
  import { getSurreal, type SurrealConn } from "../lib/surreal";

  let { canEdit, closeout = false, conversions = [], onconvert, onupdated }: {
    canEdit: boolean;
    closeout?: boolean;
    conversions?: readonly ProcedureConversion[];
    onconvert?: () => void;
    onupdated?: () => void;
  } = $props();
  let ledger = $state<Awaited<ReturnType<typeof loadReorgExecution>>>();
  let investor = $state<{ prior?: ReorgInvestor; data: ReorgInvestorInput }>();
  let milestone = $state<{ prior?: ReorgMilestone; data: ReorgMilestoneInput }>();
  let report = $state<{ summary: string; updatedAt: DateTime }>();
  let referenceDate = $state("");
  let busy = $state(false);
  let error = $state("");
  let notice = $state("");

  const totals = $derived(ledger && summarizeReorgExecution(ledger.investors, ledger.milestones, referenceDate));

  async function reload(conn: SurrealConn) {
    ledger = await loadReorgExecution(conn);
    referenceDate = bankruptcyCalendarDate(new Date()) ?? "";
  }

  async function run(operation: (conn: SurrealConn) => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      await operation(getSurreal());
    } catch (cause) {
      error = cause instanceof Error && /^(请|台账记录)/u.test(cause.message) ? cause.message : "重整台账操作失败，请刷新后重试";
    } finally {
      busy = false;
    }
  }

  onMount(() => { void run(reload); });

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
      notice = "罚没保证金已同步至破产财产台账。";
    });
  }

  function editMilestone(prior?: ReorgMilestone) {
    milestone = { prior, data: prior ? { ...prior } : {
      installment_title: "", target_group: "全部组别", due_date: "", planned_amount: 0, actual_paid_amount: 0, status: "pending",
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
    <h3 id="reorg-ledger-heading">{closeout ? "重整历史与保证金处置" : "重整投资人与重整计划执行监督台账"}</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload)}>刷新台账</button>
  </header>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {@render reorgConversionHistory(conversions)}
  {#if ledger && totals}
    <div class="facts">
      <div><strong>投资款到位进度</strong><span>¥{totals.investment.actual.toFixed(2)} / ¥{totals.investment.planned.toFixed(2)} · {totals.investment.pct?.toFixed(2) ?? "—"}{totals.investment.pct !== null ? "%" : ""}</span></div>
      <div><strong>计划总体履约进度</strong><span>¥{totals.repayment.actual.toFixed(2)} / ¥{totals.repayment.planned.toFixed(2)} · {totals.repayment.pct?.toFixed(2) ?? "—"}{totals.repayment.pct !== null ? "%" : ""}</span></div>
    </div>
    {#if !closeout && (totals.defaultedInvestors || totals.atRiskMilestones)}
      <div class="risk" role="status">
        <p>{totals.defaultedInvestors} 位投资人违约，{totals.atRiskMilestones} 项计划分期逾期或违约。债务人不能执行或不执行计划时，依第 93 条提请法院裁定。</p>
        {#if onconvert}<button type="button" disabled={busy} onclick={onconvert}>登记终止重整并宣告破产裁定</button>{/if}
      </div>
    {/if}

    <div class="toolbar"><h4>重整投资人</h4>{#if canEdit && !closeout}<button type="button" disabled={busy} onclick={() => editInvestor()}>新增投资人</button>{/if}</div>
    {#if investor && canEdit}
      <form class="fields" onsubmit={(event) => save(event, "investor")}>
        <label>投资人名称<input required maxlength="256" readonly={closeout} bind:value={investor.data.investor_name} /></label>
        <label>投资人类型<select disabled={closeout} bind:value={investor.data.investor_role}>
          {#each Object.entries(REORG_INVESTOR_ROLES) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>承诺金额（元）<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.committed_amount} /></label>
        <label>保证金（元）<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.deposit_amount} /></label>
        <label>已到位投资款（元）<input required type="number" min="0" step="0.01" readonly={closeout} bind:value={investor.data.paid_amount} /></label>
        <label>履约状态<select bind:value={investor.data.status}>
          {#each Object.entries(REORG_INVESTOR_STATUSES) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>保证金处置方式<select bind:value={investor.data.deposit_disposition}>
          {#each Object.entries(REORG_DEPOSIT_DISPOSITIONS) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label>处置金额（元）<input type="number" min="0" max={investor.data.deposit_amount} step="0.01"
          required disabled={investor.data.deposit_disposition === "held"} bind:value={investor.data.deposit_disposition_amount} /></label>
        <label class="wide">处置依据<textarea maxlength="1000" rows="2" bind:value={investor.data.deposit_disposition_note}></textarea></label>
        {#if !closeout}<label class="wide">联系备注<textarea maxlength="2000" rows="2" bind:value={investor.data.contact_note}></textarea></label>{/if}
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>保存投资人</button><button type="button" onclick={() => { investor = undefined; }}>取消</button></div>
      </form>
    {/if}
    {#if ledger.investors.length}
      <div class="table-scroll">
        <table aria-label="重整投资人">
          <thead><tr><th>名称</th><th>类型</th><th>承诺金额</th><th>保证金</th><th>已到位投资款</th><th>状态</th><th>联系备注</th>
            <th>保证金处置方式</th><th>处置金额</th><th>处置依据</th><th>关联财产台账</th>{#if canEdit}<th>操作</th>{/if}</tr></thead>
          <tbody>{#each ledger.investors as row (String(row.id))}
            <tr><td>{row.investor_name}</td><td>{REORG_INVESTOR_ROLES[row.investor_role]}</td><td>{row.committed_amount.toFixed(2)}</td>
              <td>{row.deposit_amount.toFixed(2)}</td><td>{row.paid_amount.toFixed(2)}</td><td>{REORG_INVESTOR_STATUSES[row.status]}</td>
              <td>{row.contact_note ?? "—"}</td><td>{REORG_DEPOSIT_DISPOSITIONS[row.deposit_disposition ?? "held"]}</td>
              <td>{(row.deposit_disposition_amount ?? 0).toFixed(2)}</td><td>{row.deposit_disposition_note ?? "—"}</td>
              <td>{row.deposit_asset_exists ? "已关联" : row.linked_estate_asset_id ? "关联财产已不存在" : "未关联"}</td>
              {#if canEdit}<td><div class="toolbar deposit-actions">
                <button type="button" disabled={busy} onclick={() => editInvestor(row)}>{closeout ? "编辑保证金处置" : "编辑"}</button>
                {#if row.deposit_disposition === "forfeited_to_estate" && (row.deposit_disposition_amount ?? 0) > 0}
                  <button type="button" disabled={busy || Boolean(investor)} onclick={() => syncDeposit(row)}>
                    {row.deposit_asset_exists ? "已同步至财产台账 · 更新同步" : "同步罚没保证金至破产财产台账"}
                  </button>
                {/if}
              </div></td>{/if}
            </tr>
          {/each}</tbody>
        </table>
      </div>
    {:else}<p class="muted">尚未登记投资人。</p>{/if}

    <div class="toolbar"><h4>计划清偿分期</h4>{#if canEdit && !closeout}<button type="button" disabled={busy} onclick={() => editMilestone()}>新增分期</button>{/if}</div>
    {#if milestone && canEdit && !closeout}
      <form class="fields" onsubmit={(event) => save(event, "milestone")}>
        <label>分期名称<input required maxlength="256" bind:value={milestone.data.installment_title} /></label>
        <label>清偿组别<select bind:value={milestone.data.target_group}>
          {#each REORG_MILESTONE_GROUPS as value (value)}<option {value}>{value}</option>{/each}
        </select></label>
        <label>到期日<input required type="date" bind:value={milestone.data.due_date} /></label>
        <label>计划清偿金额（元）<input required type="number" min="0" step="0.01" bind:value={milestone.data.planned_amount} /></label>
        <label>实际清偿金额（元）<input required type="number" min="0" step="0.01" bind:value={milestone.data.actual_paid_amount} /></label>
        <label>执行状态<select bind:value={milestone.data.status}>
          {#each Object.entries(REORG_MILESTONE_STATUSES) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select></label>
        <label class="wide">监督备注<textarea maxlength="2000" rows="2" bind:value={milestone.data.supervision_note}></textarea></label>
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>保存分期</button><button type="button" onclick={() => { milestone = undefined; }}>取消</button></div>
      </form>
    {/if}
    {#if ledger.milestones.length}
      <div class="table-scroll">
        <table aria-label="计划清偿分期">
          <thead><tr><th>分期</th><th>组别</th><th>到期日</th><th>计划清偿</th><th>实际清偿</th><th>状态</th><th>监督备注</th>{#if canEdit && !closeout}<th>操作</th>{/if}</tr></thead>
          <tbody>{#each ledger.milestones as row (String(row.id))}
            <tr><td>{row.installment_title}</td><td>{row.target_group}</td><td>{row.due_date}</td><td>{row.planned_amount.toFixed(2)}</td>
              <td>{row.actual_paid_amount.toFixed(2)}</td><td>{REORG_MILESTONE_STATUSES[effectiveReorgMilestoneStatus(row, referenceDate)]}</td>
              <td>{row.supervision_note ?? "—"}</td>{#if canEdit && !closeout}<td><button type="button" disabled={busy} onclick={() => editMilestone(row)}>编辑</button></td>{/if}</tr>
          {/each}</tbody>
        </table>
      </div>
    {:else}<p class="muted">尚未登记清偿分期。</p>{/if}

    <div class="toolbar">
      <h4>监督期报告摘要（第 91 条）</h4>
      {#if canEdit && !closeout && ledger.report && report === undefined}
        {@const currentReport = ledger.report}
        <button type="button" disabled={busy} onclick={() => {
          report = { summary: currentReport.reorg_supervision_report ?? "", updatedAt: currentReport.updated_at };
        }}>编辑摘要</button>
      {/if}
    </div>
    {#if report !== undefined && canEdit && !closeout}
      <form class="fields" onsubmit={(event) => save(event, "report")}>
        <label class="wide">报告内容<textarea rows="4" maxlength="4000" bind:value={report.summary}></textarea></label>
        <div class="toolbar wide"><button class="primary-btn" type="submit" disabled={busy}>保存摘要</button><button type="button" onclick={() => { report = undefined; }}>取消</button></div>
      </form>
    {:else}<p class="report">{ledger.report?.reorg_supervision_report || "尚未登记监督期报告摘要。"}</p>{/if}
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
