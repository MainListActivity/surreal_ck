<script lang="ts">
  import { untrack } from "svelte";
  import { calculateAdministratorRemuneration, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
  import { loadBankruptcyCase } from "../lib/bankruptcy-case";
  import { buildDistributionClaimsFromReconRows } from "../lib/claims-multidim-sync";
  import { loadDistributionReconRows } from "../lib/claims-reconcile";
  import {
    ESTATE_ASSET_CATEGORIES, ESTATE_ASSET_STATUSES, ESTATE_EXPENSE_KINDS,
    estateCollateralInputs, estateDistributionCosts, estateExpenseTotal, listEstateAssets, listEstateExpenses,
    removeEstateEntry, saveEstateAsset, saveEstateExpense,
    type EstateAsset, type EstateAssetInput, type EstateCreditor, type EstateExpense, type EstateExpenseInput,
  } from "../lib/estate-ledger";
  import { getSurreal, type SurrealConn } from "../lib/surreal";

  let { canEdit, revision = 0, onupdated }: { canEdit: boolean; revision?: number; onupdated?: () => void } = $props();
  let assets = $state<EstateAsset[]>([]);
  let expenses = $state<EstateExpense[]>([]);
  let creditors = $state<EstateCreditor[]>([]);
  let assetDraft = $state<{ prior?: EstateAsset; data: EstateAssetInput } | null>(null);
  let expenseDraft = $state<{ prior?: EstateExpense; data: EstateExpenseInput } | null>(null);
  let ready = $state(false);
  let busy = $state(false);
  let error = $state("");
  let distributableValue = $state<number | undefined>(0);
  let securedValue = $state<number | undefined>(0);
  let rates = $state<"statutory" | "scenario">("statutory");
  let approvedRemuneration = $state<number>();
  const remuneration = $derived.by(() => {
    try {
      return calculateAdministratorRemuneration(distributableValue ?? 0, { securedRealizationValue: securedValue, rates });
    } catch {
      return null;
    }
  });
  const statutoryRemuneration = $derived(remuneration && (rates === "statutory" ? remuneration
    : calculateAdministratorRemuneration(distributableValue ?? 0, { securedRealizationValue: securedValue })));
  const remunerationCosts = $derived(estateDistributionCosts(expenses, approvedRemuneration));
  const creditorNames = $derived(new Map(creditors.map((creditor) => [String(creditor.id), creditor.name])));

  async function reload(conn: SurrealConn) {
    const [nextAssets, nextExpenses, nextCreditors, caseRecord] = await Promise.all([
      listEstateAssets(conn),
      listEstateExpenses(conn),
      conn.query<EstateCreditor>("SELECT id, name FROM creditor_roster ORDER BY name, id; /* redact */"),
      loadBankruptcyCase(conn),
    ]);
    assets = nextAssets;
    expenses = nextExpenses;
    creditors = nextCreditors;
    approvedRemuneration = caseRecord?.court_approved_remuneration;
    ready = true;
  }

  async function run(operation: (conn: SurrealConn) => Promise<void>, failure: string) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await operation(getSurreal());
    } catch (cause) {
      error = cause instanceof Error && /^(请|台账记录|费用记录|记录已更新)/u.test(cause.message) ? cause.message : failure;
    } finally {
      busy = false;
    }
  }

  let loadedRevision: number | undefined;
  $effect(() => {
    if (busy || loadedRevision === revision) return;
    loadedRevision = revision;
    untrack(() => { void run(reload, "暂时无法读取财产与费用台账"); });
  });

  function editAsset(row?: EstateAsset) {
    assetDraft = {
      prior: row,
      data: row ? {
        asset_name: row.asset_name, category: row.category, status: row.status,
        appraisal_value: row.appraisal_value, realized_net_value: row.realized_net_value,
        collateral_tag: row.collateral_tag, secured_creditor_code: row.secured_creditor_code, note: row.note,
      } : { asset_name: "", category: "other", status: "taken_over", appraisal_value: 0, realized_net_value: 0 },
    };
  }

  function editExpense(row?: EstateExpense, amount = 0) {
    expenseDraft = {
      prior: row,
      data: row ? { kind: row.kind, title: row.title, amount: row.amount, paid: row.paid, note: row.note }
        : { kind: "bankruptcy_cost", title: "", amount, paid: false },
    };
  }

  function prefillFee() {
    const amount = approvedRemuneration;
    if (amount === undefined || !canEdit) return;
    const prior = expenses.find((row) => row.kind === "administrator_fee" && !row.paid);
    editExpense(prior, amount);
    if (!expenseDraft) return;
    expenseDraft.data.kind = "administrator_fee";
    expenseDraft.data.title = prior?.title ?? "管理人报酬";
    expenseDraft.data.amount = amount;
  }

  function save(event: SubmitEvent, kind: "asset" | "expense") {
    event.preventDefault();
    if (!canEdit) return;
    const asset = assetDraft;
    const expense = expenseDraft;
    void run(async (conn) => {
      if (kind === "asset" && asset) {
        await saveEstateAsset(conn, asset.data, asset.prior);
        assetDraft = null;
      } else if (kind === "expense" && expense) {
        await saveEstateExpense(conn, expense.data, expense.prior);
        expenseDraft = null;
      }
      await reload(conn);
      onupdated?.();
    }, "保存台账失败，请核对填写内容");
  }

  function remove(row: EstateAsset | EstateExpense) {
    if (!canEdit || !window.confirm("删除此条台账记录？")) return;
    void run(async (conn) => {
      await removeEstateEntry(conn, row);
      await reload(conn);
      onupdated?.();
    }, "删除台账记录失败");
  }

  function fillFromAssets() {
    void run(async (conn) => {
      const recon = await loadDistributionReconRows(conn);
      const { totals } = calculateClaimsDistribution({
        claims: buildDistributionClaimsFromReconRows(recon),
        assets: estateCollateralInputs(assets),
        bankruptcyCosts: 0,
      });
      if (totals.unmatchedSecuredCollateral > 0) throw new Error("请先核对未匹配的担保物标签或名册关联");
      distributableValue = totals.generalPoolForCreditors;
      securedValue = totals.securedPoolUsed;
    }, "暂时无法按变现台账计算报酬基数");
  }
