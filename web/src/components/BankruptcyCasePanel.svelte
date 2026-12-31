<script module lang="ts">
  import { isReorgLiquidationConversion, type ProcedureConversion } from "../lib/bankruptcy-case";
  import { bankruptcyCaseZh, type BankruptcyCaseMessages } from "../lib/i18n/bankruptcy-case.zh";
  import { caseMoney } from "../lib/i18n/case-money";

  export { reorgConversionHistory };
</script>

<script lang="ts">
  import { browserCaseZone, calendarConfirmation, caseZone, filingCutoff, legacyZone } from "../lib/case-calendar";
  import { localTimestamp } from "../lib/local-time";
  import { claimLabels, localizedClaimIdentityHint } from "../lib/i18n/claim-labels";
  import { localeTag } from "../lib/i18n/locale";
  import { bankruptcyCaseCatalog } from "../lib/i18n/bankruptcy-case";
  import { untrack } from "svelte";
  import {
    listCourtRulings,
    listEmployeeClaims,
    liquidationConversionRuling,
    loadBankruptcyCase,
    publishedCalendarDates,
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
  import { getConnectionState, getCurrentWorkspace } from "../lib/workspace-store.svelte";

  const recordCopy = $derived($bankruptcyCaseCatalog.messages);
  const language = $derived($bankruptcyCaseCatalog.language);
  const labels = $derived(claimLabels[language]);

  let { canEdit, expanded = false, section = "all", defaultRuling = "acceptance", onupdated }: {
    canEdit: boolean;
    expanded?: boolean;
    section?: "all" | "case" | "employees" | "rulings";
    defaultRuling?: CourtRulingType;
    onupdated?: () => void;
  } = $props();
  let caseRecord = $state<BankruptcyCase | null>(null);
  const zones = $derived([...new Set([legacyZone, browserCaseZone(), "UTC", ...Intl.supportedValuesOf("timeZone"),
    ...(caseRecord?.paper_zone ? [caseRecord.paper_zone] : [])])].sort());
  const money = $derived(caseMoney(language, caseRecord?.currency_code));
  let employees = $state<EmployeeClaim[]>([]);
  let rulings = $state<CourtRuling[]>([]);
  let ready = $state(false);
  let busy = $state(false);
  let error = $state("");
  let isOpen = $state(untrack(() => expanded));
  let prevExpanded = untrack(() => expanded);
  const connectionState = $derived(getConnectionState());
  const workspaceDb = $derived(getCurrentWorkspace()?.dbName ?? "");
  let loadedForDb = $state("");
  let syncNotice = $state("");
  let caseDraft = $state<BankruptcyCaseInput | null>(null);
  let convertedAt = $state("");
  let conversionRulingNo = $state("");
  let employeeDraft = $state<{ id?: string; data: EmployeeClaimInput } | null>(null);
  let rulingDraft = $state<{ id?: string; data: CourtRulingInput } | null>(null);

  const textFields = $derived([
    ["case_name", recordCopy.caseName],
    ["case_number", recordCopy.caseNumber],
    ["court_name", recordCopy.court],
    ["debtor_name", recordCopy.debtor],
    ["administrator_name", recordCopy.administrator],
  ] as const);
  const dateFields = $derived([
    ["acceptance_date", recordCopy.acceptanceDate],
    ["filing_deadline", recordCopy.filingDeadline],
    ["first_meeting_date", recordCopy.firstMeeting],
    ["claims_table_published_date", recordCopy.lastSchedule],
    ["reorg_order_date", recordCopy.reorganizationDate],
    ["reorg_plan_deadline", recordCopy.planDeadline],
    ["bankruptcy_declared_at", recordCopy.bankruptcyDate],
    ["last_distribution_notice_date", recordCopy.finalDistribution],
  ] as const);

  async function load() {
    const targetDb = workspaceDb;
    const conn = getSurreal();
    const [nextCase, nextEmployees, nextRulings] = await Promise.all([
      loadBankruptcyCase(conn),
      listEmployeeClaims(conn),
      listCourtRulings(conn),
    ]);
    if (workspaceDb !== targetDb) return;
    caseRecord = nextCase;
    employees = nextEmployees;
    rulings = nextRulings;
    ready = true;
    loadedForDb = targetDb;
  }

  $effect(() => {
    if (expanded !== prevExpanded) {
      prevExpanded = expanded;
      if (expanded) isOpen = true;
    }
  });

  $effect(() => {
    const db = workspaceDb;
    untrack(() => {
      if (loadedForDb && loadedForDb !== db) {
        ready = false;
        loadedForDb = "";
        error = "";
      }
    });
  });

  $effect(() => {
    const open = isOpen;
    const db = workspaceDb;
    const connected = connectionState === "open";
    if (!open || !db || !connected) return;
    // 用 untrack 读取 loadedForDb/busy，避免请求失败后因 busy 切换造成死循环重试；
    // 断连恢复（connected 从 false -> true）或切库时自动重新触发，失败时保留一次 500ms 自动重试。
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    untrack(() => {
      if (loadedForDb === db || busy) return;
      void run(load, recordCopy.loadFailed).then(() => {
        if (cancelled || workspaceDb !== db || loadedForDb === db) return;
        retryTimer = setTimeout(() => {
          if (cancelled || workspaceDb !== db || loadedForDb === db || connectionState !== "open" || !isOpen) return;
          void run(load, recordCopy.loadFailed);
        }, 500);
      });
    });
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  });

  async function run(operation: () => Promise<void>, failure: string) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await operation();
    } catch (cause) {
      error = language === "zh" && cause instanceof Error && /^(请|案件主档|未能|改选程序)/u.test(cause.message) ? cause.message : failure;
    } finally {
      busy = false;
    }
  }

  function startCase() {
    caseDraft = caseRecord ? { ...caseRecord, supplement_fee_standard: caseRecord.supplement_fee_standard ?? "" }
      : { case_name: "", paper_zone: browserCaseZone(), procedure_type: "liquidation", require_partner_approval: false };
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
      const conn = getSurreal();
      const zone = draft.paper_zone ? caseZone(draft.paper_zone) : undefined;
      const confirmed = zone && zone !== caseRecord?.paper_zone
        ? calendarConfirmation(caseRecord?.paper_zone, zone, await publishedCalendarDates(conn)) : undefined;
      if (confirmed) {
        const { previous, zone: next, notices } = confirmed;
        const days = new Set(notices.map(item => item.deadline));
        if (caseRecord?.filing_deadline) days.add(caseRecord.filing_deadline);
        if (draft.filing_deadline) days.add(draft.filing_deadline);
        const shifts = [...days].sort().map(day => {
          const delta = filingCutoff(day, next) - filingCutoff(day, previous);
          const impact = delta === 0 ? recordCopy.sameInstant : (delta < 0 ? recordCopy.earlier : recordCopy.later);
          return day + " · " + impact + (delta ? " " + Math.abs(delta) / 60000 + " " + recordCopy.zoneMinutes : "");
        });
        if (!window.confirm([recordCopy.zoneWarning, previous + " → " + next, ...shifts, recordCopy.zoneAudit].join("\n"))) return;
      }
      await saveBankruptcyCase(conn, draft, { confirmed, expectedUpdatedAt: caseRecord?.updated_at, convertedAt, conversionRulingNo });
      caseDraft = null;
      await load();
      onupdated?.();
    }, recordCopy.caseSaveFailed);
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
    }, recordCopy.employeeSaveFailed);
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
      syncNotice = `${recordCopy.syncedPrefix}${count}${recordCopy.syncedSuffix}`;
      await load();
      onupdated?.();
    }, recordCopy.syncFailed);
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
    }, recordCopy.rulingSaveFailed);
  }
