<script lang="ts">
  import {
    CLAIM_NATURE_LABELS,
    CLAIM_OBJECTION_STATUS_LABELS,
    CLAIM_PROGRESS_LABELS,
    EMPLOYEE_CLAIM_PUBLICITY_LABELS,
    OPEN_CLAIM_OBJECTION_STATUSES,
    SUPPLEMENT_FEE_STATUS_LABELS,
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
  import { downloadCsvFile } from "../lib/workbook-csv-export";

  let {
    apiBase, ownSubmissionId, stage, submitted, objections, transfers, payoutAccount, writeBlocked, writeToken,
    readError, resetWrite, onobjection, onpayout,
  }: {
    apiBase: string;
    ownSubmissionId: string | null;
    stage: ClaimProgressStage | null;
    submitted: boolean;
    objections: ClaimPortalObjection[];
    transfers: ClaimPortalTransferProvenance[];
    payoutAccount: CreditorPayoutAccount | null;
    writeBlocked: boolean;
    writeToken: string;
    readError: (response: Response) => Promise<string>;
    resetWrite: () => void;
    onobjection: () => Promise<void>;
    onpayout: (account: CreditorPayoutAccount) => void;
  } = $props();

  let schedule = $state<PublicClaimsSchedule | null>(null);
  let scheduleBusy = $state(false);
  let scheduleError = $state("");
  let filter = $state("");
  let objectionTarget = $state<PublicClaimsScheduleEntry | null>(null);
  let grounds = $state("");
  let requestedAmount = $state<number>();
  let objectionNote = $state("");
  let objectionError = $state("");

  let editPayout = $state(false);
  let accountName = $state("");
  let bankName = $state("");
  let accountNumber = $state("");
  let bankCode = $state("");
  let payoutError = $state("");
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
    entry.isLateSupplement ? SUPPLEMENT_FEE_STATUS_LABELS[entry.supplementFeeStatus ?? "unpaid"] : "—";

  function exportSchedule() {
    if (!schedule) return;
    const rows = schedule.entries.map((entry) => [
      entry.receiptNo, entry.creditorName, entry.identityHint,
      entry.claimNatures.map((nature) => CLAIM_NATURE_LABELS[nature]).join("、"), entry.collateralSummary,
      amount(entry.declaredTotal), amount(entry.confirmedTotal), amount(entry.unconfirmedTotal),
      entry.stageLabel, entry.isLateSupplement ? "是" : "否", supplementFee(entry),
    ]);
    const headings = ["申报回执", "债权人", "识别码尾号", "债权性质与顺位", "担保物摘要", "申报金额（元）",
      "审定金额（元）", "不予确认（元）", "进度", "逾期补充申报", "逾期审查费状态"];
    downloadCsvFile({
      fileName: "债权表.csv",
      content: "\uFEFF" + [headings, ...rows].map((row) => row.map(claimCsvCell).join(",")).join("\r\n"),
    });
  }

  async function loadSchedule() {
    if (scheduleBusy) return;
    scheduleBusy = true;
    scheduleError = "";
    try {
      const response = await fetch(apiBase + "/claims-schedule", { credentials: "include", cache: "no-store" });
      if (!response.ok) {
        scheduleError = await readError(response);
        return;
      }
      schedule = await response.json() as PublicClaimsSchedule;
    } catch {
      scheduleError = "未能读取债权表，请重试";
    } finally {
      scheduleBusy = false;
    }
  }

  function canObject(entry: PublicClaimsScheduleEntry): boolean {
    return submitted && !outstanding.has(entry.submissionId) && (entry.submissionId === ownSubmissionId
      ? stage === "decision_published" : entry.stageLabel !== CLAIM_PROGRESS_LABELS.final);
  }

  function startObjection(entry: PublicClaimsScheduleEntry) {
    objectionTarget = entry;
    grounds = "";
    requestedAmount = undefined;
    objectionError = "";
    objectionNote = "";
  }

  async function sendObjection(event: SubmitEvent) {
    event.preventDefault();
    if (!objectionTarget || writeBusy || writeBlocked || !canObject(objectionTarget)) return;
    writeBusy = true;
    objectionError = "";
    try {
      const response = await fetch(apiBase + "/objections", {
        method: "POST", credentials: "include",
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
      objectionNote = `异议已提交 · 回执编号 ${objection.receiptNo ?? claimObjectionReceiptNo(objection.id)}`;
      await Promise.all([onobjection(), loadSchedule()]);
    } catch {
      objectionError = "提交异议失败，请刷新后核对记录";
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
    payoutError = "";
    editPayout = true;
  }

  async function savePayout(event: SubmitEvent) {
    event.preventDefault();
    if (writeBusy || writeBlocked) return;
    writeBusy = true;
    payoutError = "";
    try {
      const response = await fetch(apiBase + "/payout-account", {
        method: "PUT", credentials: "include",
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
      payoutError = "收款账户未能保存，请重试";
    } finally {
      resetWrite();
      writeBusy = false;
    }
  }
</script>

{#if transfers.length}
  <section class="panel content" aria-labelledby="transfer-provenance-title">
    <h2 id="transfer-provenance-title">债权转让溯源记录</h2>
    {#each transfers as transfer}
      <article class="reply">
        <strong>{transfer.transfereeName}受让自{transfer.originalCreditorName}</strong>
        <p>通知日期 {transfer.noticeDate} · 转让金额 {amount(transfer.transferAmount)} 元</p>
        {#if transfer.note}<p>备注：{transfer.note}</p>{/if}
      </article>
    {/each}
  </section>
{/if}

<details class="panel" ontoggle={(event) => {
  if (event.currentTarget.open && !schedule && !scheduleError) void loadSchedule();
}}>
  <summary>全案《债权表》核查与异议（破产法第 58 条）</summary>
  <div class="content">
    {#if scheduleError}
      <p class="error" role="alert">{scheduleError}</p>
    {/if}
    {#if scheduleBusy}<p role="status">正在读取债权表…</p>{/if}
    {#if schedule}
      <div class="toolbar">
        <label>查找债权人<input type="search" bind:value={filter} placeholder="名称、回执或识别码尾号" /></label>
        <button type="button" disabled={scheduleBusy} onclick={() => void loadSchedule()}>刷新债权表</button>
        <button type="button" disabled={scheduleBusy || !schedule.entries.length} onclick={exportSchedule}>导出《债权表》CSV</button>
      </div>
      {#if !submitted}<p class="muted">提交本人的申报后可对债权表提出异议。</p>{/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可滚动债权表) -->
      <div class="table-scroll" role="region" aria-label="全案债权表" tabindex="0">
        <table aria-label="全案债权表">
          <thead>
            <tr><th>债权人</th><th>债权性质与顺位</th><th>担保物摘要</th><th>申报金额</th><th>审定金额</th><th>不予确认</th><th>进度</th><th>逾期审查费状态</th><th>异议</th></tr>
          </thead>
          <tbody>
            {#each filtered as entry (entry.submissionId)}
              <tr>
                <td>{entry.creditorName}<small>{entry.receiptNo}{entry.identityHint ? ` · ${entry.identityHint}` : ""}</small></td>
                <td>{entry.claimNatures.map((nature) => CLAIM_NATURE_LABELS[nature]).join("、")}</td>
                <td>{entry.collateralSummary ?? "—"}</td>
                <td class="num">{amount(entry.declaredTotal)}</td>
                <td class="num">{amount(entry.confirmedTotal)}</td>
                <td class="num">{amount(entry.unconfirmedTotal)}</td>
                <td>{entry.stageLabel}{#if entry.isLateSupplement}<small>逾期补充申报</small>{/if}</td>
                <td>{supplementFee(entry)}</td>
                <td>
                  {#if canObject(entry)}
                    <button type="button" onclick={() => startObjection(entry)} disabled={writeBusy}>
                      {entry.submissionId === ownSubmissionId ? "提出复核异议" : "对他户提异议"}
                    </button>
                  {:else if outstanding.has(entry.submissionId)}待处理
                  {:else}—{/if}
                </td>
              </tr>
            {:else}
              <tr><td colspan="9">无匹配的债权记录。</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if objectionTarget}
        <form class="form" onsubmit={sendObjection}>
          <h3>{objectionTarget.submissionId === ownSubmissionId ? "本人复核异议" : "他户债权异议"} · {objectionTarget.creditorName}</h3>
          <label>书面理由<textarea rows="4" minlength="1" maxlength="4000" required bind:value={grounds}></textarea></label>
          <label>请求确认金额（选填）<input type="number" min="0" step="0.01" bind:value={requestedAmount} /></label>
          <div class="toolbar">
            <button type="submit" class="primary" disabled={writeBlocked || writeBusy || !grounds.trim()}>提交异议</button>
            <button type="button" disabled={writeBusy} onclick={() => { objectionTarget = null; objectionError = ""; }}>取消</button>
          </div>
          {#if writeBlocked}<small>请先完成安全验证。</small>{/if}
        </form>
      {/if}
      {#if objectionError}<p class="error" role="alert">{objectionError}</p>{/if}
      {#if objectionNote}<p role="status">{objectionNote}</p>{/if}

      <h3>已公示的职工债权调查清单（破产法第 48 条）</h3>
      {#if schedule.employeeClaims.entries.length}
        <p>工资 {amount(schedule.employeeClaims.totalWage)} 元 · 补偿 {amount(schedule.employeeClaims.totalCompensation)} 元 · 合计 {amount(schedule.employeeClaims.totalAmount)} 元</p>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (键盘用户可滚动职工债权清单) -->
        <div class="table-scroll" role="region" aria-label="职工债权调查清单" tabindex="0">
          <table aria-label="职工债权调查清单">
            <thead><tr><th>职工</th><th>工资</th><th>补偿</th><th>合计</th><th>公示状态</th></tr></thead>
            <tbody>
              {#each schedule.employeeClaims.entries as entry (entry.id)}
                <tr>
                  <td>{entry.employeeName}{#if entry.identityHint}<small>{entry.identityHint}</small>{/if}</td>
                  <td class="num">{amount(entry.wageAmount)}</td><td class="num">{amount(entry.compensationAmount)}</td>
                  <td class="num">{amount(entry.totalAmount)}</td><td>{EMPLOYEE_CLAIM_PUBLICITY_LABELS[entry.publicityStatus]}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <p class="muted">暂无已公示职工债权。</p>
      {/if}
    {:else if !scheduleBusy}
      <button type="button" onclick={() => void loadSchedule()}>读取债权表</button>
    {/if}

    <h3>异议与管理人复核</h3>
    {#each objections as objection (objection.id)}
      <article class="reply">
        <strong><code>{objection.receiptNo ?? claimObjectionReceiptNo(objection.id)}</code> · {objection.submittedByMe ? "本人提出" : "针对本户"} · {CLAIM_OBJECTION_STATUS_LABELS[objection.status]}</strong>
        <small>关联申报 {claimReceiptNo(objection.targetSubmissionId, objection.targetSubmissionId !== ownSubmissionId)} · {formatClaimPortalTime(objection.createdAt)}</small>
        {#if objection.grounds}<p>异议书面理由 · {objection.grounds}</p>{/if}
        {#if objection.requestedAmount !== null}<p>争议请求金额 {amount(objection.requestedAmount)} 元</p>{/if}
        {#if objection.managerReply}<p>管理人回复 · {objection.managerReply}</p>{/if}
        {#if objection.lawsuitCaseNo}<p>关联诉讼案号 · {objection.lawsuitCaseNo}</p>{/if}
      </article>
    {:else}
      <p class="muted">暂无与你有关的异议。</p>
    {/each}
  </div>
</details>

<section class="panel content" aria-labelledby="payout-account-title">
  <h2 id="payout-account-title">收款银行账户确认</h2>
  {#if payoutAccount}
    <dl class="payout">
      <div><dt>户名</dt><dd>{payoutAccount.accountName}</dd></div>
      <div><dt>开户行</dt><dd>{payoutAccount.bankName}</dd></div>
      <div><dt>银行账号</dt><dd>{payoutAccount.accountNumberHint}</dd></div>
      {#if payoutAccount.bankCode}<div><dt>联行号</dt><dd>{payoutAccount.bankCode}</dd></div>{/if}
      <div><dt>确认时间（北京时间）</dt><dd>{formatClaimPortalTime(payoutAccount.confirmedAt)}</dd></div>
    </dl>
  {/if}
  {#if editPayout}
    <form class="form" onsubmit={savePayout}>
      <label>户名<input required maxlength="256" bind:value={accountName} /></label>
      <label>开户行（含支行）<input required maxlength="256" bind:value={bankName} /></label>
      <label>银行账号<input required inputmode="numeric" autocomplete="off" maxlength="48" title="请输入 5 至 32 位数字银行账号" bind:value={accountNumber} /></label>
      <label>联行号（选填）<input inputmode="numeric" pattern={"[0-9]{12}"} maxlength="12" placeholder="12位数字联行号（选填）" title="请填写 12 位数字支付系统行号（联行号），或留空" bind:value={bankCode} /></label>
      <div class="toolbar">
        <button type="submit" class="primary" disabled={writeBlocked || writeBusy}>确认收款账户</button>
        <button type="button" disabled={writeBusy} onclick={() => { editPayout = false; accountNumber = ""; }}>取消</button>
      </div>
      {#if writeBlocked}<small>请先完成安全验证。</small>{/if}
      {#if payoutError}<p class="error" role="alert">{payoutError}</p>{/if}
    </form>
  {:else}
    <button type="button" onclick={startPayoutEdit}>{payoutAccount ? "更新收款账户" : "登记收款账户"}</button>
  {/if}
  <p class="muted">未登记收款账户的，后续分配款将依法提存。</p>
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
