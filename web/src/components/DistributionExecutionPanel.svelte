<script lang="ts">
  import { writeIssueText, type WriteIssue } from "../lib/write-issue";
  import { onMount, untrack } from "svelte";
  import { calculateAdministratorRemuneration, calculateClaimsDistribution } from "@surreal-ck/shared/claims-distribution";
  import { listCourtRulings, loadBankruptcyCase, type CourtRuling } from "../lib/bankruptcy-case";
  import { buildDistributionClaimsFromReconRows, MultidimWriteOutcomeError, writeDistributionSheet } from "../lib/claims-multidim-sync";
  import {
    buildBankPayoutCsv, buildEscrowRegisterCsv, distributionAmountFor, employeeDistributionClaims,
    listDistributionBatches, listDistributionBatchItems, loadDistributionSources, nextPayoutStatus,
    loadSupplementalDistribution, saveSupplementalDistribution,
    saveDistributionBatch, saveDistributionReceipt,
    type DistributionBatch, type DistributionBatchItem, type ReceiptStatus, type SupplementalDistributionPreview,
  } from "../lib/distribution-execution";
  import { estateCollateralInputs, estateDistributionCosts } from "../lib/estate-ledger";
  import { loadWorkspaceQuota } from "../lib/quota/client";
  import { CaseExecutionError } from "../lib/case-execution-error";
  import { caseExecutionCatalog } from "../lib/i18n/case-execution";
  import { caseMoney } from "../lib/i18n/case-money";
  import { getSurreal, type SurrealConn } from "../lib/surreal";
  import { downloadCsvFile } from "../lib/workbook-csv-export";
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  let { canEdit, slug, mode = "both", rulingRevision = 0, onupdated }: {
    canEdit: boolean;
    slug?: string;
    mode?: "plan" | "execute" | "both";
    rulingRevision?: number;
    onupdated?: () => void;
  } = $props();

  const { messages, language } = $derived($caseExecutionCatalog);
  const copy = $derived(messages.distribution);
  const fees = $derived(messages.estate);
  let currencyCode = $state<string>();
  const money = $derived(caseMoney(language, currencyCode));
  let sources = $state<Awaited<ReturnType<typeof loadDistributionSources>>>();
  let useLedger = $state(true);
  let includeEmployees = $state(true);
  let includeUnpublished = $state(false);
  let reserveDisputedLitigation = $state(true);
  let availableEstate = $state<number | undefined>(0);
  let costs = $state<number | undefined>(0);
  let secured = $state<number | undefined>(0);
  let liquidation = $state(false);
  let approvedRemuneration = $state<number>();
  let approvals = $state<CourtRuling[]>([]);
  let batches = $state<DistributionBatch[]>([]);
  let batchItems = $state<DistributionBatchItem[]>([]);
  let batchName = $state("");
  let approvalId = $state("");
  let selectedBatch = $state("");
  let receipt = $state<{ row: DistributionBatchItem; status: ReceiptStatus } | null>(null);
  let receiptNo = $state("");
  let judgmentNote = $state("");
  let supplemental = $state<SupplementalDistributionPreview | null>(null);
  let showSupplementalPreview = $state(false);
  let supplementalName = $state("");
  let busy = $state(false);
  let ready = $state(false);
  let error = $state<{ cause: unknown; failure: Failure }>();
  let notice = $state("");
  let active = false;

  const ledgerCosts = $derived(sources ? estateDistributionCosts(sources.expenses, approvedRemuneration) : null);
  const previewInput = $derived.by(() => {
    if (!sources) return null;
    try {
      const claims = buildDistributionClaimsFromReconRows(sources.reconRows, { includeUnpublished });
      if (includeEmployees) {
        const roster = new Map(sources.reconRows.flatMap((row) =>
          row.roster_id ? [[row.identity_code.trim().toUpperCase(), row.roster_id]] : []));
        claims.push(...employeeDistributionClaims(sources.employees, roster));
      }
      return {
        claims,
        reserveDisputedLitigation,
        payoutRosterIds: sources.payoutRosterIds,
        ...(useLedger ? {
          assets: estateCollateralInputs(sources.assets),
          bankruptcyCosts: ledgerCosts?.total ?? 0,
        } : {
          availableEstate, bankruptcyCosts: (costs ?? 0) + (ledgerCosts?.remuneration ?? 0), securedCollateralValue: secured,
        }),
      };
    } catch {
      return null;
    }
  });
  const preview = $derived.by(() => {
    if (!previewInput) return null;
    try {
      return calculateClaimsDistribution(previewInput, copy.formatNotes(money.format, money.currency));
    } catch {
      return null;
    }
  });
  const statutoryRemuneration = $derived(preview && money.currency === "CNY" ? calculateAdministratorRemuneration(
    preview.totals.availableEstate + preview.totals.securedCollateralSurplus,
    { securedRealizationValue: preview.totals.securedPoolUsed },
  ) : null);
  const pendingBankRows = $derived(batchItems.some((row) =>
    row.disposition === "payable" && row.payout_status === "pending" && row.allocated_amount > 0));
  const escrowRows = $derived(batchItems.some((row) =>
    (row.disposition === "escrow_unclaimed" || row.disposition === "escrow_litigation") && row.allocated_amount > 0));

  let sheetWriteUnconfirmedIssue = $state<WriteIssue | null>(null);
  const sheetWriteUnconfirmed = $derived(sheetWriteUnconfirmedIssue !== null);
  const visibleError = $derived(error && (error.cause instanceof MultidimWriteOutcomeError ? writeIssueText(error.cause.issue, language) : error.cause instanceof CaseExecutionError ? messages.errors[error.cause.code]
    : language === "zh" && error.cause instanceof Error &&
        /^(请|批次登记失败|执行记录已更新|该批次|批次含|有待划付|当前套餐)/u.test(error.cause.message) ? error.cause.message : copy[error.failure]));
  type Failure = "loadFailed" | "writeFailed" | "saveFailed" | "receiptFailed" | "supplementalFailed" | "saveSupplementalFailed" | "exportBankFailed" | "exportDepositFailed" | "loadBatchFailed";

  async function run(operation: (conn: SurrealConn) => Promise<void>, failure: Failure) {
    if (busy) return;
    busy = true;
    error = undefined;
    notice = "";
    try {
      await operation(getSurreal());
    } catch (cause) {
      if (failure === "writeFailed" && cause instanceof MultidimWriteOutcomeError && cause.issue.code === "unconfirmed") sheetWriteUnconfirmedIssue = cause.issue;
      else error = { cause, failure };
    } finally {
      busy = false;
    }
  }

  async function selectBatch(conn: SurrealConn, name: string) {
    [batchItems, supplemental] = name ? await Promise.all([
      listDistributionBatchItems(conn, name), loadSupplementalDistribution(conn, name),
    ]) : [[], null];
    selectedBatch = name;
    receipt = null;
    showSupplementalPreview = false;
  }

  async function reload(conn: SurrealConn) {
    const [nextBatches, plan, caseRecord] = await Promise.all([
      listDistributionBatches(conn),
      mode === "execute" ? null : Promise.all([loadDistributionSources(conn), listCourtRulings(conn)]),
      loadBankruptcyCase(conn),
    ]);
    if (plan) {
      const [nextSources, rulings] = plan;
      sources = nextSources;
      approvals = rulings.filter((ruling) => ruling.ruling_type === "distribution_approval");
    }
    liquidation = !caseRecord || caseRecord.procedure_type === "liquidation";
    approvedRemuneration = caseRecord?.court_approved_remuneration;
    currencyCode = caseRecord?.currency_code;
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

  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let loadedKey = $state<string>();

  $effect(() => {
    const key = `${workspaceDb}:${rulingRevision}`;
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

  function writeSheet() {
    const result = preview;
    const input = previewInput;
    if (!canEdit || !input || !result?.rows.length || includeUnpublished || sheetWriteUnconfirmed) return;
    void run(async (conn) => {
      const saved = await writeDistributionSheet(conn, calculateClaimsDistribution(input), {
        getWorkspaceQuotaView: slug ? () => loadWorkspaceQuota(slug!).catch(() => null) : undefined,
      });
      notice = copy.sheetUpdated(saved.sheetLabel, saved.writtenRows);
    }, "writeFailed");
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
      notice = copy.batchSaved(name);
    }, "saveFailed");
  }

  function recordReceipt(event: SubmitEvent) {
    event.preventDefault();
    const draft = receipt;
    if (!canEdit || !draft) return;
    void run(async (conn) => {
      await saveDistributionReceipt(conn, draft.row, receiptNo, draft.status, judgmentNote);
      await selectBatch(conn, selectedBatch);
      onupdated?.();
      notice = copy.receiptSaved;
    }, "receiptFailed");
  }

  function openReceipt(row: DistributionBatchItem, status: ReceiptStatus) {
    receipt = { row, status };
    receiptNo = "";
    judgmentNote = "";
  }

  function previewSupplemental() {
    void run(async (conn) => {
      supplemental = await loadSupplementalDistribution(conn, selectedBatch);
      showSupplementalPreview = true;
      supplementalName = copy.proposedSupplementalName(selectedBatch);
      if (!supplemental) notice = copy.returnsComplete;
    }, "supplementalFailed");
  }

  function createSupplemental(event: SubmitEvent) {
    event.preventDefault();
    const preview = supplemental;
    if (!canEdit || !liquidation || !preview?.rows.length) return;
    void run(async (conn) => {
      const saved = await saveSupplementalDistribution(conn, supplementalName, preview);
      selectedBatch = saved;
      await reload(conn);
      onupdated?.();
      notice = copy.supplementalSaved(saved);
    }, "saveSupplementalFailed");
  }

  function downloadBankList() {
    if (!canEdit || !selectedBatch) return;
    void run(async (conn) => {
      const file = await buildBankPayoutCsv(conn, selectedBatch);
      if (active) downloadCsvFile(file);
    }, "exportBankFailed");
  }

  function downloadEscrowList() {
    if (!canEdit || !selectedBatch) return;
    void run(async (conn) => {
      const rows = await listDistributionBatchItems(conn, selectedBatch);
      if (active) downloadCsvFile(buildEscrowRegisterCsv(rows));
    }, "exportDepositFailed");
  }
</script>

<section class="distribution" aria-label={copy.title}>
  <header class="toolbar">
    <h3>{mode === "execute" ? copy.batches : copy.estimate}</h3>
    <button type="button" disabled={busy} onclick={() => void run(reload, "loadFailed")}>{copy.refresh}</button>
    {#if busy}<span role="status">{copy.working}</span>{/if}
  </header>
  {#if visibleError}<p class="error" role="alert">{visibleError}</p>{/if}
  {#if sheetWriteUnconfirmedIssue}<p class="error" role="alert">{writeIssueText(sheetWriteUnconfirmedIssue, language)}</p>{/if}
  {#if notice}<p class="success" role="status">{notice}</p>{/if}

  {#if mode !== "execute" && sources}
    <div class="section">
      <div class="toolbar">
        <label class="inline"><input type="checkbox" bind:checked={useLedger} />{copy.useLedger}</label>
        <label class="inline"><input type="checkbox" bind:checked={includeEmployees} />{copy.includeEmployees}</label>
        <label class="inline"><input type="checkbox" bind:checked={includeUnpublished} />{copy.includeUnpublished}</label>
        <label class="inline"><input type="checkbox" bind:checked={reserveDisputedLitigation} />{copy.reserveLitigation}</label>
      </div>
      {#if useLedger}
        <p class="muted">{copy.ledgerBasis}</p>
      {:else}
        <div class="fields">
          <label>{money.label(copy.generalAssets)}<input type="number" min="0" step="0.01" bind:value={availableEstate} /></label>
          <label>{money.label(copy.otherCosts)}<input type="number" min="0" step="0.01" bind:value={costs} /></label>
          <label>{money.label(copy.securedAssets)}<input type="number" min="0" step="0.01" bind:value={secured} /></label>
        </div>
      {/if}
      {#if includeEmployees && sources.employees.some((row) => row.publicity_status !== "draft")}
        <p class="muted">{copy.employeeHint}</p>
      {/if}
      {#if preview}
        {#if ledgerCosts}
          <dl class="totals">
            {#if statutoryRemuneration}
              <div><dt>{fees.statutoryMaximum}</dt>
                <dd>{money.format(statutoryRemuneration.maximum)}</dd><small>{fees.securedMaximum(money.format(statutoryRemuneration.securedMaximum))}</small></div>
            {:else}
              <div><dt>{fees.calculator}</dt><small>{fees.cnyEstimateOnly}</small></div>
            {/if}
            <div><dt>{fees.effectiveFee}</dt>
              <dd>{money.format(ledgerCosts.remuneration)}</dd><small>{approvedRemuneration === undefined ? fees.awaitingCourtFee : fees.courtFeeRecorded(money.format(ledgerCosts.recordedRemuneration))}</small></div>
          </dl>
        {/if}
        <dl class="totals">
          <div><dt>{copy.securedPayments}</dt><dd>{money.format(preview.totals.securedPoolUsed)}</dd></div>
          <div><dt>{copy.collateralSurplus}</dt><dd>{money.format(preview.totals.securedCollateralSurplus)}</dd></div>
          <div><dt>{copy.distributable}</dt><dd>{money.format(preview.totals.generalPoolForCreditors)}</dd></div>
          <div><dt>{copy.plannedPayments}</dt><dd>{money.format(distributionAmountFor(preview.rows, "payable"))}</dd></div>
          <div><dt>{copy.plannedDeposits}</dt><dd>{money.format(distributionAmountFor(preview.rows, "escrow_litigation", "escrow_unclaimed"))}</dd></div>
          <div><dt>{copy.reservedDisputes}</dt><dd>{money.format(preview.totals.disputedReserve)}</dd></div>
          <div><dt>{copy.unconfirmedExcluded}</dt><dd>{money.format((preview.totals.unconfirmed - preview.totals.disputedReserve))}</dd></div>
        </dl>
        {#if preview.totals.unpaidBankruptcyCosts > 0}<p class="error">{copy.unpaidCosts(money.format(preview.totals.unpaidBankruptcyCosts))}</p>{/if}
        {#if preview.totals.unmatchedSecuredCollateral > 0}
          <p class="error" role="status">{copy.unmatchedCollateral(money.format(preview.totals.unmatchedSecuredCollateral))}</p>
        {/if}
        {#if preview.rows.length}
          <div class="table-scroll">
            <table aria-label={copy.prioritySummary}>
              <thead><tr><th>{copy.priority}</th><th>{copy.claimCount}</th><th>{copy.includedInTier}</th><th>{copy.allocated}</th><th>{copy.unpaidInTier}</th></tr></thead>
              <tbody>{#each preview.tierSummaries as tier (tier.priority_tier)}
                <tr><td>{copy.priorities[tier.priority_tier]}</td><td>{tier.count}</td><td class="num">{tier.confirmed_amount.toFixed(2)}</td><td class="num">{tier.allocated_amount.toFixed(2)}</td><td class="num">{tier.unpaid_amount.toFixed(2)}</td></tr>
              {/each}</tbody>
            </table>
          </div>
          <div class="table-scroll">
            <table aria-label={copy.detail}>
              <thead><tr><th>{copy.creditor}</th><th>{copy.tier}</th><th>{copy.included}</th><th>{copy.allocated}</th><th>{copy.recoveryRate}</th><th>{copy.dispositionAndNotes}</th></tr></thead>
              <tbody>{#each preview.rows as row}
                <tr><td>{row.creditor_name} <small>{copy.identityHint(row.identity_hint)}</small></td><td>{copy.priorities[row.priority_tier]}</td>
                  <td class="num">{row.confirmed_amount.toFixed(2)}</td><td class="num">{row.allocated_amount.toFixed(2)}</td>
                  <td class="num">{(row.original_secured_payout_rate_pct ?? row.payout_rate_pct).toFixed(2)}%</td><td>{row.note}</td></tr>
              {/each}</tbody>
            </table>
          </div>
        {:else}<p class="muted">{copy.noEligibleClaims}</p>{/if}
        {#if canEdit}
          <div class="toolbar">
            <button type="button" disabled={busy || sheetWriteUnconfirmed || !preview.rows.length || includeUnpublished} onclick={writeSheet}>{copy.writeSheet}</button>
          </div>
          {#if liquidation && approvals.length}
            <form class="fields" onsubmit={createBatch}>
              <label>{copy.batchName}<input maxlength="160" required bind:value={batchName} /></label>
              <label>{copy.approval}<select required bind:value={approvalId}>
                <option value="">{copy.selectApproval}</option>
                {#each approvals as ruling (String(ruling.id))}
                  <option value={String(ruling.id)}>{ruling.ruling_number} · {ruling.ruled_at}</option>
                {/each}
              </select></label>
              <div class="toolbar"><button class="primary-btn" type="submit"
                disabled={busy || includeUnpublished || !preview.rows.length || preview.totals.unmatchedSecuredCollateral > 0}>
                {copy.saveBatch}
              </button></div>
            </form>
            <p class="muted">{copy.repeatApproval}</p>
          {:else if liquidation}
            <p class="muted">{copy.needApproval}</p>
          {/if}
        {/if}
      {:else}
        <p class="error" role="alert">{copy.invalidAmounts}</p>
      {/if}
    </div>
  {/if}

  {#if mode !== "plan" && ready}
    <div class="section">
      {#if batches.length}
        <div class="toolbar">
          <label>{copy.batch}<select value={selectedBatch} disabled={busy}
            onchange={(event) => { const name = event.currentTarget.value; void run((conn) => selectBatch(conn, name), "loadBatchFailed"); }}>
            {#each batches as batch (batch.batch_name)}<option value={batch.batch_name}>{copy.batchOption(batch.batch_name, batch.line_count)}</option>{/each}
          </select></label>
          {#if canEdit}
            <button type="button" disabled={busy || !pendingBankRows} onclick={downloadBankList}>{copy.bankCsv}</button>
            <button type="button" disabled={busy || !escrowRows} onclick={downloadEscrowList}>{copy.depositCsv}</button>
          {/if}
        </div>
        {#if escrowRows}
          <p class="muted">{copy.depositTiming}</p>
        {/if}
        {#if receipt}
          <form class="fields" onsubmit={recordReceipt}>
            <label>{copy.receiptFor(receipt.status === "forfeited" ? copy.returnReference : receipt.status === "released" ? copy.bankReference : copy.receiptReference, receipt.row.creditor_name, receipt.row.line_no)}
              <input required maxlength="256" autocomplete="off" bind:value={receiptNo} />
            </label>
            {#if receipt.status === "released" || receipt.status === "forfeited"}
              <label>{receipt.status === "released" ? copy.releaseBasis : copy.returnBasis}
                <textarea required maxlength="2000" rows="2" bind:value={judgmentNote}></textarea>
              </label>
            {/if}
            <div class="toolbar"><button class="primary-btn" type="submit" disabled={busy}>{copy.saveReceipt}</button>
              <button type="button" onclick={() => { receipt = null; }}>{copy.cancel}</button></div>
          </form>
        {/if}
        <div class="table-scroll">
          <table aria-label={copy.executionStatus}>
            <thead><tr><th>{copy.line}</th><th>{copy.creditor}</th><th>{copy.priority}</th><th>{copy.allocated}</th><th>{copy.disposition}</th><th>{copy.payoutStatus}</th><th>{copy.receipt}</th>{#if canEdit}<th>{copy.actions}</th>{/if}</tr></thead>
            <tbody>{#each batchItems as row (String(row.id))}
              {@const next = nextPayoutStatus(row)}
              <tr>
                <td>{row.line_no}</td><td>{row.creditor_name} <small>{copy.identityHint(row.identity_hint)}</small></td><td>{copy.priorities[row.priority_tier]}</td>
                <td class="num">{row.allocated_amount.toFixed(2)}</td><td>{copy.dispositions[row.disposition]}{#if row.is_disputed_reserve}<small>{copy.disputedDifference}</small>{/if}</td>
                <td>{row.allocated_amount === 0 ? copy.noPayment : copy.payoutStatuses[row.payout_status]}</td>
                <td>{row.receipt_no || "—"}
                  {#if row.payout_status === "released" || row.payout_status === "forfeited"}<small>{copy.depositReference(row.escrow_receipt_no)}</small>{/if}
                  {#if row.judgment_note}<small>{row.judgment_note}</small>{/if}
                </td>
                {#if canEdit}<td>{#if row.payout_status === "escrowed"}
                    <div class="toolbar">
                      <button type="button" disabled={busy} onclick={() => openReceipt(row, "released")}>{copy.release}</button>
                      <button type="button" disabled={busy} onclick={() => openReceipt(row, "forfeited")}>{copy.returnToPool}</button>
                    </div>
                  {:else if next}<button type="button" disabled={busy} onclick={() => openReceipt(row, next)}>{copy.recordStatus(copy.payoutStatuses[next])}</button>{/if}</td>{/if}
              </tr>
            {/each}</tbody>
          </table>
        </div>
        {#if supplemental}
          <section class="section" aria-label={copy.supplemental}>
            <div class="toolbar">
              <h3>{copy.supplemental}</h3>
              <strong>{copy.supplementalPool(money.format(supplemental.poolAmount))}</strong>
              <button type="button" disabled={busy} onclick={previewSupplemental}>{copy.recalculate}</button>
            </div>
            <p class="muted">{copy.supplementalSource(selectedBatch)}</p>
            <ul class="sources">
              {#each supplemental.sources as source (String(source.id))}
                <li>{copy.returnedLine(source.line_no, source.creditor_name, money.format(source.allocated_amount), source.receipt_no)}</li>
              {/each}
            </ul>
            {#if showSupplementalPreview}
              {#if supplemental.rows.length}
                <p>{copy.supplementalBalance(money.format(supplemental.allocatedAmount), money.format(supplemental.remainingPool))}</p>
                <div class="table-scroll">
                  <table aria-label={copy.supplementalPreview}>
                    <thead><tr><th>{copy.creditor}</th><th>{copy.tier}</th><th>{copy.originalBalance}</th><th>{copy.supplementalAmount}</th><th>{copy.disposition}</th></tr></thead>
                    <tbody>{#each supplemental.rows as row (row.originalItemId)}
                      <tr><td>{row.creditor_name} <small>{copy.identityHint(row.identity_hint)}</small></td><td>{copy.priorities[row.priority_tier]}</td>
                        <td class="num">{row.confirmed_amount.toFixed(2)}</td><td class="num">{row.allocated_amount.toFixed(2)}</td><td>{language === "zh" ? row.note : row.is_disputed_reserve && row.disposition === "escrow_litigation"
                          ? copy.disputedDifference : copy.dispositions[row.disposition]}</td></tr>
                    {/each}</tbody>
                  </table>
                </div>
                {#if canEdit && liquidation}
                  <form class="toolbar" onsubmit={createSupplemental}>
                    <label>{copy.supplementalName}<input required maxlength="160" bind:value={supplementalName} /></label>
                    <button type="submit" class="primary-btn" disabled={busy}>{copy.saveSupplemental}</button>
                  </form>
                {/if}
              {:else}<p class="muted">{copy.noSupplementalClaims}</p>{/if}
            {/if}
          </section>
        {/if}
      {:else}<p class="muted">{copy.noBatches}</p>{/if}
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
  button, input, select, textarea { min-width: 0; padding: 6px 9px; border: 1px solid var(--border-dark); background: var(--surface-2); border-radius: var(--radius-control); font: inherit; color: inherit; }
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
  .sources { margin: 0; padding-left: 20px; font-size: var(--fs-sm); }
</style>