</script>

{#snippet reorgConversionHistory(conversions: readonly ProcedureConversion[], recordCopy: BankruptcyCaseMessages = bankruptcyCaseZh, money: ReturnType<typeof caseMoney> = caseMoney("zh"))}
  {@const history = conversions.filter(isReorgLiquidationConversion)}
  {#if history.length}
    <section class="section snapshot" aria-label="{recordCopy.conversionHistory}">
      <h3>{recordCopy.conversionHistory}</h3>
      {#each history as conversion}
        {@const snapshot = conversion.reorg_snapshot}
        <details>
          <summary>{conversion.converted_at} · {recordCopy.procedures[conversion.from]}{recordCopy.converted}{conversion.ruling_number ? ` · ${conversion.ruling_number}` : ""}</summary>
          {#if snapshot}
            <div class="snapshot-content">
              <p>{recordCopy.frozenAt} <time datetime={snapshot.captured_at}>{localTimestamp(snapshot.captured_at)}</time></p>
              <div>
                <h4>{recordCopy.rosterVoting}</h4>
                <ul>
                  {#each snapshot.group_summaries.groups as group (group.group)}
                    <li>{recordCopy.votingGroups[group.group]} · {group.creditor_count} {recordCopy.groupCount}{group.total_amount.toFixed(4)} {money.unit}</li>
                  {/each}
                  <li>{recordCopy.publishedClaims} {snapshot.group_summaries.publicized_employee_claim_count} {recordCopy.claimCount} {money.format(snapshot.group_summaries.publicized_employee_claim_amount)}</li>
                </ul>
              </div>
              <div>
                <h4>{recordCopy.employeeResolution}</h4>
                <ul>
                  {#each snapshot.offline_employee_votes as vote}
                    <li>{vote.meeting_title}{vote.poll_id ? `${recordCopy.agendaItems}${vote.poll_id}` : ""} · {vote.reference ?? recordCopy.unrecordedReference}
                      {recordCopy.approved} {vote.approveCount ?? "—"} {recordCopy.voters} {money.format(vote.approveAmount)}
                      {recordCopy.otherVotes} {vote.nonApproveCount ?? "—"} {recordCopy.voters} {money.format(vote.nonApproveAmount)}</li>
                  {:else}<li>{recordCopy.noEmployeeVotes}</li>{/each}
                </ul>
              </div>
              <div>
                <h4>{recordCopy.heldMeetings}</h4>
                <ul>
                  {#each snapshot.meetings_summary as meeting}
                    <li>{meeting.title} {recordCopy.planned} {localTimestamp(meeting.scheduled_at)} · {meeting.status === "closed" ? recordCopy.closed : recordCopy.notClosed}
                      {meeting.ended_at ? `${recordCopy.ended}${localTimestamp(meeting.ended_at)}` : ""}</li>
                  {:else}<li>{recordCopy.noMeetings}</li>{/each}
                </ul>
              </div>
              <div>
                <h4>{recordCopy.conversionDeposits}</h4>
                <p>{snapshot.investor_deposits.count} {recordCopy.deposits} {money.format(snapshot.investor_deposits.total_amount)} {recordCopy.forfeited} {money.format(snapshot.investor_deposits.forfeited_amount)}</p>
                <p>{Object.entries(snapshot.investor_deposits.status_counts).map(([status, count]) =>
                  `${recordCopy.investorStatuses[status as keyof typeof recordCopy.investorStatuses]} ${count}${recordCopy.investorsSuffix}`).join(" · ")}</p>
                {#if snapshot.investor_deposits.entries.length}
                  <div class="table-scroll">
                    <table aria-label="{recordCopy.conversionDeposits}">
                      <thead><tr><th>{recordCopy.investor}</th><th>{recordCopy.performance}</th><th>{recordCopy.deposit}</th><th>{recordCopy.disposition}</th><th>{recordCopy.disposedAmount}</th><th>{recordCopy.linkedAsset}</th><th>{recordCopy.basis}</th></tr></thead>
                      <tbody>
                        {#each snapshot.investor_deposits.entries as row}
                          <tr><td>{row.investor_name}</td><td>{recordCopy.investorStatuses[row.status]}</td><td>{money.format(row.deposit_amount)}</td>
                            <td>{recordCopy.depositDispositions[row.deposit_disposition]}</td><td>{money.format(row.deposit_disposition_amount)}</td>
                            <td>{row.linked_estate_asset_id ?? "—"}</td><td>{row.deposit_disposition_note ?? "—"}</td></tr>
                        {/each}
                      </tbody>
                    </table>
                  </div>
                {/if}
              </div>
            </div>
          {:else}
            <p class="snapshot-content">{recordCopy.noSnapshot}</p>
          {/if}
        </details>
      {/each}
    </section>
  {/if}
{/snippet}

<details class="case" open={isOpen} ontoggle={(event) => {
  isOpen = event.currentTarget.open;
}}>
  <summary>{section === "case" ? recordCopy.caseRecord : section === "employees" ? recordCopy.employeePublicity
    : section === "rulings" ? recordCopy.courtRulings : recordCopy.title}</summary>
  <div class="content">
    <div class="toolbar">
      <button type="button" disabled={busy} onclick={() => void run(load, recordCopy.loadFailed)}>{recordCopy.refresh}</button>
      {#if busy}<span role="status">{recordCopy.working}</span>{/if}
    </div>
    {#if error}<p role="alert" class="error">{error}</p>{/if}
    {#if ready}
      {#if section === "case" || section === "all"}
      <section class="section">
        <div class="toolbar"><h3>{recordCopy.caseRecord}</h3>{#if canEdit && !caseDraft}<button type="button" disabled={busy} onclick={startCase}>{caseRecord ? recordCopy.editCase : recordCopy.newCase}</button>{/if}</div>
        {#if caseDraft}
          <form class="form" onsubmit={saveCase}>
            {#each textFields as [key, label] (key)}
              <label>{label}<input required={key === "case_name"} maxlength="256" bind:value={caseDraft[key]} /></label>
            {/each}
            <label>{recordCopy.caseZone}
              <select required={!caseRecord || !!caseRecord.paper_zone} bind:value={caseDraft.paper_zone}>
                {#if caseRecord && !caseRecord.paper_zone}<option value={undefined}>{recordCopy.legacyZone}</option>{/if}
                {#each zones as zone (zone)}<option value={zone}>{zone}</option>{/each}
              </select>
            </label>
            <label>{recordCopy.procedure}<select bind:value={caseDraft.procedure_type}>
              {#each Object.entries(recordCopy.procedures) as [key, label] (key)}
                {#if key !== "liquidation" || !caseRecord || !liquidationConversionRuling(caseRecord.procedure_type)}
                  <option value={key}>{label}</option>
                {/if}
              {/each}
            </select></label>
            {#each dateFields as [key, label] (key)}
              <label>{label}<input type="date" bind:value={caseDraft[key]} /></label>
            {/each}
            <label>{money.label(recordCopy.remunerationInput)}<input type="number" min="0" step="0.01" bind:value={caseDraft.court_approved_remuneration} /></label>
            <label class="wide">{recordCopy.lateFee}<textarea rows="2" maxlength="500" bind:value={caseDraft.supplement_fee_standard}></textarea></label>
            <label class="choice"><input type="checkbox" bind:checked={caseDraft.require_partner_approval} />{recordCopy.requireReview}</label>
            {#if caseRecord && caseRecord.procedure_type !== caseDraft.procedure_type}
              <label>{recordCopy.conversionDate}<input type="date" required bind:value={convertedAt} /></label>
              <label>{recordCopy.conversionNumber}<input maxlength="256" bind:value={conversionRulingNo} /></label>
            {/if}
            <div class="toolbar"><button type="submit" disabled={busy}>{recordCopy.saveCase}</button><button type="button" disabled={busy} onclick={() => { caseDraft = null; }}>{recordCopy.cancel}</button></div>
          </form>
        {:else if caseRecord}
          <dl class="facts">
            {#each textFields as [key, label] (key)}<div><dt>{label}</dt><dd>{caseRecord[key] || "—"}</dd></div>{/each}
            <div><dt>{recordCopy.caseZone}</dt><dd>{caseRecord.paper_zone ?? recordCopy.legacyZone}</dd></div>
            <div><dt>{recordCopy.procedure}</dt><dd>{recordCopy.procedures[caseRecord.procedure_type]}</dd></div>
            <div><dt>{recordCopy.reviewRequired}</dt><dd>{caseRecord.require_partner_approval ? recordCopy.enabled : recordCopy.disabled}</dd></div>
            {#each dateFields as [key, label] (key)}<div><dt>{label}</dt><dd>{caseRecord[key] || "—"}</dd></div>{/each}
            <div><dt>{recordCopy.remuneration}</dt><dd>{caseRecord.court_approved_remuneration == null ? recordCopy.missing : money.format(caseRecord.court_approved_remuneration)}</dd></div>
            <div class="wide"><dt>{recordCopy.lateFee}</dt><dd>{caseRecord.supplement_fee_standard || recordCopy.missing}</dd></div>
          </dl>
        {:else}
          <p class="empty">{recordCopy.emptyCase}</p>
        {/if}
        {#if caseRecord?.procedure_conversions?.length}
          <ul>
            {#each caseRecord.procedure_conversions as conversion}
              <li>{conversion.converted_at} · {recordCopy.procedures[conversion.from]} → {recordCopy.procedures[conversion.to]}{conversion.ruling_number ? ` · ${conversion.ruling_number}` : ""}</li>
            {/each}
          </ul>
          {@render reorgConversionHistory(caseRecord.procedure_conversions, recordCopy, money)}
        {/if}
      </section>
      {/if}

      {#if section === "employees" || section === "all"}
      <section class="section">
        <div class="toolbar">
          <h3>{recordCopy.employeeClaimsArticle}</h3>
          {#if canEdit && !employeeDraft}
            <button type="button" disabled={busy} onclick={() => startEmployee()}>{recordCopy.newEmployeeClaim}</button>
            <button type="button" disabled={busy || !employees.length} onclick={syncEmployees}>{recordCopy.syncRoster}</button>
          {/if}
        </div>
        {#if syncNotice}<p role="status">{syncNotice}</p>{/if}
        {#if employeeDraft}
          <form class="form" onsubmit={saveEmployee}>
            <label>{recordCopy.employeeName}<input required maxlength="256" bind:value={employeeDraft.data.employee_name} /></label>
            <label>{recordCopy.employeeId}<input maxlength="128" autocomplete="off" bind:value={employeeDraft.data.identity_code} placeholder={employeeDraft.id ? recordCopy.keepId : ""} /></label>
            <label>{money.label(recordCopy.wages)}<input type="number" min="0" step="0.01" required bind:value={employeeDraft.data.wage_amount} /></label>
            <label>{money.label(recordCopy.compensation)}<input type="number" min="0" step="0.01" required bind:value={employeeDraft.data.compensation_amount} /></label>
            <label>{recordCopy.status}<select bind:value={employeeDraft.data.publicity_status}>
              {#each Object.entries(labels.employee) as [key, label] (key)}<option value={key}>{label}</option>{/each}
            </select></label>
            <label>{recordCopy.adminNote}<input maxlength="1000" bind:value={employeeDraft.data.note} /></label>
            <label>{recordCopy.payee}<input maxlength="256" bind:value={employeeDraft.data.account_name} /></label>
            <label>{recordCopy.bank}<input maxlength="256" bind:value={employeeDraft.data.bank_name} /></label>
            <label>{recordCopy.account}<input inputmode="numeric" autocomplete="off" maxlength="32" title="{recordCopy.accountHint}" bind:value={employeeDraft.data.account_number} /></label>
            <label>{recordCopy.bankCode}<input inputmode="numeric" pattern={"[0-9]{12}"} maxlength="12" placeholder="{recordCopy.bankCodePlaceholder}" title="{recordCopy.bankCodeHint}" bind:value={employeeDraft.data.bank_code} /></label>
            <div class="toolbar"><button type="submit" disabled={busy}>{recordCopy.saveEmployee}</button><button type="button" disabled={busy} onclick={() => { employeeDraft = null; }}>{recordCopy.cancel}</button></div>
          </form>
        {/if}
        {#if employees.length}
          <div class="table-scroll">
            <table aria-label="{recordCopy.employeeClaims}">
              <thead><tr><th>{recordCopy.employee}</th><th>{money.label(recordCopy.wages)}</th><th>{money.label(recordCopy.compensation)}</th><th>{money.label(recordCopy.total)}</th><th>{recordCopy.status}</th>{#if canEdit}<th>{recordCopy.actions}</th>{/if}</tr></thead>
              <tbody>
                {#each employees as row (String(row.id))}
                  <tr>
                    <td>{row.employee_name} <small>{localizedClaimIdentityHint(language, row.identity_code) ?? ""}</small></td>
                    <td>{money.format(row.wage_amount)}</td><td>{money.format(row.compensation_amount)}</td>
                    <td>{money.format(row.total_amount)}</td><td>{labels.employee[row.publicity_status]}</td>
                    {#if canEdit}<td><button type="button" disabled={busy} onclick={() => startEmployee(row)}>{recordCopy.edit}</button></td>{/if}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <p class="empty">{recordCopy.emptyEmployees}</p>
        {/if}
      </section>
      {/if}

      {#if section === "rulings" || section === "all"}
      <section class="section">
        <div class="toolbar"><h3>{recordCopy.courtRulings}</h3>{#if canEdit && !rulingDraft}<button type="button" disabled={busy} onclick={() => startRuling()}>{recordCopy.newRuling}</button>{/if}</div>
        {#if rulingDraft}
          <form class="form" onsubmit={saveRuling}>
            <label>{recordCopy.rulingType}<select bind:value={rulingDraft.data.ruling_type} disabled={rulingDraft.data.ruling_type === "claims_confirmation"}>
              {#each Object.entries(recordCopy.rulings) as [key, label] (key)}
                {#if !["claims_confirmation", "reorg_to_liquidation", "conciliation_to_liquidation"].includes(key) || rulingDraft.data.ruling_type === key}
                  <option value={key}>{label}</option>
                {/if}
              {/each}
            </select></label>
            <label>{recordCopy.rulingNumber}<input required maxlength="256" bind:value={rulingDraft.data.ruling_number} /></label>
            <label>{recordCopy.rulingDate}<input required type="date" bind:value={rulingDraft.data.ruled_at} /></label>
            <label>{recordCopy.summary}<textarea rows="2" maxlength="4000" bind:value={rulingDraft.data.summary}></textarea></label>
            <div class="toolbar"><button type="submit" disabled={busy}>{recordCopy.saveRuling}</button><button type="button" disabled={busy} onclick={() => { rulingDraft = null; }}>{recordCopy.cancel}</button></div>
          </form>
        {/if}
        {#each rulings as row (String(row.id))}
          <article class="ruling">
            <div class="toolbar">
              <strong>{recordCopy.rulings[row.ruling_type]} · {row.ruling_number}</strong>
              <time datetime={row.ruled_at}>{row.ruled_at}</time>
              {#if row.submission_ids?.length}<span>{recordCopy.confirmed} {row.submission_ids.length} {recordCopy.filingCount}</span>{/if}
              {#if canEdit}<button type="button" disabled={busy} onclick={() => startRuling(row)}>{recordCopy.edit}</button>{/if}
            </div>
            {#if row.summary}<p>{row.summary}</p>{/if}
          </article>
        {:else}
          <p class="empty">{recordCopy.emptyRulings}</p>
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
