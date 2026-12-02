<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { calculateClaimsDistribution, DISTRIBUTION_DISPOSITION_LABELS } from "@surreal-ck/shared/claims-distribution";
  import { listCourtRulings, loadBankruptcyCase, type CourtRuling } from "../lib/bankruptcy-case";
  import { buildDistributionClaimsFromReconRows, writeDistributionSheet } from "../lib/claims-multidim-sync";
  import {
    buildBankPayoutCsv, buildEscrowRegisterCsv, distributionAmountFor, employeeDistributionClaims,
    listDistributionBatches, listDistributionBatchItems, loadDistributionSources, nextPayoutStatus,
    PAYOUT_STATUS_LABELS, saveDistributionBatch, saveDistributionReceipt,
    type DistributionBatch, type DistributionBatchItem,
  } from "../lib/distribution-execution";
  import { estateCollateralInputs, estateExpenseTotal } from "../lib/estate-ledger";
  import { loadWorkspaceQuota } from "../lib/quota/client";
  import { getSurreal, type SurrealConn } from "../lib/surreal";
  import { downloadCsvFile } from "../lib/workbook-csv-export";

  let { canEdit, slug, mode = "both", rulingRevision = 0, onupdated }: {
    canEdit: boolean;
    slug?: string;
    mode?: "plan" | "execute" | "both";
    rulingRevision?: number;
    onupdated?: () => void;
  } = $props();

  let sources = $state<Awaited<ReturnType<typeof loadDistributionSources>>>();
  let useLedger = $state(true);
  let includeEmployees = $state(true);
  let includeUnpublished = $state(false);
  let availableEstate = $state<number | undefined>(0);
  let costs = $state<number | undefined>(0);
  let secured = $state<number | undefined>(0);
  let liquidation = $state(false);
  let approvals = $state<CourtRuling[]>([]);
  let batches = $state<DistributionBatch[]>([]);
  let batchItems = $state<DistributionBatchItem[]>([]);
  let batchName = $state("");
  let approvalId = $state("");
  let selectedBatch = $state("");
  let receiptRow = $state<DistributionBatchItem | null>(null);
  let receiptNo = $state("");
  let busy = $state(false);
  let ready = $state(false);
  let error = $state("");
  let notice = $state("");
  let active = false;

  const availableApprovals = $derived(approvals.filter((ruling) =>
    !batches.some((batch) => String(batch.ruling_id) === String(ruling.id))));
  const preview = $derived.by(() => {
    if (!sources) return null;
    try {
      const claims = buildDistributionClaimsFromReconRows(sources.reconRows, { includeUnpublished });
      if (includeEmployees) {
        const roster = new Map(sources.reconRows.flatMap((row) =>
          row.roster_id ? [[row.identity_code.trim().toUpperCase(), row.roster_id]] : []));
        claims.push(...employeeDistributionClaims(sources.employees, roster));
      }
      return calculateClaimsDistribution({
        claims,
        payoutRosterIds: sources.payoutRosterIds,
        ...(useLedger ? {
          assets: estateCollateralInputs(sources.assets),
          bankruptcyCosts: estateExpenseTotal(sources.expenses),
        } : {
          availableEstate, bankruptcyCosts: costs ?? 0, securedCollateralValue: secured,
        }),
      });
    } catch {
      return null;
    }
  });
  const pendingBankRows = $derived(batchItems.some((row) =>
    row.disposition === "payable" && row.payout_status === "pending" && row.allocated_amount > 0));
  const escrowRows = $derived(batchItems.some((row) =>
    (row.disposition === "escrow_unclaimed" || row.disposition === "escrow_litigation") && row.allocated_amount > 0));

  async function run(operation: (conn: SurrealConn) => Promise<void>, failure: string) {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      await operation(getSurreal());
    } catch (cause) {
      error = cause instanceof Error &&
        /^(请|批次登记失败|执行记录已更新|该批次|批次含|有待划付|当前套餐)/u.test(cause.message) ? cause.message : failure;
    } finally {
      busy = false;
    }
  }

  async function selectBatch(conn: SurrealConn, name: string) {
    batchItems = name ? await listDistributionBatchItems(conn, name) : [];
    selectedBatch = name;
    receiptRow = null;
  }

  async function reload(conn: SurrealConn) {
    const [nextBatches, plan] = await Promise.all([
      listDistributionBatches(conn),
      mode === "execute" ? null : Promise.all([loadDistributionSources(conn), listCourtRulings(conn), loadBankruptcyCase(conn)]),
    ]);
    if (plan) {
      const [nextSources, rulings, caseRecord] = plan;
      sources = nextSources;
      approvals = rulings.filter((ruling) => ruling.ruling_type === "distribution_approval");
      liquidation = !caseRecord || caseRecord.procedure_type === "liquidation";
    }
    batches = nextBatches;
    if (mode !== "plan") {
      await selectBatch(conn, nextBatches.some((batch) => batch.batch_name === selectedBatch)
        ? selectedBatch : nextBatches[0]?.batch_name ?? "");
    }
    ready = true;
  }

  onMount(() => {
    active = true;
    return () => { active = false; };
  });

  $effect(() => {
    void rulingRevision;
    untrack(() => { void run(reload, "暂时无法读取分配资料，请刷新重试"); });
  });

  function writeSheet() {
    const result = preview;
    if (!canEdit || !result?.rows.length || includeUnpublished) return;
    void run(async (conn) => {
      const saved = await writeDistributionSheet(conn, result, {
        getWorkspaceQuotaView: slug ? () => loadWorkspaceQuota(slug!).catch(() => null) : undefined,
      });
      notice = `已更新 ${saved.sheetLabel}，共 ${saved.writtenRows} 行。`;
    }, "写入《破产财产分配测算》失败，请核对多维表权限与容量");
  }

  function createBatch(event: SubmitEvent) {
    event.preventDefault();
    const result = preview;
    if (!canEdit || !liquidation || includeUnpublished || !result || !approvalId) return;
    void run(async (conn) => {
      const name = await saveDistributionBatch(conn, batchName, approvalId, result);
      selectedBatch = name;
      batchName = "";
      approvalId = "";
      await reload(conn);
      onupdated?.();
      notice = `已登记执行批次「${name}」。`;
    }, "登记批次失败，请核对裁定、批次名称及最新债权状态");
  }

  function recordReceipt(event: SubmitEvent) {
    event.preventDefault();
    const row = receiptRow;
    if (!canEdit || !row) return;
    void run(async (conn) => {
      await saveDistributionReceipt(conn, row, receiptNo);
      await selectBatch(conn, selectedBatch);
      onupdated?.();
      notice = "已登记执行回单。";
    }, "回单登记失败，请核对最新执行状态及未决异议");
  }

  function downloadBankList() {
    if (!canEdit || !selectedBatch) return;
    void run(async (conn) => {
      const file = await buildBankPayoutCsv(conn, selectedBatch);
      if (active) downloadCsvFile(file);
    }, "暂时无法导出网银代发清单");
  }

  function downloadEscrowList() {
    if (!canEdit || !selectedBatch) return;
    void run(async (conn) => {
      const rows = await listDistributionBatchItems(conn, selectedBatch);
      if (active) downloadCsvFile(buildEscrowRegisterCsv(rows));
    }, "暂时无法导出法定提存备查清单");
  }
