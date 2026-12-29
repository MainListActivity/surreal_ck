<script lang="ts">
  import { onDestroy } from "svelte";
  import { withBeijingZone } from "../lib/beijing-time-display";
  import { caseMoney } from "../lib/i18n/case-money";
  import { claimLabels, publicScheduleStage } from "../lib/i18n/claim-labels";
  import { claimsPortalErrorText, type ClaimsPortalHttpError } from "../lib/i18n/claims-portal-errors";
  import { claimsPortalCaseCatalog } from "../lib/i18n/claims-portal-case";
  import {
    OPEN_CLAIM_OBJECTION_STATUSES,
    claimCsvCell,
    claimObjectionReceiptNo,
    claimReceiptNo,
    formatClaimPortalTime,
    type ClaimPortalObjection,
    type ClaimPortalTransferProvenance,
    type ClaimProgressStage,
    type CreditorPayoutAccount,
    type PublicClaimsSchedule,
    type PublicClaimsScheduleEntry,
  } from "@surreal-ck/shared/claims-portal";
  import { downloadFile } from "../lib/download-file";

  const portalCaseCopy = $derived($claimsPortalCaseCatalog.messages);
  const language = $derived($claimsPortalCaseCatalog.language);
  const labels = $derived(claimLabels[language]);

  let {
    fetchPortal, currencyCode, ownSubmissionId, stage, submitted, objections, transfers, payoutAccount, writeBlocked, writeToken,
    readError, resetWrite, onobjection, onpayout,
  }: {
    fetchPortal: (suffix: string, init?: RequestInit) => Promise<Response>;
    currencyCode?: string;
    ownSubmissionId: string | null;
    stage: ClaimProgressStage | null;
    submitted: boolean;
    objections: ClaimPortalObjection[];
    transfers: ClaimPortalTransferProvenance[];
    payoutAccount: CreditorPayoutAccount | null;
    writeBlocked: boolean;
    writeToken: string;
    readError: (response: Response) => Promise<ClaimsPortalHttpError | null>;
    resetWrite: () => void;
    onobjection: () => Promise<void>;
    onpayout: (account: CreditorPayoutAccount) => void;
  } = $props();
  const money = $derived(caseMoney(language, currencyCode));

  type CaseIssue = ClaimsPortalHttpError | "scheduleFailed" | "objectionFailed" | "payoutFailed";
  function errorText(error: CaseIssue): string {
    return typeof error === "string" ? portalCaseCopy[error] : claimsPortalErrorText(language, error);
  }

  let schedule = $state<PublicClaimsSchedule | null>(null);
  let scheduleBusy = $state(false);
  let scheduleRead: AbortController | undefined;
  let scheduleError = $state<CaseIssue | null>(null);
  let filter = $state("");
  let objectionTarget = $state<PublicClaimsScheduleEntry | null>(null);
  let grounds = $state("");
  let requestedAmount = $state<number>();
  let objectionNote = $state("");
  let objectionError = $state<CaseIssue | null>(null);

  let editPayout = $state(false);
  let accountName = $state("");
  let bankName = $state("");
  let accountNumber = $state("");
  let bankCode = $state("");
  let payoutError = $state<CaseIssue | null>(null);
  let writeBusy = $state(false);
  const outstanding = $derived(new Set(objections.filter((entry) => entry.submittedByMe
    && OPEN_CLAIM_OBJECTION_STATUSES.some((status) => status === entry.status)).map((entry) => entry.targetSubmissionId)));
  const filtered = $derived((schedule?.entries ?? []).filter((entry) => {
    const needle = filter.trim().toLowerCase();
    return !needle || [entry.creditorName, entry.receiptNo, entry.identityHint]
      .some((value) => value?.toLowerCase().includes(needle));
  }));

  const amount = (value: number | null) => value === null ? "—" : value.toFixed(2);

  const supplementFee = (entry: PublicClaimsScheduleEntry) =>
    entry.isLateSupplement ? labels.fee[entry.supplementFeeStatus ?? "unpaid"] : "—";

  function exportSchedule() {
    if (!schedule) return;
    const rows = schedule.entries.map((entry) => [
      entry.receiptNo, entry.creditorName, entry.identityHint,
      entry.claimNatures.map((nature) => labels.nature[nature]).join(language === "zh" ? "、" : ", "), entry.collateralSummary,
      amount(entry.declaredTotal), amount(entry.confirmedTotal), amount(entry.unconfirmedTotal),
      labels.progress[publicScheduleStage(entry)], entry.isLateSupplement ? portalCaseCopy.yes : portalCaseCopy.no, supplementFee(entry),
    ]);
    const headings = [portalCaseCopy.receipt, portalCaseCopy.creditor, portalCaseCopy.identitySuffix, portalCaseCopy.natureAndPriority, portalCaseCopy.collateralSummary, money.label(portalCaseCopy.declaredAmount),
      money.label(portalCaseCopy.confirmedAmount), money.label(portalCaseCopy.rejectedAmount), portalCaseCopy.progress, portalCaseCopy.lateFiling, portalCaseCopy.lateFee];
    const csv = "\uFEFF" + [headings, ...rows].map((row) => row.map(claimCsvCell).join(",")).join("\r\n");
    downloadFile(new Blob([csv], { type: "text/csv;charset=utf-8" }), portalCaseCopy.scheduleFilename);
  }

  async function loadSchedule() {
    if (scheduleBusy) return;
    const attempt = new AbortController();
    scheduleRead = attempt;
    scheduleBusy = true;
    const current = () => scheduleRead === attempt;
    try {
      // Only this ordinary schedule GET gets a deadline; no filing or
      // verification action is repeated.
      const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(20_000)]);
      const response = await fetchPortal("/claims-schedule", { signal });
      if (!current()) return;
      if (!response.ok) {
        const issue = await readError(response);
        if (current()) scheduleError = issue ?? "scheduleFailed";
        return;
      }
      const next = await response.json() as PublicClaimsSchedule;
      if (current()) { schedule = next; scheduleError = null; }
    } catch {
      if (current()) scheduleError = "scheduleFailed";
    } finally {
      if (current()) { scheduleRead = undefined; scheduleBusy = false; }
    }
  }

  onDestroy(() => {
    const previous = scheduleRead;
    scheduleRead = undefined;
    previous?.abort();
  });

  function canObject(entry: PublicClaimsScheduleEntry): boolean {
    return submitted && !outstanding.has(entry.submissionId) && (entry.submissionId === ownSubmissionId
      ? stage === "decision_published" : publicScheduleStage(entry) !== "final");
  }

  function startObjection(entry: PublicClaimsScheduleEntry) {
    objectionTarget = entry;
    grounds = "";
    requestedAmount = undefined;
    objectionError = null;
    objectionNote = "";
  }

  async function sendObjection(event: SubmitEvent) {
    event.preventDefault();
    if (!objectionTarget || writeBusy || writeBlocked || !canObject(objectionTarget)) return;
    writeBusy = true;
    objectionError = null;
    try {
      const response = await fetchPortal("/objections", {
        method: "POST",
        headers: { "content-type": "application/json", "x-turnstile-token": writeToken },
        body: JSON.stringify({
          targetSubmissionId: objectionTarget.submissionId,
          kind: objectionTarget.submissionId === ownSubmissionId ? "self" : "cross_creditor",
          grounds: grounds.trim(),
          requestedAmount,
        }),
      });
      if (!response.ok) {
        objectionError = await readError(response);
        return;
      }
      const { objection } = await response.json() as { objection: ClaimPortalObjection };
      objectionTarget = null;
      objectionNote = `${portalCaseCopy.objectionSubmitted}${objection.receiptNo ?? claimObjectionReceiptNo(objection.id)}`;
      await Promise.all([onobjection(), loadSchedule()]);
    } catch {
      objectionError = "objectionFailed";
    } finally {
      resetWrite();
      writeBusy = false;
    }
  }

  function startPayoutEdit() {
    accountName = payoutAccount?.accountName ?? "";
    bankName = payoutAccount?.bankName ?? "";
    bankCode = payoutAccount?.bankCode ?? "";
    accountNumber = "";
    payoutError = null;
    editPayout = true;
  }

  async function savePayout(event: SubmitEvent) {
    event.preventDefault();
    if (writeBusy || writeBlocked) return;
    writeBusy = true;
    payoutError = null;
    try {
      const response = await fetchPortal("/payout-account", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-turnstile-token": writeToken },
        body: JSON.stringify({ accountName, bankName, accountNumber, bankCode }),
      });
      if (!response.ok) {
        payoutError = await readError(response);
        return;
      }
      const result = await response.json() as { payoutAccount: CreditorPayoutAccount };
      accountNumber = "";
      editPayout = false;
      onpayout(result.payoutAccount);
    } catch {
      payoutError = "payoutFailed";
    } finally {
      resetWrite();
      writeBusy = false;
    }
  }
