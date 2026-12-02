<script lang="ts">
  import { onMount } from "svelte";
  import { BANKRUPTCY_DEADLINE_STATUS_LABELS, evaluateBankruptcyDeadlines } from "@surreal-ck/shared/bankruptcy-deadlines";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import BankruptcyCasePanel from "../../components/BankruptcyCasePanel.svelte";
  import ClaimsImportDialog from "../../components/ClaimsImportDialog.svelte";
  import ClaimsInterestDialog from "../../components/ClaimsInterestDialog.svelte";
  import ClaimsReconcileDialog from "../../components/ClaimsReconcileDialog.svelte";
  import ClaimsTokenDialog from "../../components/ClaimsTokenDialog.svelte";
  import DistributionExecutionPanel from "../../components/DistributionExecutionPanel.svelte";
  import EstateAssetsPanel from "../../components/EstateAssetsPanel.svelte";
  import ReorgExecutionPanel from "../../components/ReorgExecutionPanel.svelte";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { createBrowserNavigate } from "../../lib/browser-navigate";
  import { CASE_PROCEDURE_LABELS, convertCaseToLiquidation, liquidationConversionRuling } from "../../lib/bankruptcy-case";
  import { buildCaseDossier, downloadCaseDossier } from "../../lib/case-dossier-export";
  import {
    casePagePath, caseWorkflowSteps, loadCaseWorkflowDetails, parseCaseStep, resolveCaseStep,
    type CaseStepKey, type CaseStepView, type CaseWorkflowDetails,
  } from "../../lib/case-workflow";
  import { createCreditorAnnouncementsApi } from "../../lib/creditor-announcements-api";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../../lib/permissions.svelte";
  import { isReorgApproval, isReorgProcedure } from "../../lib/reorg-execution";
  import { workspacePath } from "../../lib/route";
  import { getSurreal } from "../../lib/surreal";
  import { getConnectionState, getCurrentWorkspace } from "../../lib/workspace-store.svelte";
  import CaseWorkflowSteps from "./CaseWorkflowSteps.svelte";

  let { onopenworkbook }: { onopenworkbook?: (workbookId: string) => void } = $props();

  const navigate = createBrowserNavigate(window);
  const workspace = $derived(getCurrentWorkspace());
  const connectionState = $derived(getConnectionState());
  const canWrite = $derived(canWriteSharedStructureFn());
  const isAdmin = $derived(workspace?.role === "admin");

  let requestedStep = $state<CaseStepKey | null>(null);
  let view = $state<CaseStepView | null>(null);
  let progress = $state<{ slug: string; value: CreditorCaseProgress } | null>(null);
  let details = $state<{ slug: string; value: CaseWorkflowDetails } | null>(null);
  let progressError = $state(false);
  let detailsError = $state(false);
  let reloadTick = $state(0);
  let rulingRevision = $state(0);
  let convertAt = $state<"banner" | "outcome" | "reorg" | null>(null);
  let conversionNumber = $state("");
  let conversionDate = $state("");
  let conversionSummary = $state("");
  let updateCaseName = $state(true);
  let conversionError = $state("");
  let converting = $state(false);
  let exporting = $state(false);
  let exportError = $state("");

  const emptyProgress: CreditorCaseProgress = {
    rosterSize: 0, publishedAnnouncements: 0, latestFilingDeadline: null,
    externalSubmitted: 0, needsInfo: 0, pendingDecision: 0, publishedDecisions: 0,
    rosterMeetingCount: 0, openRosterMeetingCount: 0, latestOpenMeeting: null,
  };
  const currentProgress = $derived(progress && progress.slug === workspace?.slug ? progress.value : null);
  const currentDetails = $derived(details && details.slug === workspace?.slug ? details.value : null);
  const caseRecord = $derived(currentDetails?.caseRecord ?? null);
  const steps = $derived(currentProgress || currentDetails
    ? caseWorkflowSteps(currentProgress ?? emptyProgress, currentDetails ?? undefined) : []);
  const step = $derived(resolveCaseStep(steps, requestedStep));
  const selected = $derived(steps.find(({ key }) => key === step));
  const canEditCase = $derived(isAdmin && canWrite);
  const reorg = $derived(isReorgProcedure(caseRecord?.procedure_type));
  const hasReorgApproval = $derived(currentDetails?.rulings.some(isReorgApproval) ?? false);
  const deadlines = $derived.by(() => {
    const facts = currentDetails?.deadlineFacts;
    if (!facts) return [];
    return evaluateBankruptcyDeadlines({ ...facts, referenceDate: new Date() });
  });
  const conversionType = $derived(caseRecord ? liquidationConversionRuling(caseRecord.procedure_type) : undefined);
  const conversionLabel = $derived(conversionType === "conciliation_to_liquidation"
    ? "登记法院《终止和解并宣告破产裁定书》并转为破产清算"
    : "登记法院《终止重整并宣告破产裁定书》并转为破产清算");
  const basePath = $derived(workspace?.slug ? workspacePath(workspace.slug, "case") : "");

  function readLocation() {
    const params = new URLSearchParams(window.location.search);
    requestedStep = params.has("step") ? parseCaseStep(params.get("step")) : null;
    const requestedView = params.get("view");
    view = requestedView === "interest" || requestedView === "tokens" ? requestedView : null;
  }

  onMount(() => {
    readLocation();
    const onpop = () => readLocation();
    const onfocus = () => reloadTick++;
    window.addEventListener("popstate", onpop);
    window.addEventListener("focus", onfocus);
    return () => {
      window.removeEventListener("popstate", onpop);
      window.removeEventListener("focus", onfocus);
    };
  });

  $effect(() => {
    const slug = workspace?.slug;
    void requestedStep;
    void reloadTick;
    if (!slug || connectionState !== "open") return;
    const request = new AbortController();
    void loadCaseWorkflowDetails(getSurreal()).then(
      (value) => {
        if (request.signal.aborted) return;
        details = { slug, value };
        detailsError = false;
      },
      () => { if (!request.signal.aborted) detailsError = true; },
    );
    void createCreditorAnnouncementsApi(slug).progress(request.signal).then(
      (value) => {
        if (request.signal.aborted) return;
        progress = { slug, value };
        progressError = false;
      },
      () => {
        if (!request.signal.aborted) progressError = true;
      },
    );
    return () => request.abort();
  });

  function go(next: CaseStepKey, nextView?: CaseStepView) {
    if (!basePath) return;
    navigate(casePagePath(basePath, { step: next, view: nextView }));
  }

  function openRosterMeetings() {
    if (workspace?.slug) navigate(`${workspacePath(workspace.slug, "meeting")}?roster=1`);
  }

  function openConversion(location: "banner" | "outcome" | "reorg") {
    convertAt = location;
    conversionNumber = "";
    conversionDate = "";
    conversionSummary = "";
    updateCaseName = true;
    conversionError = "";
  }

  async function convert(event: SubmitEvent) {
    event.preventDefault();
    const current = caseRecord;
    const slug = workspace?.slug;
    if (!current || !canEditCase || converting) return;
    converting = true;
    conversionError = "";
    try {
      const conn = getSurreal();
      await convertCaseToLiquidation(conn, current, {
        ruling_number: conversionNumber, ruled_at: conversionDate, summary: conversionSummary,
      }, updateCaseName);
      if (workspace?.slug !== slug) return;
      convertAt = null;
      reloadTick++;
      go("assets");
    } catch (cause) {
      conversionError = cause instanceof Error && /^(请|案件主档|裁定日期)/u.test(cause.message)
        ? cause.message : "转清算未完成，请刷新案件主档并核对法院裁定";
    } finally {
      converting = false;
    }
  }

  async function exportDossier() {
    const slug = workspace?.slug;
    if (!slug || !canEditCase || exporting) return;
    exporting = true;
    exportError = "";
    try {
      const file = await buildCaseDossier(getSurreal());
      if (workspace?.slug === slug) downloadCaseDossier(file);
    } catch {
      if (workspace?.slug === slug) exportError = "全案电子卷宗生成失败，请刷新后重试。";
    } finally {
      exporting = false;
    }
  }
