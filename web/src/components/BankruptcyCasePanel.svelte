<script module lang="ts">
  import { formatBeijingTime } from "@surreal-ck/shared/date-format";
  import { REORG_VOTING_GROUP_LABELS } from "@surreal-ck/shared/roster-polls";
  import { CASE_PROCEDURE_LABELS, isReorgLiquidationConversion, type ProcedureConversion } from "../lib/bankruptcy-case";
  import { REORG_DEPOSIT_DISPOSITIONS, REORG_INVESTOR_STATUSES } from "../lib/reorg-execution";

  export { reorgConversionHistory };
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { claimIdentityHint, EMPLOYEE_CLAIM_PUBLICITY_LABELS } from "@surreal-ck/shared/claims-portal";
  import {
    COURT_RULING_LABELS,
    listCourtRulings,
    listEmployeeClaims,
    liquidationConversionRuling,
    loadBankruptcyCase,
    saveBankruptcyCase,
    saveCourtRuling,
    saveEmployeeClaim,
    syncEmployeeClaimsToRoster,
    type BankruptcyCase,
    type BankruptcyCaseInput,
    type CourtRuling,
    type CourtRulingInput,
    type CourtRulingType,
    type EmployeeClaim,
    type EmployeeClaimInput,
  } from "../lib/bankruptcy-case";
  import { getSurreal } from "../lib/surreal";
  import { ensureClaimsWorkbook } from "../lib/claims-excel-import";
  import { getCurrentWorkspace } from "../lib/workspace-store.svelte";

  let { canEdit, expanded = false, section = "all", defaultRuling = "acceptance", onupdated }: {
    canEdit: boolean;
    expanded?: boolean;
    section?: "all" | "case" | "employees" | "rulings";
    defaultRuling?: CourtRulingType;
    onupdated?: () => void;
  } = $props();
  let caseRecord = $state<BankruptcyCase | null>(null);
  let employees = $state<EmployeeClaim[]>([]);
  let rulings = $state<CourtRuling[]>([]);
  let ready = $state(false);
  let busy = $state(false);
  let error = $state("");
  let syncNotice = $state("");
  let caseDraft = $state<BankruptcyCaseInput | null>(null);
  let convertedAt = $state("");
  let conversionRulingNo = $state("");
  let employeeDraft = $state<{ id?: string; data: EmployeeClaimInput } | null>(null);
  let rulingDraft = $state<{ id?: string; data: CourtRulingInput } | null>(null);

  const textFields = [
    ["case_name", "案件名称"],
    ["case_number", "案号"],
    ["court_name", "受理法院"],
    ["debtor_name", "债务人"],
    ["administrator_name", "管理人"],
  ] as const;
  const dateFields = [
    ["acceptance_date", "裁定受理日"],
    ["filing_deadline", "申报截止日"],
    ["first_meeting_date", "第一次债权人会议日期"],
    ["claims_table_published_date", "最近债权表公布日"],
    ["reorg_order_date", "裁定重整日"],
    ["reorg_plan_deadline", "重整计划提交期限"],
    ["bankruptcy_declared_at", "宣告破产日"],
    ["last_distribution_notice_date", "最后分配公告日"],
  ] as const;

  async function load() {
    const conn = getSurreal();
    [caseRecord, employees, rulings] = await Promise.all([loadBankruptcyCase(conn), listEmployeeClaims(conn), listCourtRulings(conn)]);
    ready = true;
  }

  onMount(() => { if (expanded) void run(load, "案件资料暂时无法读取"); });

  async function run(operation: () => Promise<void>, failure: string) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await operation();
    } catch (cause) {
      error = cause instanceof Error && /^(请|案件主档|未能|改选程序)/u.test(cause.message) ? cause.message : failure;
    } finally {
      busy = false;
    }
  }

  function startCase() {
    caseDraft = caseRecord ? { ...caseRecord, supplement_fee_standard: caseRecord.supplement_fee_standard ?? "" }
      : { case_name: "", procedure_type: "liquidation", require_partner_approval: false };
    convertedAt = "";
    conversionRulingNo = "";
  }

  function startEmployee(row?: EmployeeClaim) {
    employeeDraft = row ? {
      id: String(row.id),
      data: {
        employee_name: row.employee_name,
        wage_amount: row.wage_amount,
        compensation_amount: row.compensation_amount,
        publicity_status: row.publicity_status,
        note: row.note,
        account_name: row.account_name,
        bank_name: row.bank_name,
        account_number: row.account_number,
        bank_code: row.bank_code,
      },
    } : { data: { employee_name: "", wage_amount: 0, compensation_amount: 0, publicity_status: "draft" } };
  }

  function startRuling(row?: CourtRuling) {
    rulingDraft = row ? { id: String(row.id), data: { ...row, submission_ids: undefined } }
      : { data: { ruling_type: defaultRuling, ruling_number: "", ruled_at: "" } };
  }

  function saveCase(event: SubmitEvent) {
    event.preventDefault();
    const draft = caseDraft;
    if (!draft || !canEdit) return;
    void run(async () => {
      await saveBankruptcyCase(getSurreal(), draft, { expectedUpdatedAt: caseRecord?.updated_at, convertedAt, conversionRulingNo });
      caseDraft = null;
      await load();
      onupdated?.();
    }, "案件主档保存失败，请刷新后重试");
  }

  function saveEmployee(event: SubmitEvent) {
    event.preventDefault();
    const draft = employeeDraft;
    if (!draft || !canEdit) return;
    void run(async () => {
      await saveEmployeeClaim(getSurreal(), { ...draft.data, identity_code: draft.data.identity_code?.trim() || undefined }, draft.id);
      employeeDraft = null;
      await load();
      onupdated?.();
    }, "职工债权保存失败，请核对填写内容");
  }

  function syncEmployees() {
    if (!canEdit) return;
    const slug = getCurrentWorkspace()?.slug;
    if (!slug) return;
    syncNotice = "";
    void run(async () => {
      const conn = getSurreal();
      if (employees.some((row) => row.publicity_status === "publicized" || row.publicity_status === "confirmed")) {
        await ensureClaimsWorkbook(slug);
      }
      const count = await syncEmployeeClaimsToRoster(conn);
      syncNotice = `已同步 ${count} 笔职工债权至《债权人名册》`;
      await load();
      onupdated?.();
    }, "未能同步职工债权，请核对名册和收款信息");
  }

  function saveRuling(event: SubmitEvent) {
    event.preventDefault();
    const draft = rulingDraft;
    if (!draft || !canEdit) return;
    void run(async () => {
      await saveCourtRuling(getSurreal(), draft.data, draft.id);
      rulingDraft = null;
      await load();
      onupdated?.();
    }, "法院裁定保存失败，请核对填写内容");
  }
