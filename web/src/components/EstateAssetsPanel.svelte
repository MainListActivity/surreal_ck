<script lang="ts">
  import { untrack } from "svelte";
  import { calculateAdministratorRemuneration, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
  import { loadBankruptcyCase } from "../lib/bankruptcy-case";
  import { buildDistributionClaimsFromReconRows } from "../lib/claims-multidim-sync";
  import { loadDistributionReconRows } from "../lib/claims-reconcile";
  import {
    estateCollateralInputs, estateDistributionCosts, estateExpenseTotal, listEstateAssets, listEstateExpenses,
    removeEstateEntry, saveEstateAsset, saveEstateExpense,
    type EstateAsset, type EstateAssetInput, type EstateCreditor, type EstateExpense, type EstateExpenseInput,
  } from "../lib/estate-ledger";
  import { CaseExecutionError } from "../lib/case-execution-error";
  import { caseExecutionCatalog } from "../lib/i18n/case-execution";
  import { caseMoney } from "../lib/i18n/case-money";
  import { getSurreal, type SurrealConn } from "../lib/surreal";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  let { canEdit, revision = 0, onupdated }: { canEdit: boolean; revision?: number; onupdated?: () => void } = $props();
  const { messages, language } = $derived($caseExecutionCatalog);
  const copy = $derived(messages.estate);
  let currencyCode = $state<string>();
  const money = $derived(caseMoney(language, currencyCode));
  let assets = $state<EstateAsset[]>([]);
  let expenses = $state<EstateExpense[]>([]);
  let creditors = $state<EstateCreditor[]>([]);
  let assetDraft = $state<{ prior?: EstateAsset; data: EstateAssetInput } | null>(null);
  let expenseDraft = $state<{ prior?: EstateExpense; data: EstateExpenseInput } | null>(null);
  let ready = $state(false);
  let ledgerReadFailed = $state(false);
  let busy = $state(false);
  let error = $state<{ cause: unknown; failure: Failure }>();
  let distributableValue = $state<number | undefined>(0);
  let securedValue = $state<number | undefined>(0);
  let rates = $state<"statutory" | "scenario">("statutory");
  let approvedRemuneration = $state<number>();
  const remuneration = $derived.by(() => {
    if (money.currency !== "CNY") return null;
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
    try {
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
      currencyCode = caseRecord?.currency_code;
      ready = true;
      ledgerReadFailed = false;
    } catch (cause) {
      ledgerReadFailed = true;
      throw cause;
    }
  }

  const visibleError = $derived(error && (error.cause instanceof CaseExecutionError ? messages.errors[error.cause.code]
    : language === "zh" && error.cause instanceof Error && /^(请|台账记录|费用记录|记录已更新)/u.test(error.cause.message)
      ? error.cause.message : copy[error.failure]));
  type Failure = "loadFailed" | "refreshFailed" | "saveFailed" | "deleteFailed" | "calculationFailed";

  async function run(operation: (conn: SurrealConn) => Promise<void>, failure: Failure) {
    if (busy) return;
    busy = true;
    error = undefined;
    try {
      await operation(getSurreal());
    } catch (cause) {
      error = { cause, failure };
    } finally {
      busy = false;
    }
  }

  let loadedKey = $state<string>();
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  $effect(() => {
    const key = `${workspaceDb}:${revision}`;
    const connected = connectionState === "open";
    if (!workspaceDb || !connected) return;
    untrack(() => {
      if (busy || loadedKey === key) return;
      void run(async (conn) => {
        await reload(conn);
        if (workspaceDb === key.slice(0, key.lastIndexOf(":"))) loadedKey = key;
      }, "loadFailed");
    });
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
    expenseDraft.data.title = prior?.title ?? copy.expenseKinds.administrator_fee;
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
    }, "saveFailed");
  }

  function remove(row: EstateAsset | EstateExpense) {
    if (!canEdit || !window.confirm(copy.confirmDelete)) return;
    void run(async (conn) => {
      await removeEstateEntry(conn, row);
      await reload(conn);
      onupdated?.();
    }, "deleteFailed");
  }

  function fillFromAssets() {
    void run(async (conn) => {
      const recon = await loadDistributionReconRows(conn);
      const { totals } = calculateClaimsDistribution({
        claims: buildDistributionClaimsFromReconRows(recon),
        assets: estateCollateralInputs(assets),
        bankruptcyCosts: 0,
      });
      if (totals.unmatchedSecuredCollateral > 0) throw new CaseExecutionError("unmatchedCollateral");
      distributableValue = totals.generalPoolForCreditors;
      securedValue = totals.securedPoolUsed;
    }, "calculationFailed");
  }
</script>

<section class="ledger">
  <header class="toolbar">
    <h3>{copy.title}</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload, "refreshFailed")}>{copy.refresh}</button>
    {#if canEdit && ready}<button type="button" disabled={busy} onclick={() => editAsset()}>{copy.addAsset}</button>{/if}
  </header>
  {#if visibleError}<p class="error" role="alert">{visibleError}</p>{/if}
  {#if ledgerReadFailed}
    <p class="muted" role="status">{ready ? copy.lastRead : copy.readUnconfirmed}</p>
  {:else if !ready}
    <p class="muted" role="status">{copy.loadingLedger}</p>
  {/if}
  {#if assetDraft && canEdit}
    <form class="fields" onsubmit={(event) => save(event, "asset")}>
      <label>{copy.assetName}<input required maxlength="256" bind:value={assetDraft.data.asset_name} /></label>
      <label>{copy.category}<select bind:value={assetDraft.data.category}>
        {#each Object.entries(copy.categories) as [key, label] (key)}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>{copy.status}<select bind:value={assetDraft.data.status}>
        {#each Object.entries(copy.statuses) as [key, label] (key)}<option value={key}>{label}</option>{/each}
      </select></label>
      <label>{money.label(copy.appraisal)}<input type="number" min="0" step="0.01" required bind:value={assetDraft.data.appraisal_value} /></label>
      <label>{money.label(copy.netRealization)}<input type="number" min="0" step="0.01" required bind:value={assetDraft.data.realized_net_value} /></label>
      <label>{copy.collateralTag}<input maxlength="256" bind:value={assetDraft.data.collateral_tag} /></label>
      <label>{copy.securedCreditor}<select bind:value={assetDraft.data.secured_creditor_code}>
        <option value={undefined}>{copy.noRosterLink}</option>
        {#each creditors as creditor (String(creditor.id))}<option value={String(creditor.id)}>{creditor.name}</option>{/each}
      </select></label>
      <label>{copy.optionalNote}<input maxlength="1000" bind:value={assetDraft.data.note} /></label>
      <div class="toolbar"><button type="submit" disabled={busy}>{copy.saveAsset}</button><button type="button" onclick={() => { assetDraft = null; }}>{copy.cancel}</button></div>
    </form>
  {/if}
  {#if assets.length}
    <div class="table-scroll">
      <table aria-label={copy.assets}>
        <thead><tr><th>{copy.asset}</th><th>{copy.category}</th><th>{copy.status}</th><th>{copy.appraisal}</th><th>{copy.netRealization}</th><th>{copy.collateralLink}</th><th>{copy.note}</th>{#if canEdit}<th>{copy.actions}</th>{/if}</tr></thead>
        <tbody>
          {#each assets as row (String(row.id))}
            <tr>
              <td>{row.asset_name}</td><td>{copy.categories[row.category]}</td><td>{copy.statuses[row.status]}</td>
              <td class="num">{row.appraisal_value.toFixed(2)}</td><td class="num">{row.realized_net_value.toFixed(2)}</td>
              <td>{[row.collateral_tag, creditorNames.get(row.secured_creditor_code ?? "")].filter(Boolean).join(" · ") || "—"}</td>
              <td>{row.note || "—"}</td>
              {#if canEdit}<td><button type="button" disabled={busy} onclick={() => editAsset(row)}>{copy.edit}</button> <button type="button" disabled={busy} onclick={() => remove(row)}>{copy.delete}</button></td>{/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else if ready}<p class="muted">{copy.noAssets}</p>{/if}

  <div class="section">
    <header class="toolbar">
      <h3>{copy.calculator}</h3>
      {#if canEdit && money.currency === "CNY"}<button type="button" disabled={busy || !ready} onclick={fillFromAssets}>{copy.fillFromLedger}</button>{/if}
    </header>
    {#if ready}
    {#if money.currency === "CNY"}
      <div class="fields">
        <label>{copy.distributableLabel(money.unit)}<input type="number" min="0" step="0.01" bind:value={distributableValue} /></label>
        <label>{money.label(copy.securedValue)}<input type="number" min="0" step="0.01" bind:value={securedValue} /></label>
        <label>{copy.calculationBasis}<select bind:value={rates}><option value="statutory">{copy.statutory}</option><option value="scenario">{copy.scenario}</option></select></label>
      </div>
    {:else}
      <p class="muted">{copy.cnyEstimateOnly}</p>
    {/if}
    <dl class="fee-facts">
      {#if statutoryRemuneration}
        <div><dt>{copy.statutoryMaximum}</dt><dd>{money.format(statutoryRemuneration.maximum)}</dd>
          <small>{copy.securedMaximum(money.format(statutoryRemuneration.securedMaximum))}</small></div>
      {/if}
      <div><dt>{copy.effectiveFee}</dt><dd>{money.format(remunerationCosts.remuneration)}</dd>
        <small>{approvedRemuneration === undefined ? copy.awaitingCourtFee : copy.courtFeeRecorded(money.format(remunerationCosts.recordedRemuneration))}</small></div>
    </dl>
    {#if remuneration}
      <div class="table-scroll">
        <table aria-label={copy.remunerationBands}>
          <thead><tr><th>{copy.bandRange(money.unit)}</th><th>{copy.rate}</th><th>{money.label(copy.bandValue)}</th><th>{money.label(copy.bandMaximum)}</th></tr></thead>
          <tbody>{#each remuneration.bands as band (band.from)}
            <tr><td>{copy.band(band.from, band.to)}</td><td>{band.ratePct}%</td><td class="num">{band.value.toFixed(2)}</td><td class="num">{band.maximum.toFixed(2)}</td></tr>
          {/each}</tbody>
        </table>
      </div>
      {#if rates === "scenario"}<p>{copy.scenarioEstimate} <strong>{money.format(remuneration.maximum)}</strong></p>{/if}
    {:else if money.currency === "CNY"}
      <p class="error" role="alert">{copy.invalidAmounts}</p>
    {/if}
    {#if canEdit && ready && approvedRemuneration !== undefined}
      <button class="primary-btn" type="button" disabled={busy} onclick={prefillFee}>{copy.prefillFee}</button>
    {/if}
    {/if}
  </div>

  <div class="section">
    <header class="toolbar">
      <h3>{copy.expensesTitle}</h3>
      {#if ready}<span>{copy.expenseTotal(money.format(estateExpenseTotal(expenses)))}</span>{/if}
      {#if canEdit && ready}<button type="button" disabled={busy} onclick={() => editExpense()}>{copy.addExpense}</button>{/if}
    </header>
    {#if expenseDraft && canEdit}
      <form class="fields" onsubmit={(event) => save(event, "expense")}>
        <label>{copy.expenseName}<input required maxlength="256" bind:value={expenseDraft.data.title} /></label>
        <label>{copy.kind}<select bind:value={expenseDraft.data.kind}>
          {#each Object.entries(copy.expenseKinds) as [key, label] (key)}<option value={key}>{label}</option>{/each}
        </select></label>
        <label>{money.label(copy.amount)}<input type="number" min="0" step="0.01" required bind:value={expenseDraft.data.amount} /></label>
        <label>{copy.optionalNote}<input maxlength="1000" bind:value={expenseDraft.data.note} /></label>
        <div class="toolbar">
          <label class="inline"><input type="checkbox" bind:checked={expenseDraft.data.paid} />{copy.paid}</label>
          <button type="submit" disabled={busy}>{copy.saveExpense}</button><button type="button" onclick={() => { expenseDraft = null; }}>{copy.cancel}</button>
        </div>
      </form>
    {/if}
    {#if expenses.length}
      <div class="table-scroll">
        <table aria-label={copy.expenses}>
          <thead><tr><th>{copy.expense}</th><th>{copy.kind}</th><th>{copy.amount}</th><th>{copy.paid}</th><th>{copy.note}</th>{#if canEdit}<th>{copy.actions}</th>{/if}</tr></thead>
          <tbody>{#each expenses as row (String(row.id))}
            <tr><td>{row.title}</td><td>{copy.expenseKinds[row.kind]}</td><td class="num">{row.amount.toFixed(2)}</td><td>{row.paid ? copy.yes : copy.no}</td><td>{row.note || "—"}</td>
              {#if canEdit}<td><button type="button" disabled={busy} onclick={() => editExpense(row)}>{copy.edit}</button> <button type="button" disabled={busy} onclick={() => remove(row)}>{copy.delete}</button></td>{/if}
            </tr>
          {/each}</tbody>
        </table>
      </div>
    {:else if ready}<p class="muted">{copy.noExpenses}</p>{/if}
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