</script>

<section class="ledger">
  <header class="toolbar">
    <h3>债务人财产与担保物台账</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload, "暂时无法读取台账")}>刷新</button>
    {#if canEdit && ready}<button type="button" disabled={busy} onclick={() => editAsset()}>新增财产</button>{/if}
  </header>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if assetDraft && canEdit}
    <form class="fields" onsubmit={(event) => save(event, "asset")}>
      <label>财产名称<input required maxlength="256" bind:value={assetDraft.data.asset_name} /></label>
      <label>类别<select bind:value={assetDraft.data.category}>
        {#each Object.entries(ESTATE_ASSET_CATEGORIES) as [key, label] (key)}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>状态<select bind:value={assetDraft.data.status}>
        {#each Object.entries(ESTATE_ASSET_STATUSES) as [key, label] (key)}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>评估价值（元）<input type="number" min="0" step="0.01" required bind:value={assetDraft.data.appraisal_value} /></label>
      <label>变现净额（元）<input type="number" min="0" step="0.01" required bind:value={assetDraft.data.realized_net_value} /></label>
      <label>担保物标签（选填）<input maxlength="256" bind:value={assetDraft.data.collateral_tag} /></label>
      <label>担保债权人（选填）<select bind:value={assetDraft.data.secured_creditor_code}>
        <option value={undefined}>未绑定名册</option>
        {#each creditors as creditor (String(creditor.id))}<option value={String(creditor.id)}>{creditor.name}</option>{/each}
      </select></label>
      <label>备注（选填）<input maxlength="1000" bind:value={assetDraft.data.note} /></label>
      <div class="toolbar"><button type="submit" disabled={busy}>保存财产</button><button type="button" onclick={() => { assetDraft = null; }}>取消</button></div>
    </form>
  {/if}
  {#if assets.length}
    <div class="table-scroll">
      <table aria-label="债务人财产与担保物">
        <thead><tr><th>财产</th><th>类别</th><th>状态</th><th>评估价值</th><th>变现净额</th><th>担保关联</th><th>备注</th>{#if canEdit}<th>操作</th>{/if}</tr></thead>
        <tbody>
          {#each assets as row (String(row.id))}
            <tr>
              <td>{row.asset_name}</td><td>{ESTATE_ASSET_CATEGORIES[row.category]}</td><td>{ESTATE_ASSET_STATUSES[row.status]}</td>
              <td class="num">{row.appraisal_value.toFixed(2)}</td><td class="num">{row.realized_net_value.toFixed(2)}</td>
              <td>{[row.collateral_tag, creditorNames.get(row.secured_creditor_code ?? "")].filter(Boolean).join(" · ") || "—"}</td>
              <td>{row.note || "—"}</td>
              {#if canEdit}<td><button type="button" disabled={busy} onclick={() => editAsset(row)}>编辑</button> <button type="button" disabled={busy} onclick={() => remove(row)}>删除</button></td>{/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if ready}<p class="muted">尚未登记财产。</p>{/if}

  <div class="section">
    <header class="toolbar">
      <h3>管理人报酬计算器</h3>
      {#if canEdit}<button type="button" disabled={busy || !ready} onclick={fillFromAssets}>按台账填入基数</button>{/if}
    </header>
    <div class="fields">
      <label>可分配财产价值（含担保溢价，元）<input type="number" min="0" step="0.01" bind:value={distributableValue} /></label>
      <label>担保权人优先受偿价值（元）<input type="number" min="0" step="0.01" bind:value={securedValue} /></label>
      <label>计算口径<select bind:value={rates}><option value="statutory">最高法第 2 条（后两档 1%／0.5%）</option><option value="scenario">自定义测算（后两档 2%／1%）</option></select></label>
    </div>
    {#if remuneration && statutoryRemuneration}
      <dl class="fee-facts">
        <div><dt>最高院七级超额累进报酬法定上限试算</dt><dd>¥{statutoryRemuneration.maximum.toFixed(2)}</dd>
          <small>另列第 13 条担保物报酬上限 ¥{statutoryRemuneration.securedMaximum.toFixed(2)}</small></div>
        <div><dt>当前实际计入／法院核定管理人报酬</dt><dd>¥{remunerationCosts.remuneration.toFixed(2)}</dd>
          <small>{approvedRemuneration === undefined ? "取自费用台账，法院核定金额待登记" : `法院核定，费用台账已登记 ¥${remunerationCosts.recordedRemuneration.toFixed(2)}`}</small></div>
      </dl>
      <div class="table-scroll">
        <table aria-label="管理人报酬七档明细">
          <thead><tr><th>分档区间（万元）</th><th>比例</th><th>本档财产价值（元）</th><th>本档上限（元）</th></tr></thead>
          <tbody>{#each remuneration.bands as band (band.from)}
            <tr><td>{band.to === null ? `超过 ${band.from / 10000}` : `${band.from / 10000} 至 ${band.to / 10000}`}</td><td>{band.ratePct}%</td><td class="num">{band.value.toFixed(2)}</td><td class="num">{band.maximum.toFixed(2)}</td></tr>
          {/each}</tbody>
        </table>
      </div>
      {#if rates === "scenario"}<p>自定义口径试算 <strong>¥{remuneration.maximum.toFixed(2)}</strong></p>{/if}
      {#if canEdit && ready && approvedRemuneration !== undefined}
        <button class="primary-btn" type="button" disabled={busy} onclick={prefillFee}>按法院核定金额预填费用</button>
      {/if}
    {:else}
      <p class="error" role="alert">请核对金额，填写可计算的非负数值。</p>
    {/if}
  </div>

  <div class="section">
    <header class="toolbar">
      <h3>破产费用、共益债务与报酬</h3>
      <span>合计 ¥{estateExpenseTotal(expenses).toFixed(2)}</span>
      {#if canEdit && ready}<button type="button" disabled={busy} onclick={() => editExpense()}>新增费用</button>{/if}
    </header>
    {#if expenseDraft && canEdit}
      <form class="fields" onsubmit={(event) => save(event, "expense")}>
        <label>费用名称<input required maxlength="256" bind:value={expenseDraft.data.title} /></label>
        <label>类型<select bind:value={expenseDraft.data.kind}>
          {#each Object.entries(ESTATE_EXPENSE_KINDS) as [key, label] (key)}<option value={key}>{label}</option>{/each}
        </select></label>
        <label>金额（元）<input type="number" min="0" step="0.01" required bind:value={expenseDraft.data.amount} /></label>
        <label>备注（选填）<input maxlength="1000" bind:value={expenseDraft.data.note} /></label>
        <div class="toolbar">
          <label class="inline"><input type="checkbox" bind:checked={expenseDraft.data.paid} />已支付</label>
          <button type="submit" disabled={busy}>保存费用</button><button type="button" onclick={() => { expenseDraft = null; }}>取消</button>
        </div>
      </form>
    {/if}
    {#if expenses.length}
      <div class="table-scroll">
        <table aria-label="费用与报酬">
          <thead><tr><th>费用</th><th>类型</th><th>金额</th><th>已支付</th><th>备注</th>{#if canEdit}<th>操作</th>{/if}</tr></thead>
          <tbody>{#each expenses as row (String(row.id))}
            <tr><td>{row.title}</td><td>{ESTATE_EXPENSE_KINDS[row.kind]}</td><td class="num">{row.amount.toFixed(2)}</td><td>{row.paid ? "是" : "否"}</td><td>{row.note || "—"}</td>
              {#if canEdit}<td><button type="button" disabled={busy} onclick={() => editExpense(row)}>编辑</button> <button type="button" disabled={busy} onclick={() => remove(row)}>删除</button></td>{/if}
            </tr>
          {/each}</tbody>
        </table>
      </div>
    {:else if ready}<p class="muted">尚未登记费用。</p>{/if}
  </div>
</section>

<style>
  .fee-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 215px), 1fr)); gap: 8px; margin: 0; }
  .fee-facts div { background: var(--soft); padding: 8px 10px; border-radius: var(--radius-control); }
  .fee-facts dd { margin: 2px 0; font-weight: 650; }
  .fee-facts small { color: var(--text-3); }
  .ledger, .section { display: grid; gap: 12px; min-width: 0; }
  .ledger { padding: 16px; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .section { border-top: 1px solid var(--border); padding-top: 14px; }
  .toolbar, .inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .fields { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 178px), 1fr)); }
  .fields .toolbar { grid-column: 1 / -1; }
  label { display: grid; gap: 4px; }
  input, select, button { min-width: 0; padding: 6px 9px; border: 1px solid var(--border-dark); border-radius: var(--radius-control); background: var(--surface-2); color: inherit; font: inherit; }
  button { cursor: pointer; }
  button:disabled { cursor: default; opacity: .55; }
  .primary-btn { width: fit-content; }
  h3, p { margin: 0; }
  h3 { font-size: var(--fs-md); }
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
  th, td { text-align: left; border-bottom: 1px solid var(--border); padding: 7px 8px; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .muted { color: var(--text-3); }
  .error { color: var(--error); }
</style>