</script>

{#snippet reorgConversionHistory(conversions: readonly ProcedureConversion[])}
  {@const history = conversions.filter(isReorgLiquidationConversion)}
  {#if history.length}
    <section class="section snapshot" aria-label="重整程序历史表决与转换快照">
      <h3>重整程序历史表决与转换快照</h3>
      {#each history as conversion}
        {@const snapshot = conversion.reorg_snapshot}
        <details>
          <summary>{conversion.converted_at} · {CASE_PROCEDURE_LABELS[conversion.from]}转清算{conversion.ruling_number ? ` · ${conversion.ruling_number}` : ""}</summary>
          {#if snapshot}
            <div class="snapshot-content">
              <p>冻结时间 <time datetime={snapshot.captured_at}>{formatBeijingTime(snapshot.captured_at)}（北京时间）</time></p>
              <div>
                <h4>名册表决组与职工债权</h4>
                <ul>
                  {#each snapshot.group_summaries.groups as group (group.group)}
                    <li>{REORG_VOTING_GROUP_LABELS[group.group]} · {group.creditor_count} 户 · ¥{group.total_amount.toFixed(4)}</li>
                  {/each}
                  <li>已公示职工债权 {snapshot.group_summaries.publicized_employee_claim_count} 笔 · ¥{snapshot.group_summaries.publicized_employee_claim_amount.toFixed(2)}</li>
                </ul>
              </div>
              <div>
                <h4>职代会决议</h4>
                <ul>
                  {#each snapshot.offline_employee_votes as vote}
                    <li>{vote.meeting_title}{vote.poll_id ? ` · 议题 ${vote.poll_id}` : ""} · {vote.reference ?? "未登记文号"}
                      · 同意 {vote.approveCount ?? "—"} 人 / ¥{vote.approveAmount?.toFixed(2) ?? "—"}
                      · 非同意 {vote.nonApproveCount ?? "—"} 人 / ¥{vote.nonApproveAmount?.toFixed(2) ?? "—"}</li>
                  {:else}<li>无已登记职工线下表决。</li>{/each}
                </ul>
              </div>
              <div>
                <h4>已开展或闭会的会议</h4>
                <ul>
                  {#each snapshot.meetings_summary as meeting}
                    <li>{meeting.title} · 计划 {formatBeijingTime(meeting.scheduled_at)} · {meeting.status === "closed" ? "已闭会" : "未闭会"}
                      {meeting.ended_at ? ` · 结束 ${formatBeijingTime(meeting.ended_at)}` : ""}</li>
                  {:else}<li>无会议记录。</li>{/each}
                </ul>
              </div>
              <div>
                <h4>转换时的投资人保证金</h4>
                <p>{snapshot.investor_deposits.count} 家 · 保证金 ¥{snapshot.investor_deposits.total_amount.toFixed(2)} · 已登记罚没 ¥{snapshot.investor_deposits.forfeited_amount.toFixed(2)}</p>
                <p>{Object.entries(snapshot.investor_deposits.status_counts).map(([status, count]) =>
                  `${REORG_INVESTOR_STATUSES[status as keyof typeof REORG_INVESTOR_STATUSES]} ${count} 家`).join(" · ")}</p>
                {#if snapshot.investor_deposits.entries.length}
                  <div class="table-scroll">
                    <table aria-label="转换时的投资人保证金">
                      <thead><tr><th>投资人</th><th>履约状态</th><th>保证金</th><th>处置方式</th><th>处置金额</th><th>关联破产财产</th><th>处置依据</th></tr></thead>
                      <tbody>
                        {#each snapshot.investor_deposits.entries as row}
                          <tr><td>{row.investor_name}</td><td>{REORG_INVESTOR_STATUSES[row.status]}</td><td>¥{row.deposit_amount.toFixed(2)}</td>
                            <td>{REORG_DEPOSIT_DISPOSITIONS[row.deposit_disposition]}</td><td>¥{row.deposit_disposition_amount.toFixed(2)}</td>
                            <td>{row.linked_estate_asset_id ?? "—"}</td><td>{row.deposit_disposition_note ?? "—"}</td></tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                {/if}
              </div>
            </div>
          {:else}
            <p class="snapshot-content">此次转换未保存重整快照。</p>
          {/if}
        </details>
      {/each}
    </section>
  {/if}
{/snippet}

<details class="case" open={expanded} ontoggle={(event) => {
  if (event.currentTarget.open && !ready) void run(load, "案件资料暂时无法读取");
}}>
  <summary>{section === "case" ? "案件主档" : section === "employees" ? "职工债权公示"
    : section === "rulings" ? "法院裁定" : "案件主档、职工债权与法院裁定"}</summary>
  <div class="content">
    <div class="toolbar">
      <button type="button" disabled={busy} onclick={() => void run(load, "案件资料暂时无法读取")}>刷新案件资料</button>
      {#if busy}<span role="status">处理中…</span>{/if}
    </div>
    {#if error}<p role="alert" class="error">{error}</p>{/if}
    {#if ready}
      {#if section === "case" || section === "all"}
      <section class="section">
        <div class="toolbar"><h3>案件主档</h3>{#if canEdit && !caseDraft}<button type="button" disabled={busy} onclick={startCase}>{caseRecord ? "编辑主档" : "建立主档"}</button>{/if}</div>
        {#if caseDraft}
          <form class="form" onsubmit={saveCase}>
            {#each textFields as [key, label] (key)}
              <label>{label}<input required={key === "case_name"} maxlength="256" bind:value={caseDraft[key]} /></label>
            {/each}
            <label>程序类型<select bind:value={caseDraft.procedure_type}>
              {#each Object.entries(CASE_PROCEDURE_LABELS) as [key, label] (key)}
                {#if key !== "liquidation" || !caseRecord || !liquidationConversionRuling(caseRecord.procedure_type)}
                  <option value={key}>{label}</option>
                {/if}
              {/each}
            </select></label>
            {#each dateFields as [key, label] (key)}
              <label>{label}<input type="date" bind:value={caseDraft[key]} /></label>
            {/each}
            <label>法院核定管理人报酬（元）<input type="number" min="0" step="0.01" bind:value={caseDraft.court_approved_remuneration} /></label>
            <label class="wide">逾期补充申报审查费标准（第 56 条）<textarea rows="2" maxlength="500" bind:value={caseDraft.supplement_fee_standard}></textarea></label>
            <label class="choice"><input type="checkbox" bind:checked={caseDraft.require_partner_approval} />债权审查结论须经另一名管理人负责人复核签发</label>
            {#if caseRecord && caseRecord.procedure_type !== caseDraft.procedure_type}
              <label>程序转换日期<input type="date" required bind:value={convertedAt} /></label>
              <label>转换裁定文号<input maxlength="256" bind:value={conversionRulingNo} /></label>
            {/if}
            <div class="toolbar"><button type="submit" disabled={busy}>保存主档</button><button type="button" disabled={busy} onclick={() => { caseDraft = null; }}>取消</button></div>
          </form>
        {:else if caseRecord}
          <dl class="facts">
            {#each textFields as [key, label] (key)}<div><dt>{label}</dt><dd>{caseRecord[key] || "—"}</dd></div>{/each}
            <div><dt>程序类型</dt><dd>{CASE_PROCEDURE_LABELS[caseRecord.procedure_type]}</dd></div>
            <div><dt>债权结论复核签发</dt><dd>{caseRecord.require_partner_approval ? "已启用" : "未启用"}</dd></div>
            {#each dateFields as [key, label] (key)}<div><dt>{label}</dt><dd>{caseRecord[key] || "—"}</dd></div>{/each}
            <div><dt>法院核定管理人报酬</dt><dd>{caseRecord.court_approved_remuneration?.toFixed(2) ?? "待登记"}</dd></div>
            <div class="wide"><dt>逾期补充申报审查费标准（第 56 条）</dt><dd>{caseRecord.supplement_fee_standard || "待登记"}</dd></div>
          </dl>
        {:else}
          <p>尚未建立案件主档。</p>
        {/if}
        {#if caseRecord?.procedure_conversions?.length}
          <ul>
            {#each caseRecord.procedure_conversions as conversion}
              <li>{conversion.converted_at} · {CASE_PROCEDURE_LABELS[conversion.from]} → {CASE_PROCEDURE_LABELS[conversion.to]}{conversion.ruling_number ? ` · ${conversion.ruling_number}` : ""}</li>
            {/each}
          </ul>
          {@render reorgConversionHistory(caseRecord.procedure_conversions)}
        {/if}
      </section>
      {/if}

      {#if section === "employees" || section === "all"}
      <section class="section">
        <div class="toolbar">
          <h3>职工债权调查清单（第 48 条）</h3>
          {#if canEdit && !employeeDraft}
            <button type="button" disabled={busy} onclick={() => startEmployee()}>新增职工债权</button>
            <button type="button" disabled={busy || !employees.length} onclick={syncEmployees}>同步至《债权人名册》</button>
          {/if}
        </div>
        {#if syncNotice}<p role="status">{syncNotice}</p>{/if}
        {#if employeeDraft}
          <form class="form" onsubmit={saveEmployee}>
            <label>职工姓名<input required maxlength="256" bind:value={employeeDraft.data.employee_name} /></label>
            <label>识别码（选填）<input maxlength="128" autocomplete="off" bind:value={employeeDraft.data.identity_code} placeholder={employeeDraft.id ? "留空保留已有识别码" : ""} /></label>
            <label>工资（元）<input type="number" min="0" step="0.01" required bind:value={employeeDraft.data.wage_amount} /></label>
            <label>补偿（元）<input type="number" min="0" step="0.01" required bind:value={employeeDraft.data.compensation_amount} /></label>
            <label>公示状态<select bind:value={employeeDraft.data.publicity_status}>
              {#each Object.entries(EMPLOYEE_CLAIM_PUBLICITY_LABELS) as [key, label] (key)}<option value={key}>{label}</option>{/each}
            </select></label>
            <label>管理人备注<input maxlength="1000" bind:value={employeeDraft.data.note} /></label>
            <label>收款户名（选填）<input maxlength="256" bind:value={employeeDraft.data.account_name} /></label>
            <label>开户行（选填）<input maxlength="256" bind:value={employeeDraft.data.bank_name} /></label>
            <label>银行账号（选填）<input inputmode="numeric" autocomplete="off" maxlength="32" title="请输入 5 至 32 位数字银行账号" bind:value={employeeDraft.data.account_number} /></label>
            <label>联行号（选填）<input inputmode="numeric" pattern={"[0-9]{12}"} maxlength="12" placeholder="12位数字联行号（选填）" title="请填写 12 位数字支付系统行号（联行号），或留空" bind:value={employeeDraft.data.bank_code} /></label>
            <div class="toolbar"><button type="submit" disabled={busy}>保存职工债权</button><button type="button" disabled={busy} onclick={() => { employeeDraft = null; }}>取消</button></div>
          </form>
        {/if}
        {#if employees.length}
          <div class="table-scroll">
            <table aria-label="职工债权调查清单">
              <thead><tr><th>职工</th><th>工资（元）</th><th>补偿（元）</th><th>合计（元）</th><th>公示状态</th>{#if canEdit}<th>操作</th>{/if}</tr></thead>
              <tbody>
                {#each employees as row (String(row.id))}
                  <tr>
                    <td>{row.employee_name} <small>{claimIdentityHint(row.identity_code) ?? ""}</small></td>
                    <td>{row.wage_amount.toFixed(2)}</td><td>{row.compensation_amount.toFixed(2)}</td>
                    <td>{row.total_amount.toFixed(2)}</td><td>{EMPLOYEE_CLAIM_PUBLICITY_LABELS[row.publicity_status]}</td>
                    {#if canEdit}<td><button type="button" disabled={busy} onclick={() => startEmployee(row)}>编辑</button></td>{/if}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p>尚无职工债权记录。</p>
        {/if}
      </section>
      {/if}

      {#if section === "rulings" || section === "all"}
      <section class="section">
        <div class="toolbar"><h3>法院裁定</h3>{#if canEdit && !rulingDraft}<button type="button" disabled={busy} onclick={() => startRuling()}>登记法院裁定</button>{/if}</div>
        {#if rulingDraft}
          <form class="form" onsubmit={saveRuling}>
            <label>裁定类型<select bind:value={rulingDraft.data.ruling_type} disabled={rulingDraft.data.ruling_type === "claims_confirmation"}>
              {#each Object.entries(COURT_RULING_LABELS) as [key, label] (key)}
                {#if !["claims_confirmation", "reorg_to_liquidation", "conciliation_to_liquidation"].includes(key) || rulingDraft.data.ruling_type === key}
                  <option value={key}>{label}</option>
                {/if}
              {/each}
            </select></label>
            <label>裁定文号<input required maxlength="256" bind:value={rulingDraft.data.ruling_number} /></label>
            <label>裁定日期<input required type="date" bind:value={rulingDraft.data.ruled_at} /></label>
            <label>裁定摘要<textarea rows="2" maxlength="4000" bind:value={rulingDraft.data.summary}></textarea></label>
            <div class="toolbar"><button type="submit" disabled={busy}>保存裁定</button><button type="button" disabled={busy} onclick={() => { rulingDraft = null; }}>取消</button></div>
          </form>
        {/if}
        {#each rulings as row (String(row.id))}
          <article class="ruling">
            <div class="toolbar">
              <strong>{COURT_RULING_LABELS[row.ruling_type]} · {row.ruling_number}</strong>
              <time datetime={row.ruled_at}>{row.ruled_at}</time>
              {#if row.submission_ids?.length}<span>确认 {row.submission_ids.length} 笔申报</span>{/if}
              {#if canEdit}<button type="button" disabled={busy} onclick={() => startRuling(row)}>编辑</button>{/if}
            </div>
            {#if row.summary}<p>{row.summary}</p>{/if}
          </article>
        {:else}
          <p>尚无法院裁定记录。</p>
        {/each}
      </section>
      {/if}
    {/if}
  </div>
</details>

<style>
  .case { border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  summary { display: list-item; width: 100%; box-sizing: border-box; padding: 14px 16px; font-weight: 650; cursor: pointer; }
  .content, .section { display: grid; gap: 10px; min-width: 0; }
  .content { padding: 0 16px 16px; }
  .case:not([open]) > .content { display: none; }
  .section, .ruling { padding-top: 10px; border-top: 1px solid var(--border); }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
  .facts, .form { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); gap: 10px; }
  .form .toolbar, .wide { grid-column: 1 / -1; }
  label { display: grid; gap: 4px; }
  .choice { display: flex; align-items: center; gap: 8px; }
  h3, dl, p { margin: 0; }
  h3 { font-size: var(--fs-md); }
  dd { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
  dt, small { color: var(--text-2); }
  button, input, select, textarea { border: 1px solid var(--border-dark); background: var(--surface-2); border-radius: var(--radius-control); color: inherit; font: inherit; padding: 6px 9px; min-width: 0; }
  button { cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: default; }
  .table-scroll { max-height: 22rem; overflow: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 6px 8px; text-align: left; border-bottom: 1px solid var(--border); }
  th { position: sticky; top: 0; background: var(--surface-2); }
  .error { color: var(--danger); }
  .ruling p { white-space: pre-wrap; overflow-wrap: anywhere; }
  .snapshot details { border: 1px solid var(--border); border-radius: var(--radius-control); }
  .snapshot-content { display: grid; gap: 8px; padding: 0 12px 12px; overflow-wrap: anywhere; }
  .snapshot-content h4 { margin: 0 0 4px; }
  .snapshot-content ul { margin: 0; padding-left: 20px; }
</style>