</script>

{#if transfers.length}
  <section class="panel content" aria-labelledby="transfer-provenance-title">
    <h2 id="transfer-provenance-title">{portalCaseCopy.transferTrail}</h2>
    {#each transfers as transfer}
      <article class="reply">
        <strong>{transfer.transfereeName}{portalCaseCopy.transferredFrom}{transfer.originalCreditorName}</strong>
        <p>{portalCaseCopy.noticeDate} {transfer.noticeDate} {portalCaseCopy.transferAmount} {money.format(transfer.transferAmount)}</p>
        {#if transfer.note}<p>{portalCaseCopy.note}{transfer.note}</p>{/if}
      </article>
    {/each}
  </section>
{/if}

<details class="panel" ontoggle={(event) => {
  if (event.currentTarget.open && !schedule && !scheduleError) void loadSchedule();
}}>
  <summary>{portalCaseCopy.scheduleAndObjections}</summary>
  <div class="content">
    {#if scheduleError}
      <p class="error" role="alert">{errorText(scheduleError)}</p>
      {#if !schedule}
        <button type="button" disabled={scheduleBusy} onclick={() => void loadSchedule()}>{portalCaseCopy.retrySchedule}</button>
      {/if}
    {/if}
    {#if scheduleBusy}<p role="status">{portalCaseCopy.loading}</p>{/if}
    {#if schedule}
      {#if scheduleBusy || scheduleError}
        <p class="muted" role="status">{portalCaseCopy.lastSchedule}</p>
      {/if}
      <div class="toolbar">
        <label>{portalCaseCopy.search}<input type="search" bind:value={filter} placeholder="{portalCaseCopy.searchPlaceholder}" /></label>
        <button type="button" disabled={scheduleBusy} onclick={() => void loadSchedule()}>{portalCaseCopy.refresh}</button>
        <button type="button" disabled={scheduleBusy || !schedule.entries.length} onclick={exportSchedule}>{portalCaseCopy.export}</button>
      </div>
      {#if !submitted}<p class="muted">{portalCaseCopy.objectionEligibility}</p>{/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可滚动债权表) -->
      <div class="table-scroll" role="region" aria-label="{portalCaseCopy.schedule}" tabindex="0">
        <table aria-label="{portalCaseCopy.schedule}">
          <thead>
            <tr><th>{portalCaseCopy.creditor}</th><th>{portalCaseCopy.natureAndPriority}</th><th>{portalCaseCopy.collateralSummary}</th><th>{portalCaseCopy.declaredAmount}</th><th>{portalCaseCopy.confirmedAmount}</th><th>{portalCaseCopy.rejectedAmount}</th><th>{portalCaseCopy.progress}</th><th>{portalCaseCopy.lateFee}</th><th>{portalCaseCopy.objection}</th></tr>
          </thead>
          <tbody>
            {#each filtered as entry (entry.submissionId)}
              <tr>
                <td>{entry.creditorName}{#if entry.isOwnSubmission && transfers.at(-1)}<small>{portalCaseCopy.transferMarker} · {transfers.at(-1)?.originalCreditorName}</small>{/if}<small>{entry.receiptNo}{entry.identityHint ? ` · ${entry.identityHint}` : ""}</small></td>
                <td>{entry.claimNatures.map((nature) => labels.nature[nature]).join(language === "zh" ? "、" : ", ")}</td>
                <td>{entry.collateralSummary ?? "—"}</td>
                <td class="num">{money.format(entry.declaredTotal)}</td>
                <td class="num">{money.format(entry.confirmedTotal)}</td>
                <td class="num">{money.format(entry.unconfirmedTotal)}</td>
                <td>{labels.progress[publicScheduleStage(entry)]}{#if entry.isLateSupplement}<small>{portalCaseCopy.lateFiling}</small>{/if}</td>
                <td>{supplementFee(entry)}</td>
                <td>
                  {#if canObject(entry)}
                    <button type="button" onclick={() => startObjection(entry)} disabled={writeBusy}>
                      {entry.submissionId === ownSubmissionId ? portalCaseCopy.objectOwn : portalCaseCopy.objectOther}
                    </button>
                  {:else if outstanding.has(entry.submissionId)}{portalCaseCopy.pending}
                  {:else}—{/if}
                </td>
              </tr>
            {:else}
              <tr><td colspan="9">{portalCaseCopy.noMatches}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if objectionTarget}
        <form class="form" onsubmit={sendObjection}>
          <h3>{objectionTarget.submissionId === ownSubmissionId ? portalCaseCopy.ownObjection : portalCaseCopy.otherObjection} · {objectionTarget.creditorName}</h3>
          <label>{portalCaseCopy.grounds}<textarea rows="4" minlength="1" maxlength="4000" required bind:value={grounds}></textarea></label>
          <label>{money.label(portalCaseCopy.requestedAmount)}<input type="number" min="0" step="0.01" bind:value={requestedAmount} /></label>
          <div class="toolbar">
            <button type="submit" class="primary" disabled={writeBlocked || writeBusy || !grounds.trim()}>{portalCaseCopy.submitObjection}</button>
            <button type="button" disabled={writeBusy} onclick={() => { objectionTarget = null; objectionError = null; }}>{portalCaseCopy.cancel}</button>
          </div>
          {#if writeBlocked}<small>{portalCaseCopy.verifyFirst}</small>{/if}
        </form>
      {/if}
      {#if objectionError}<p class="error" role="alert">{errorText(objectionError)}</p>{/if}
      {#if objectionNote}<p role="status">{objectionNote}</p>{/if}

      <h3>{portalCaseCopy.employeeClaimsArticle}</h3>
      {#if schedule.employeeClaims.entries.length}
        <p>{portalCaseCopy.wages} {money.format(schedule.employeeClaims.totalWage)} · {portalCaseCopy.compensation} {money.format(schedule.employeeClaims.totalCompensation)} · {portalCaseCopy.total} {money.format(schedule.employeeClaims.totalAmount)}</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可滚动职工债权清单) -->
        <div class="table-scroll" role="region" aria-label="{portalCaseCopy.employeeClaims}" tabindex="0">
          <table aria-label="{portalCaseCopy.employeeClaims}">
            <thead><tr><th>{portalCaseCopy.employee}</th><th>{portalCaseCopy.wages}</th><th>{portalCaseCopy.compensation}</th><th>{portalCaseCopy.total}</th><th>{portalCaseCopy.publicity}</th></tr></thead>
            <tbody>
              {#each schedule.employeeClaims.entries as entry (entry.id)}
                <tr>
                  <td>{entry.employeeName}{#if entry.identityHint}<small>{entry.identityHint}</small>{/if}</td>
                  <td class="num">{money.format(entry.wageAmount)}</td><td class="num">{money.format(entry.compensationAmount)}</td>
                  <td class="num">{money.format(entry.totalAmount)}</td><td>{labels.employee[entry.publicityStatus]}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p class="muted">{portalCaseCopy.emptyEmployees}</p>
      {/if}
    {:else if !scheduleBusy}
      <button type="button" onclick={() => void loadSchedule()}>{portalCaseCopy.loadSchedule}</button>
    {/if}

    <h3>{portalCaseCopy.objectionsAndReview}</h3>
    {#each objections as objection (objection.id)}
      <article class="reply">
        <strong><code>{objection.receiptNo ?? claimObjectionReceiptNo(objection.id)}</code> · {objection.submittedByMe ? portalCaseCopy.submittedByMe : portalCaseCopy.againstMine} · {labels.objection[objection.status]}</strong>
        <small>{portalCaseCopy.relatedFiling} {claimReceiptNo(objection.targetSubmissionId, objection.targetSubmissionId !== ownSubmissionId)} · {withBeijingZone(formatClaimPortalTime(objection.createdAt))}</small>
        {#if objection.grounds}<p>{portalCaseCopy.writtenGrounds} {objection.grounds}</p>{/if}
        {#if objection.requestedAmount !== null}<p>{portalCaseCopy.disputedAmount} {money.format(objection.requestedAmount)}</p>{/if}
        {#if objection.managerReply}<p>{portalCaseCopy.administratorReply} {objection.managerReply}</p>{/if}
        {#if objection.lawsuitCaseNo}<p>{portalCaseCopy.relatedLawsuit} {objection.lawsuitCaseNo}</p>{/if}
      </article>
    {:else}
      <p class="muted">{portalCaseCopy.emptyObjections}</p>
    {/each}
  </div>
</details>

<section class="panel content" aria-labelledby="payout-account-title">
  <h2 id="payout-account-title">{portalCaseCopy.payoutAccount}</h2>
  {#if payoutAccount}
    <dl class="payout">
      <div><dt>{portalCaseCopy.accountHolder}</dt><dd>{payoutAccount.accountName}</dd></div>
      <div><dt>{portalCaseCopy.bank}</dt><dd>{payoutAccount.bankName}</dd></div>
      <div><dt>{portalCaseCopy.accountNumber}</dt><dd>{payoutAccount.accountNumberHint}</dd></div>
      {#if payoutAccount.bankCode}<div><dt>{portalCaseCopy.bankCode}</dt><dd>{payoutAccount.bankCode}</dd></div>{/if}
      <div><dt>{portalCaseCopy.confirmedAt}</dt><dd>{formatClaimPortalTime(payoutAccount.confirmedAt)}</dd></div>
    </dl>
  {/if}
  {#if editPayout}
    <form class="form" onsubmit={savePayout}>
      <label>{portalCaseCopy.accountHolder}<input required maxlength="256" bind:value={accountName} /></label>
      <label>{portalCaseCopy.branch}<input required maxlength="256" bind:value={bankName} /></label>
      <label>{portalCaseCopy.accountNumber}<input required inputmode="numeric" autocomplete="off" maxlength="48" title="{portalCaseCopy.accountHint}" bind:value={accountNumber} /></label>
      <label>{portalCaseCopy.optionalBankCode}<input inputmode="numeric" pattern={"[0-9]{12}"} maxlength="12" placeholder="{portalCaseCopy.bankCodePlaceholder}" title="{portalCaseCopy.bankCodeHint}" bind:value={bankCode} /></label>
      <div class="toolbar">
        <button type="submit" class="primary" disabled={writeBlocked || writeBusy}>{portalCaseCopy.confirmPayout}</button>
        <button type="button" disabled={writeBusy} onclick={() => { editPayout = false; accountNumber = ""; }}>{portalCaseCopy.cancel}</button>
      </div>
      {#if writeBlocked}<small>{portalCaseCopy.verifyFirst}</small>{/if}
      {#if payoutError}<p class="error" role="alert">{errorText(payoutError)}</p>{/if}
    </form>
  {:else}
    <button type="button" onclick={startPayoutEdit}>{payoutAccount ? portalCaseCopy.editPayout : portalCaseCopy.registerPayout}</button>
  {/if}
  <p class="muted">{portalCaseCopy.unregisteredPayout}</p>
</section>

<style>
  .panel { border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); min-width: 0; }
  summary { padding: 16px 20px; font-weight: 650; cursor: pointer; }
  .content { display: grid; gap: 12px; padding: 16px 20px; }
  details:not([open]) > .content { display: none; }
  h2, h3, p, dl { margin: 0; }
  h2 { font-size: var(--fs-lg); }
  h3 { font-size: var(--fs-md); }
  .muted, small, dt { color: var(--text-2); }
  .error { color: var(--danger); }
  button, input, textarea { border: 1px solid var(--border-dark); border-radius: var(--radius-control); padding: 7px 10px; color: inherit; font: inherit; background: var(--surface-2); }
  button { justify-self: start; cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: default; }
  button.primary { background: var(--primary); border-color: var(--primary); color: white; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; }
  .table-scroll { max-height: 24rem; overflow: auto; }
  table { border-collapse: collapse; font-size: var(--fs-sm); width: 100%; }
  th, td { text-align: left; border-bottom: 1px solid var(--border); padding: 7px 8px; }
  th { position: sticky; top: 0; background: var(--surface-2); }
  td small { display: block; }
  .num { font-variant-numeric: tabular-nums; text-align: right; }
  .form, label { display: grid; gap: 6px; min-width: 0; }
  .form { gap: 12px; }
  .reply { padding: 8px 10px; border-left: 3px solid var(--border); overflow-wrap: anywhere; }
  .reply small { display: block; }
  .reply p { white-space: pre-wrap; }
  .payout { display: flex; gap: 8px 24px; flex-wrap: wrap; }
  .payout dd { margin: 0; font-weight: 600; }
</style>