</script>

{#snippet conversionForm()}
  <form class="conversion-form" onsubmit={convert}>
    <label>裁定文号<input required maxlength="256" bind:value={conversionNumber} /></label>
    <label>裁定日期<input required type="date" min={caseRecord?.acceptance_date} bind:value={conversionDate} /></label>
    <label>裁定摘要（选填）<input maxlength="4000" bind:value={conversionSummary} /></label>
    <label><span><input type="checkbox" bind:checked={updateCaseName} /> 同步更新案件名称（如将“重整”替换为“破产清算”）</span></label>
    <p>登记后按清算流程继续办理。债权、职工清单、财产台账与历史会议档案随案保留。</p>
    {#if conversionError}<p class="head-note" role="alert">{conversionError}</p>{/if}
    <div class="case-actions">
      <button type="submit" class="primary-btn" disabled={converting}>登记裁定并转清算</button>
      <button type="button" class="outline-btn" disabled={converting} onclick={() => { convertAt = null; }}>取消</button>
    </div>
  </form>
{/snippet}

{#snippet reorgExecution()}
  <ReorgExecutionPanel canEdit={canEditCase && reorg} onupdated={() => reloadTick++}
    onconvert={canEditCase && reorg ? () => openConversion("reorg") : undefined} />
  {#if convertAt === "reorg"}<div class="case-banner">{@render conversionForm()}</div>{/if}
{/snippet}

<section class="case-workbench">
  <header class="page-head">
    <h1>{caseRecord?.case_name || workspace?.name || workspace?.slug || "案件办理"}</h1>
    {#if progressError || detailsError}
      <p class="head-note" role="status">部分案件进度读取失败。<button type="button" class="outline-btn" onclick={() => reloadTick++}>重试</button></p>
    {/if}
  </header>
  {#if caseRecord}
    <div class="case-banner">
      <div class="case-actions">
        <strong>{CASE_PROCEDURE_LABELS[caseRecord.procedure_type]}</strong>
        <span>{caseRecord.case_number || "待登记案号"}</span>
        {#if caseRecord.acceptance_date}<span>裁定受理 {caseRecord.acceptance_date}</span>{/if}
        {#if caseRecord.reorg_plan_deadline && (caseRecord.procedure_type === "reorganization" || caseRecord.procedure_type === "pre_reorganization")}
          <span>草案期限 {caseRecord.reorg_plan_deadline}</span>
        {/if}
        {#if caseRecord.bankruptcy_declared_at}<span>宣告破产 {caseRecord.bankruptcy_declared_at}</span>{/if}
      </div>
      {#if conversionType && canEditCase}
        <button type="button" class="outline-btn" disabled={converting} onclick={() => openConversion("banner")}>{conversionLabel}</button>
        {#if convertAt === "banner"}{@render conversionForm()}{/if}
      {/if}
    </div>
    <section class="deadline-bar" aria-label="破产法定时限风控">
      <h2>破产法定时限风控</h2>
      {#if deadlines.length}
        <ul>
          {#each deadlines as deadline (deadline.key)}
            <li class={deadline.status} title={deadline.basis}>
              <span>{deadline.article} · {deadline.label}</span>
              <strong>{deadline.dueDate} · {BANKRUPTCY_DEADLINE_STATUS_LABELS[deadline.status]}</strong>
            </li>
          {/each}
        </ul>
        {#if deadlines.some((deadline) => deadline.key === "claims-table-review")}
          <small>债权表公布后的日期用于异议审查提醒。债权确认诉讼自债权人会议核查结束起算。</small>
        {/if}
      {:else}<small>在案件主档登记相关日期后显示期限。</small>{/if}
    </section>
  {/if}

  <div class="layout">
    <nav class="steps-col" aria-label="办案步骤">
      {#if steps.length}
        <CaseWorkflowSteps {steps} variant="nav" selected={step} onselect={(key) => { if (!converting) go(key); }} />
      {:else if !progressError && !detailsError}
        <p class="muted">正在读取案件进度…</p>
      {/if}
    </nav>

    <div class="panel-col">
      {#if selected}
        <div class="step-intro">
          <h2>{selected.title}</h2>
          <p>{selected.hint}</p>
        </div>
      {/if}

      {#if workspace?.slug && connectionState === "open"}
        {#key workspace.slug}
          {#if !caseRecord && step !== "roster"}
            <BankruptcyCasePanel canEdit={canEditCase} onupdated={() => reloadTick++} />
          {/if}
          {#if step === "case"}
            <BankruptcyCasePanel canEdit={canEditCase} expanded section="all" onupdated={() => reloadTick++} />
          {:else if step === "roster"}
            <BankruptcyCasePanel canEdit={canEditCase} expanded={Boolean(caseRecord)}
              section={caseRecord && caseRecord.procedure_type !== "liquidation" ? "employees" : "all"} onupdated={() => reloadTick++} />
            {#if canWrite}
              <ClaimsImportDialog layout="page" onopen={(id) => onopenworkbook?.(id)} onupdated={() => reloadTick++} />
            {:else}
              <p class="locked" role="status">导入名册需要工作区管理员权限。</p>
            {/if}
          {:else if step === "announce" || step === "collect"}
            {@const showTokens = step === "collect" || requestedStep === "collect" || view === "tokens"}
            {#if caseRecord}
              <div class="view-tabs" role="tablist" aria-label="公告与申报视图">
                <button type="button" role="tab" aria-selected={!showTokens} onclick={() => go("announce")}>受理公告</button>
                <button type="button" role="tab" aria-selected={showTokens} onclick={() => go("announce", "tokens")}>填报链接</button>
              </div>
            {/if}
            {#if showTokens}
              {#if canWrite}
                <ClaimsTokenDialog layout="page" />
              {:else}
                <p class="locked" role="status">签发填报链接需要工作区管理员权限。</p>
              {/if}
            {:else}
              <CreditorAnnouncementsDialog layout="page" slug={workspace.slug} onclose={() => go("announce")} />
            {/if}
          {:else if step === "review" || step === "claim-table"}
            {#if canWrite}
              {#if step === "review"}
                <div class="view-tabs" role="tablist" aria-label="审查对账视图">
                  <button type="button" role="tab" aria-selected={view !== "interest"} onclick={() => go("review")}>并排对账</button>
                  <button type="button" role="tab" aria-selected={view === "interest"} onclick={() => go("review", "interest")}>利息重算</button>
                </div>
              {/if}
              {#if step === "review" && view === "interest"}
                <ClaimsInterestDialog layout="page" />
              {:else}
                <ClaimsReconcileDialog layout="page" slug={workspace.slug} openCourtBatch={step === "claim-table"} onupdated={() => reloadTick++} />
              {/if}
            {:else}
              <p class="locked" role="status">审查对账需要工作区管理员权限。</p>
            {/if}
          {:else if step === "meeting"}
            <div class="meeting-panel">
              {#if currentProgress?.latestOpenMeeting}
                <p>开放中：<strong>{currentProgress.latestOpenMeeting.title}</strong></p>
              {/if}
              {#if isAdmin}
                <button type="button" class="primary-btn" onclick={openRosterMeetings}>进入债权人会议管理</button>
              {:else}
                <p class="locked" role="status">安排和主持名册会议需要工作区管理员权限。</p>
              {/if}
            </div>
          {:else if step === "assets"}
            <EstateAssetsPanel canEdit={canEditCase} onupdated={() => reloadTick++} />
          {:else if step === "distribution" || step === "payout"}
            {#key step}
              {#if reorg && hasReorgApproval}
                {@render reorgExecution()}
              {:else}
                <BankruptcyCasePanel canEdit={canEditCase} expanded section="rulings"
                  defaultRuling={step === "distribution" ? "distribution_approval" : "closure"}
                  onupdated={() => { rulingRevision++; reloadTick++; }} />
                <DistributionExecutionPanel canEdit={canEditCase} slug={workspace.slug}
                  mode={step === "distribution" ? "plan" : "execute"} {rulingRevision} onupdated={() => reloadTick++} />
              {/if}
            {/key}
          {:else if step === "outcome"}
            <BankruptcyCasePanel canEdit={canEditCase} expanded section="rulings"
              defaultRuling={caseRecord?.procedure_type === "liquidation" ? "closure"
                : caseRecord?.procedure_type === "conciliation" ? "conciliation_approval" : "reorg_approval"} onupdated={() => reloadTick++} />
            {#if reorg || hasReorgApproval}{@render reorgExecution()}{/if}
            {#if conversionType && canEditCase}
              <div class="case-banner">
                <button type="button" class="outline-btn" disabled={converting} onclick={() => openConversion("outcome")}>{conversionLabel}</button>
                {#if convertAt === "outcome"}{@render conversionForm()}{/if}
              </div>
            {/if}
            {#if canEditCase && caseRecord}
              <div class="case-banner">
                <button type="button" class="primary-btn" disabled={exporting} onclick={exportDossier}>
                  {exporting ? "正在汇总全案卷宗…" : "导出《全案电子卷宗归档包》"}
                </button>
                {#if exportError}<p class="head-note" role="alert">{exportError}</p>{/if}
              </div>
            {/if}
          {/if}
        {/key}
      {/if}
    </div>
  </div>
</section>

<style>
  .case-workbench {
    display: grid;
    align-content: start;
    gap: 18px;
    height: 100%;
    overflow-y: auto;
    padding: 28px clamp(16px, 3vw, 40px) 48px;
  }
  .page-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 8px 16px; }
  .page-head h1 { margin: 4px 0 0; color: var(--text-1); font-size: 26px; font-weight: 700; }
  .head-note { margin: 0; color: var(--warning); font-size: var(--fs-sm); }
  .case-banner { display: grid; gap: 10px; justify-items: start; padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .deadline-bar { display: grid; gap: 8px; padding: 12px 16px; border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .deadline-bar h2 { margin: 0; font-size: var(--fs-md); }
  .deadline-bar ul { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .deadline-bar li { display: grid; gap: 2px; padding: 6px 10px; background: var(--soft); border-radius: var(--radius-control); font-size: var(--fs-sm); }
  .deadline-bar small { color: var(--text-3); }
  .deadline-bar .upcoming strong, .deadline-bar .urgent strong { color: var(--warning); }
  .deadline-bar .overdue strong { color: var(--error); }
  .case-actions { display: flex; gap: 8px 16px; flex-wrap: wrap; align-items: center; }
  .case-actions span { color: var(--text-2); }
  .conversion-form { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); width: 100%; }
  .conversion-form label { display: grid; gap: 4px; }
  .conversion-form p, .conversion-form .case-actions { grid-column: 1 / -1; margin: 0; }
  .conversion-form input, .outline-btn { padding: 6px 9px; min-width: 0; font: inherit; color: inherit; border-radius: var(--radius-control); border: 1px solid var(--border-dark); background: var(--surface-2); }
  .outline-btn { cursor: pointer; }
  .layout { display: grid; grid-template-columns: minmax(220px, 280px) minmax(0, 1fr); gap: 20px; align-items: start; }
  .steps-col {
    position: sticky;
    top: 0;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface-2);
  }
  .panel-col { display: grid; gap: 14px; min-width: 0; }
  .step-intro h2 { margin: 0; color: var(--text-1); font-size: var(--fs-lg); font-weight: 650; }
  .step-intro p { margin: 4px 0 0; color: var(--text-2); font-size: var(--fs-sm); }
  .muted { margin: 8px; color: var(--text-3); font-size: var(--fs-sm); }
  .locked {
    margin: 0;
    padding: 14px 16px;
    border: 1px dashed var(--border-dark);
    border-radius: var(--radius-control);
    color: var(--text-2);
    font-size: var(--fs-sm);
  }
  .view-tabs { display: inline-flex; gap: 4px; padding: 3px; border-radius: var(--radius-control); background: var(--soft); width: fit-content; }
  .view-tabs button {
    height: 30px;
    padding: 0 14px;
    border: 0;
    border-radius: calc(var(--radius-control) - 2px);
    background: transparent;
    color: var(--text-2);
    font: inherit;
    font-size: var(--fs-sm);
    font-weight: 600;
    cursor: pointer;
  }
  .view-tabs button[aria-selected="true"] { background: var(--surface-2); color: var(--text-1); box-shadow: var(--shadow-xs); }
  .view-tabs button:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  .meeting-panel {
    display: grid;
    gap: 10px;
    justify-items: start;
    padding: 16px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface-2);
  }
  .meeting-panel p { margin: 0; color: var(--text-2); }
  @media (max-width: 860px) {
    .layout { grid-template-columns: 1fr; }
    .steps-col { position: static; }
  }
</style>