</script>

<section class="distribution" aria-label="破产财产分配">
  <header class="toolbar">
    <h3>{mode === "execute" ? "分配执行批次" : "破产财产分配测算"}</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload, "暂时无法读取分配资料，请刷新重试")}>刷新数据</button>
    {#if busy}<span role="status">处理中…</span>{/if}
  </header>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if notice}<p class="success" role="status">{notice}</p>{/if}

  {#if mode !== "execute" && sources}
    <div class="section">
      <div class="toolbar">
        <label class="inline"><input type="checkbox" bind:checked={useLedger} />使用财产与费用台账</label>
        <label class="inline"><input type="checkbox" bind:checked={includeEmployees} />并入第 48 条已公示职工债权</label>
        <label class="inline"><input type="checkbox" bind:checked={includeUnpublished} />按尚未公布结论的申报金额试算</label>
      </div>
      {#if useLedger}
        <p class="muted">以已变现的净额为基数，扣除登记的破产费用、共益债务与报酬（含已支付）。</p>
      {:else}
        <div class="fields">
          <label>一般破产财产（元）<input type="number" min="0" step="0.01" bind:value={availableEstate} /></label>
          <label>破产费用与共益债务（元）<input type="number" min="0" step="0.01" bind:value={costs} /></label>
          <label>特定担保财产合计（元）<input type="number" min="0" step="0.01" bind:value={secured} /></label>
        </div>
      {/if}
      {#if includeEmployees && sources.employees.some((row) => row.publicity_status !== "draft")}
        <p class="muted">职工公示清单按登记金额并入第一顺位，请核对其中是否有重复申报的劳动债权。</p>
      {/if}
      {#if preview}
        <dl class="totals">
          <div><dt>担保专款受偿</dt><dd>¥{preview.totals.securedPoolUsed.toFixed(2)}</dd></div>
          <div><dt>回流一般财产的担保溢价</dt><dd>¥{preview.totals.securedCollateralSurplus.toFixed(2)}</dd></div>
          <div><dt>一般财产扣费后可分配</dt><dd>¥{preview.totals.generalPoolForCreditors.toFixed(2)}</dd></div>
          <div><dt>拟划付</dt><dd>¥{distributionAmountFor(preview.rows, "payable").toFixed(2)}</dd></div>
          <div><dt>拟提存</dt><dd>¥{distributionAmountFor(preview.rows, "escrow_litigation", "escrow_unclaimed").toFixed(2)}</dd></div>
          <div><dt>不予确认（已排除）</dt><dd>¥{preview.totals.unconfirmed.toFixed(2)}</dd></div>
        </dl>
        {#if preview.totals.unpaidBankruptcyCosts > 0}<p class="error">一般财产不足以支付费用，未付 ¥{preview.totals.unpaidBankruptcyCosts.toFixed(2)}。</p>{/if}
        {#if preview.totals.unmatchedSecuredCollateral > 0}
          <p class="error" role="status">¥{preview.totals.unmatchedSecuredCollateral.toFixed(2)} 担保物变现额待匹配，请核对标签及名册关联。</p>
        {/if}
        {#if preview.rows.length}
          <div class="table-scroll">
            <table aria-label="分配顺位汇总">
              <thead><tr><th>清偿顺位</th><th>笔数</th><th>该顺位计入金额</th><th>分配金额</th><th>该顺位未偿余额</th></tr></thead>
              <tbody>{#each preview.tierSummaries as tier (tier.priority_tier)}
                <tr><td>{tier.priority_tier}</td><td>{tier.count}</td><td class="num">{tier.confirmed_amount.toFixed(2)}</td><td class="num">{tier.allocated_amount.toFixed(2)}</td><td class="num">{tier.unpaid_amount.toFixed(2)}</td></tr>
              {/each}</tbody>
            </table>
          </div>
          <div class="table-scroll">
            <table aria-label="债权分配测算明细">
              <thead><tr><th>债权人</th><th>顺位</th><th>分配金额</th><th>清偿率</th><th>处置与说明</th></tr></thead>
              <tbody>{#each preview.rows as row}
                <tr><td>{row.creditor_name} <small>{row.identity_hint}</small></td><td>{row.priority_tier}</td>
                  <td class="num">{row.allocated_amount.toFixed(2)}</td>
                  <td class="num">{(row.original_secured_payout_rate_pct ?? row.payout_rate_pct).toFixed(2)}%</td><td>{row.note}</td></tr>
              {/each}</tbody>
            </table>
          </div>
        {:else}<p class="muted">暂无可纳入的债权，请先核对审查结论及职工公示清单。</p>{/if}
        {#if canEdit}
          <div class="toolbar">
            <button type="button" disabled={busy || !preview.rows.length || includeUnpublished} onclick={writeSheet}>写入《破产财产分配测算》多维表</button>
          </div>
          {#if liquidation && availableApprovals.length}
            <form class="fields" onsubmit={createBatch}>
              <label>执行批次名称<input maxlength="160" required bind:value={batchName} /></label>
              <label>认可分配方案裁定<select required bind:value={approvalId}>
                <option value="">选择裁定</option>
                {#each availableApprovals as ruling (String(ruling.id))}
                  <option value={String(ruling.id)}>{ruling.ruling_number} · {ruling.ruled_at}</option>
                {/each}
              </select></label>
              <div class="toolbar"><button class="primary-btn" type="submit"
                disabled={busy || includeUnpublished || !preview.rows.length || preview.totals.unmatchedSecuredCollateral > 0}>
                按本次测算登记执行批次
              </button></div>
            </form>
          {:else if liquidation}
            <p class="muted">登记执行批次需选择尚未使用的法院认可分配方案裁定。每份裁定对应一个执行批次。</p>
          {/if}
        {/if}
      {:else}
        <p class="error" role="alert">请核对各项金额是否在可计算范围内。</p>
      {/if}
    </div>
  {/if}

  {#if mode !== "plan" && ready}
    <div class="section">
      {#if batches.length}
        <div class="toolbar">
          <label>执行批次<select value={selectedBatch} disabled={busy}
            onchange={(event) => { const name = event.currentTarget.value; void run((conn) => selectBatch(conn, name), "批次读取失败"); }}>
            {#each batches as batch (batch.batch_name)}<option value={batch.batch_name}>{batch.batch_name} · {batch.line_count} 行</option>{/each}
          </select></label>
          {#if canEdit}
            <button type="button" disabled={busy || !pendingBankRows} onclick={downloadBankList}>导出网银批量代发清单 CSV</button>
            <button type="button" disabled={busy || !escrowRows} onclick={downloadEscrowList}>导出法定提存专户备查清单 CSV</button>
          {/if}
        </div>
        {#if escrowRows}
          <p class="muted">第 118 条自最后分配公告起满两个月仍未受领，第 119 条自程序终结起满两年仍不能受领的，按对应条文办理再分配。</p>
        {/if}
        {#if receiptRow}
          <form class="toolbar" onsubmit={recordReceipt}>
            <label>回单编号（{receiptRow.creditor_name} · 第 {receiptRow.line_no} 行）
              <input required maxlength="256" autocomplete="off" bind:value={receiptNo} />
            </label>
            <button class="primary-btn" type="submit" disabled={busy}>保存回单</button>
            <button type="button" onclick={() => { receiptRow = null; }}>取消</button>
          </form>
        {/if}
        <div class="table-scroll">
          <table aria-label="分配执行与提存状态">
            <thead><tr><th>行号</th><th>债权人</th><th>清偿顺位</th><th>分配金额</th><th>处置方式</th><th>执行状态</th><th>回单</th>{#if canEdit}<th>操作</th>{/if}</tr></thead>
            <tbody>{#each batchItems as row (String(row.id))}
              {@const next = nextPayoutStatus(row)}
              <tr>
                <td>{row.line_no}</td><td>{row.creditor_name} <small>{row.identity_hint}</small></td><td>{row.priority_tier}</td>
                <td class="num">{row.allocated_amount.toFixed(2)}</td><td>{DISTRIBUTION_DISPOSITION_LABELS[row.disposition]}</td>
                <td>{row.allocated_amount === 0 ? "无需划付" : PAYOUT_STATUS_LABELS[row.payout_status]}</td>
                <td>{row.receipt_no || "—"}{#if row.payout_status === "released"}<small>提存凭据 {row.escrow_receipt_no}</small>{/if}</td>
                {#if canEdit}<td>{#if next}<button type="button" disabled={busy}
                  onclick={() => { receiptRow = row; receiptNo = ""; }}>登记{PAYOUT_STATUS_LABELS[next]}</button>{/if}</td>{/if}
              </tr>
            {/each}</tbody>
          </table>
        </div>
      {:else}<p class="muted">尚无分配执行批次。</p>{/if}
    </div>
  {/if}
</section>

<style>
  .distribution, .section { display: grid; gap: 12px; min-width: 0; }
  .distribution { padding: 16px; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .section { border-top: 1px solid var(--border); padding-top: 12px; }
  .toolbar, .inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .fields, .totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 154px), 1fr)); gap: 9px; }
  .totals div { background: var(--soft); border-radius: var(--radius-control); padding: 8px 10px; }
  .totals dt { color: var(--text-2); font-size: var(--fs-sm); }
  .totals dd { margin: 2px 0 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  h3, p, dl { margin: 0; }
  h3 { font-size: var(--fs-md); }
  label { display: grid; gap: 4px; }
  button, input, select { min-width: 0; padding: 6px 9px; border: 1px solid var(--border-dark); background: var(--surface-2); border-radius: var(--radius-control); font: inherit; color: inherit; }
  button { cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
  th, td { padding: 7px 8px; border-bottom: 1px solid var(--border); text-align: left; }
  small { color: var(--text-3); display: block; }
  .num { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .muted { color: var(--text-3); font-size: var(--fs-sm); }
  .error { color: var(--error); }
  .success { color: var(--success); }
</style>
