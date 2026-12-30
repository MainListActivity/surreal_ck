<script lang="ts">
  import { localTimestamp } from "../../lib/local-time";
  import { caseWorkbenchCatalog } from "../../lib/i18n/case-workbench";
  import { onMount } from "svelte";
  import { isFutureMeeting } from "../../lib/meeting/roster-display";
  import { evaluateBankruptcyDeadlines } from "@surreal-ck/shared/bankruptcy-deadlines";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import BankruptcyCasePanel from "../../components/BankruptcyCasePanel.svelte";
  import ClaimsImportDialog from "../../components/ClaimsImportDialog.svelte";
  import ClaimsInterestDialog from "../../components/ClaimsInterestDialog.svelte";
  import ClaimsReconcileDialog from "../../components/ClaimsReconcileDialog.svelte";
  import PaperAssignments from "../../components/PaperAssignments.svelte";
  import { claimsTokensCatalog } from "../../lib/i18n/claims-tokens";
  import ClaimsTokenDialog from "../../components/ClaimsTokenDialog.svelte";
  import DistributionExecutionPanel from "../../components/DistributionExecutionPanel.svelte";
  import EstateAssetsPanel from "../../components/EstateAssetsPanel.svelte";
  import ReorgExecutionPanel from "../../components/ReorgExecutionPanel.svelte";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { createBrowserNavigate } from "../../lib/browser-navigate";
  import {
    convertCaseToLiquidation, isReorgLiquidationConversion, liquidationConversionRuling, loadLatestPublishedFilingAnnouncement,
  } from "../../lib/bankruptcy-case";
  import { buildCaseDossier, downloadCaseDossier, type AuditItem } from "../../lib/case-dossier-export";
  import {
    casePagePath, caseWorkflowSteps, loadCaseWorkflowDetails, resolveCaseStep,
    type CaseStepKey, type CaseStepView, type CaseWorkflowDetails,
  } from "../../lib/case-workflow";
  import { readCaseLocationParams, resolveCaseWriteGate } from "../../lib/case-workbench-gate";
  import { createCreditorAnnouncementsApi } from "../../lib/creditor-announcements-api";
  import { canWriteEntityData, canWriteSharedStructure as canWriteSharedStructureFn } from "../../lib/permissions.svelte";
  import { isReorgApproval, isReorgProcedure } from "../../lib/reorg-execution";
  import { workspacePath } from "../../lib/route";
  import { getSurreal } from "../../lib/surreal";
  import {
    getConnectionState, getCurrentWorkspace, getWorkspaceWriteStatus, retryWorkspaceWriteStatus,
  } from "../../lib/workspace-store.svelte";
  import { caseWorkflowCatalog } from "../../lib/i18n/case-workflow";
  import { localeTag } from "../../lib/i18n/locale";
  import { bankruptcyCaseCatalog } from "../../lib/i18n/bankruptcy-case";
  import { observerCatalog } from "../../lib/i18n/observer";
  import { workspaceCatalog } from "../../lib/i18n/workspace";
  import ObserverManagementPanel from "../observer/ObserverManagementPanel.svelte";
  import RetentionClaimDownloads from "./RetentionClaimDownloads.svelte";
  import CaseWorkflowSteps from "./CaseWorkflowSteps.svelte";

  const caseCopy = $derived($caseWorkbenchCatalog.messages);
  let displayNow = $state(Date.now());

  let { onopenworkbook }: { onopenworkbook?: (workbookId: string) => void } = $props();

  const navigate = createBrowserNavigate(window);
  const workspace = $derived(getCurrentWorkspace());
  const connectionState = $derived(getConnectionState());
  const canWrite = $derived(canWriteSharedStructureFn());
  const writeStatus = $derived(getWorkspaceWriteStatus());
  const isAdmin = $derived(workspace?.role === "admin");
  const writeGate = $derived(resolveCaseWriteGate({ isAdmin, canWrite, writeStatus }));

  const initialLocation = typeof window !== "undefined"
    ? readCaseLocationParams(window.location.search)
    : { requestedStep: null, view: null };
  let requestedStep = $state<CaseStepKey | null>(initialLocation.requestedStep);
  let view = $state<CaseStepView | null>(initialLocation.view);
  let progress = $state<{ slug: string; value: CreditorCaseProgress } | null>(null);
  let details = $state<{ slug: string; value: CaseWorkflowDetails } | null>(null);
  let filingAnnouncement = $state<{ slug: string; value: Awaited<ReturnType<typeof loadLatestPublishedFilingAnnouncement>> }>();
  let progressError = $state(false);
  let detailsError = $state(false);
  let announcementError = $state(false);
  let announcementRevision = $state(0);
  let reloadTick = $state(0);
  let rulingRevision = $state(0);
  let estateRevision = $state(0);
  let convertAt = $state<"banner" | "outcome" | "reorg" | null>(null);
  let conversionNumber = $state("");
  let conversionDate = $state("");
  let conversionSummary = $state("");
  let updateCaseName = $state(true);
  let conversionError = $state("");
  let converting = $state(false);
  let exporting = $state(false);
  let exportError = $state("");
  let dossierAudit = $state<{ slug: string; items: AuditItem[] }>();
  let auditing = $state(false);
  let auditError = $state(false);

  const emptyProgress: CreditorCaseProgress = {
    rosterSize: 0, publishedAnnouncements: 0, latestFilingDeadline: null,
    externalSubmitted: 0, needsInfo: 0, pendingDecision: 0, publishedDecisions: 0,
    rosterMeetingCount: 0, openRosterMeetingCount: 0, latestOpenMeeting: null,
  };
  const currentProgress = $derived(progress && progress.slug === workspace?.slug ? progress.value : null);
  const currentDetails = $derived(details && details.slug === workspace?.slug ? details.value : null);
  const caseRecord = $derived(currentDetails?.caseRecord ?? null);
  const currentFilingAnnouncement = $derived(filingAnnouncement?.slug === workspace?.slug ? filingAnnouncement?.value : null);
  const filingDeadlineMismatch = $derived(Boolean(caseRecord && currentFilingAnnouncement
    && (caseRecord.filing_deadline ?? null) !== (currentFilingAnnouncement.filing_deadline ?? null)));
  const steps = $derived(currentProgress || currentDetails
    ? caseWorkflowSteps(currentProgress ?? emptyProgress, currentDetails ?? undefined, $caseWorkflowCatalog.messages) : []);
  const step = $derived(resolveCaseStep(steps, requestedStep));
  const selected = $derived(steps.find(({ key }) => key === step));
  const canEditCase = $derived(isAdmin && canWrite);
  const reorg = $derived(isReorgProcedure(caseRecord?.procedure_type));
  const convertedFromReorg = $derived(caseRecord?.procedure_type === "liquidation"
    && Boolean(caseRecord.procedure_conversions?.some(isReorgLiquidationConversion)));
  const hasReorgApproval = $derived(currentDetails?.rulings.some(isReorgApproval) ?? false);
  const hasCaseRecord = $derived(caseRecord !== null);
  const auditItems = $derived(dossierAudit?.slug === workspace?.slug ? dossierAudit?.items : undefined);
  const auditHasWarnings = $derived(auditItems?.some((item) => item.status === "warn"));
  const deadlines = $derived.by(() => {
    const facts = currentDetails?.deadlineFacts;
    if (!facts) return [];
    return evaluateBankruptcyDeadlines({ ...facts, referenceDate: new Date() });
  });
  const conversionType = $derived(caseRecord ? liquidationConversionRuling(caseRecord.procedure_type) : undefined);
  const conversionLabel = $derived(conversionType === "conciliation_to_liquidation"
    ? caseCopy.convertConciliation
    : caseCopy.convertReorganization);
  const basePath = $derived(workspace?.slug ? workspacePath(workspace.slug, "case") : "");

  function readLocation() {
    const next = readCaseLocationParams(window.location.search);
    requestedStep = next.requestedStep;
    view = next.view;
  }

  onMount(() => {
    readLocation();
    const displayClock = setInterval(() => { displayNow = Date.now(); }, 1_000);
    const onpop = () => readLocation();
    const onVisible = () => { if (document.visibilityState === "visible") reloadTick++; };
    window.addEventListener("popstate", onpop);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(displayClock);
      window.removeEventListener("popstate", onpop);
      document.removeEventListener("visibilitychange", onVisible);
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
    if (document.visibilityState === "hidden") return () => request.abort();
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

  $effect(() => {
    if (!workspace?.slug) return;
    const request = new AbortController();
    let unsubscribe: (() => void) | undefined;
    void getSurreal().liveTable("creditor_announcement", ({ action, value }) => {
      if (!request.signal.aborted && action !== "KILLED" && (value.category === "acceptance" || value.category === "correction")) {
        announcementRevision++;
      }
    }, {
      signal: request.signal,
      onSubscribed: () => { announcementRevision++; },
    }).then((stop) => {
      if (request.signal.aborted) stop();
      else unsubscribe = stop;
    }, () => undefined);
    return () => { request.abort(); unsubscribe?.(); };
  });

  $effect(() => {
    const slug = workspace?.slug;
    void reloadTick;
    void requestedStep;
    void announcementRevision;
    if (!slug || connectionState !== "open") return;
    const request = new AbortController();
    void loadLatestPublishedFilingAnnouncement(getSurreal()).then((value) => {
      if (request.signal.aborted) return;
      filingAnnouncement = { slug, value };
      announcementError = false;
    }, () => {
      if (!request.signal.aborted) announcementError = true;
    });
    return () => request.abort();
  });

  function readDossier() {
    return getSurreal().readTransaction((tx) => buildCaseDossier(tx));
  }

  $effect(() => {
    const slug = workspace?.slug;
    void reloadTick;
    if (!slug || connectionState !== "open" || step !== "outcome" || !isAdmin || !hasCaseRecord) return;
    const request = new AbortController();
    auditing = true;
    auditError = false;
    void readDossier().then(({ audit }) => {
      if (!request.signal.aborted) dossierAudit = { slug, items: audit };
    }, () => {
      if (!request.signal.aborted) auditError = true;
    }).finally(() => {
      if (!request.signal.aborted) auditing = false;
    });
    return () => request.abort();
  });

  function refreshAfterReorgUpdate() {
    estateRevision++;
    reloadTick++;
  }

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
      conversionError = $caseWorkbenchCatalog.language === "zh" && cause instanceof Error && /^(请|案件主档|裁定日期)/u.test(cause.message)
        ? cause.message : caseCopy.conversionFailed;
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
      const file = await readDossier();
      if (workspace?.slug === slug) {
        dossierAudit = { slug, items: file.audit };
        auditError = false;
        downloadCaseDossier(file);
      }
    } catch {
      if (workspace?.slug === slug) exportError = caseCopy.exportFailed;
    } finally {
      exporting = false;
    }
  }
</script>

{#snippet writeBlocked(adminMessage: string)}
  {#if writeGate === "checking"}
    <p class="muted checking-write" role="status">{$workspaceCatalog.messages.writeStatusChecking}</p>
  {:else if writeGate === "unverified"}
    <div class="locked" role="alert">
      <span>{$workspaceCatalog.messages.writeStatusUnverified}</span>
      <button type="button" class="outline-btn" onclick={retryWorkspaceWriteStatus}>{$workspaceCatalog.messages.retryWriteStatus}</button>
    </div>
  {:else if writeGate === "lapsed"}
    <p class="locked" role="status">{$workspaceCatalog.messages.hostedReadOnly}</p>
  {:else if writeGate === "upgrading"}
    <p class="locked" role="status">{$workspaceCatalog.messages.upgradeReadOnly}</p>
  {:else}
    <p class="locked" role="status">{adminMessage}</p>
  {/if}
{/snippet}

{#snippet conversionForm()}
  <form class="conversion-form" onsubmit={convert}>
    <label>{caseCopy.rulingNumber}<input required maxlength="256" bind:value={conversionNumber} /></label>
    <label>{caseCopy.rulingDate}<input required type="date" min={caseRecord?.acceptance_date} bind:value={conversionDate} /></label>
    <label>{caseCopy.rulingSummary}<input maxlength="4000" bind:value={conversionSummary} /></label>
    <label><span><input type="checkbox" bind:checked={updateCaseName} /> {caseCopy.updateName}</span></label>
    <p>{caseCopy.conversionHint}</p>
    {#if conversionError}<p class="head-note" role="alert">{conversionError}</p>{/if}
    <div class="case-actions">
      <button type="submit" class="primary-btn" disabled={converting}>{caseCopy.convert}</button>
      <button type="button" class="outline-btn" disabled={converting} onclick={() => { convertAt = null; }}>{caseCopy.cancel}</button>
    </div>
  </form>
{/snippet}

{#snippet reorgExecution()}
  <ReorgExecutionPanel timeZone={currentDetails?.deadlineFacts?.timeZone} canEdit={canEditCase && (reorg || convertedFromReorg)} closeout={convertedFromReorg}
    conversions={caseRecord?.procedure_conversions} currencyCode={caseRecord?.currency_code} onupdated={refreshAfterReorgUpdate}
    onconvert={canEditCase && reorg ? () => openConversion("reorg") : undefined} />
  {#if convertAt === "reorg"}<div class="case-banner">{@render conversionForm()}</div>{/if}
{/snippet}

<section class="case-workbench" lang={localeTag($caseWorkbenchCatalog.language)}>
  <header class="page-head">
    <h1>{caseRecord?.case_name || workspace?.name || workspace?.slug || caseCopy.title}</h1>
    {#if progressError || detailsError || announcementError}
      <p class="head-note" role="status">{caseCopy.progressFailed}<button type="button" class="outline-btn" onclick={() => reloadTick++}>{caseCopy.retry}</button></p>
    {/if}
  </header>
  {#if workspace?.slug && connectionState === "open" && isAdmin && !canWrite}
    {#key workspace.slug}<RetentionClaimDownloads slug={workspace.slug} />{/key}
  {/if}
  {#if caseRecord}
    <div class="case-banner">
      <div class="case-actions">
        <strong>{$bankruptcyCaseCatalog.messages.procedures[caseRecord.procedure_type]}</strong>
        <span>{caseRecord.case_number || caseCopy.missingCaseNumber}</span>
        {#if caseRecord.acceptance_date}<span>{caseCopy.acceptance} {caseRecord.acceptance_date}</span>{/if}
        {#if caseRecord.reorg_plan_deadline && (caseRecord.procedure_type === "reorganization" || caseRecord.procedure_type === "pre_reorganization")}
          <span>{caseCopy.planDeadline} {caseRecord.reorg_plan_deadline}</span>
        {/if}
        {#if caseRecord.bankruptcy_declared_at}<span>{caseCopy.bankruptcyDeclaration} {caseRecord.bankruptcy_declared_at}</span>{/if}
      </div>
      {#if conversionType && canEditCase}
        <button type="button" class="outline-btn" disabled={converting} onclick={() => openConversion("banner")}>{conversionLabel}</button>
        {#if convertAt === "banner"}{@render conversionForm()}{/if}
      {/if}
    </div>
    {#if filingDeadlineMismatch}
      <div class="case-banner notice">
        <p role="status">{caseCopy.deadlineMismatch}</p>
        <small>{caseCopy.caseRecord} {caseRecord.filing_deadline ?? caseCopy.unrecorded} {caseCopy.latestAnnouncement} {currentFilingAnnouncement?.filing_deadline ?? caseCopy.unrecorded}</small>
        <button type="button" class="outline-btn" onclick={() => go("announce")}>{caseCopy.openAnnouncement}</button>
      </div>
    {/if}
    <section class="deadline-bar" aria-label="{caseCopy.deadlines}">
      <h2>{caseCopy.deadlines} ({currentDetails?.deadlineFacts?.timeZone ?? "Asia/Shanghai"})</h2>
      {#if deadlines.length}
        <ul>
          {#each deadlines as deadline (deadline.key)}
            <li class={deadline.status} title={caseCopy.deadlineBasis(deadline)}>
              <span>{caseCopy.deadlineName(deadline)}</span>
              <strong>{deadline.dueDate} · {caseCopy.deadlineStatuses[deadline.status]}</strong>
            </li>
          {/each}
        </ul>
        {#if deadlines.some((deadline) => deadline.key === "claims-table-review")}
          <small>{caseCopy.deadlineHint}</small>
        {/if}
      {:else}<small>{caseCopy.noDeadlines}</small>{/if}
    </section>
  {/if}

  <div class="layout">
    <nav class="steps-col" aria-label="{caseCopy.steps}">
      {#if steps.length}
        <CaseWorkflowSteps {steps} variant="nav" selected={step} onselect={(key) => { if (!converting) go(key); }} />
      {:else if !progressError && !detailsError}
        <p class="muted">{caseCopy.loading}</p>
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
            {#if writeGate === "ready"}
              <ClaimsImportDialog layout="page" onopen={(id) => onopenworkbook?.(id)} onupdated={() => reloadTick++} workspaceSlug={workspace.slug} />
            {:else}
              {@render writeBlocked(caseCopy.importAdmin)}
            {/if}
          {:else if step === "announce" || step === "collect"}
            {@const showObservers = view === "observers" && isAdmin && canWrite && !!caseRecord}
            {@const showTokens = !showObservers && (step === "collect" || requestedStep === "collect" || view === "tokens")}
            {#if caseRecord}
              <div class="view-tabs" role="tablist" aria-label="{caseCopy.announceTabs}">
                <button type="button" role="tab" aria-selected={!showTokens && !showObservers} onclick={() => go("announce")}>{caseCopy.acceptanceNotice}</button>
                <button type="button" role="tab" aria-selected={showTokens} onclick={() => go("announce", "tokens")}>{isAdmin ? caseCopy.filingLinks : $claimsTokensCatalog.messages.tasks}</button>
                {#if isAdmin && canWrite}
                  <button type="button" role="tab" aria-selected={showObservers} onclick={() => go("announce", "observers")}>{$observerCatalog.messages.management}</button>
                {/if}
              </div>
            {/if}
            {#if showObservers}
              <ObserverManagementPanel slug={workspace.slug} />
            {:else if showTokens}
              {#if writeGate === "ready"}
                <ClaimsTokenDialog layout="page" onupdated={() => reloadTick++} />
              {:else if workspace.role==="participant" && canWriteEntityData()}
                <PaperAssignments slug={workspace.slug} />
              {:else}
                {@render writeBlocked(caseCopy.issueLinksAdmin)}
              {/if}
            {:else}
              <CreditorAnnouncementsDialog layout="page" slug={workspace.slug} onclose={() => go("announce")} />
            {/if}
          {:else if step === "review" || step === "claim-table"}
            {#if writeGate === "ready"}
              {#if step === "review"}
                <div class="view-tabs" role="tablist" aria-label="{caseCopy.reviewTabs}">
                  <button type="button" role="tab" aria-selected={view !== "interest"} onclick={() => go("review")}>{caseCopy.reconcile}</button>
                  <button type="button" role="tab" aria-selected={view === "interest"} onclick={() => go("review", "interest")}>{caseCopy.interest}</button>
                </div>
              {/if}
              {#if step === "review" && view === "interest"}
                <ClaimsInterestDialog layout="page" />
              {:else}
                <ClaimsReconcileDialog layout="page" slug={workspace.slug} openCourtBatch={step === "claim-table"} onupdated={() => reloadTick++} />
              {/if}
            {:else}
              {@render writeBlocked(caseCopy.reviewAdmin)}
            {/if}
          {:else if step === "meeting"}
            <div class="meeting-panel">
              {#if currentProgress?.latestOpenMeeting}
                <p>{isFutureMeeting(currentProgress.latestOpenMeeting.scheduledAt, displayNow) ? caseCopy.upcomingMeeting : caseCopy.openMeeting}
                  <strong>{currentProgress.latestOpenMeeting.title}</strong> · <time datetime={currentProgress.latestOpenMeeting.scheduledAt}>{localTimestamp(currentProgress.latestOpenMeeting.scheduledAt)}</time></p>
              {/if}
              {#if isAdmin}
                <button type="button" class="primary-btn" onclick={openRosterMeetings}>{caseCopy.manageMeetings}</button>
              {:else}
                <p class="locked" role="status">{caseCopy.meetingAdmin}</p>
              {/if}
            </div>
          {:else if step === "assets"}
            <EstateAssetsPanel canEdit={canEditCase} revision={estateRevision} onupdated={() => reloadTick++} />
            {#if convertedFromReorg}
              <details class="closeout"><summary>{caseCopy.reorganizationHistory}</summary>{@render reorgExecution()}</details>
            {/if}
          {:else if step === "distribution" || step === "payout"}
            {#key step}
              {#if reorg && hasReorgApproval}
                {@render reorgExecution()}
              {:else}
                <BankruptcyCasePanel canEdit={canEditCase} expanded section="rulings"
                  defaultRuling={step === "distribution" ? "distribution_approval" : "closure"}
                  onupdated={() => { rulingRevision++; reloadTick++; }} />
                <DistributionExecutionPanel canEdit={canEditCase} slug={workspace.slug}
                  mode={step === "distribution" ? "plan" : "execute"} rulingRevision={rulingRevision + estateRevision} onupdated={() => reloadTick++} />
              {/if}
            {/key}
          {:else if step === "outcome"}
            <BankruptcyCasePanel canEdit={canEditCase} expanded section="rulings"
              defaultRuling={caseRecord?.procedure_type === "liquidation" ? "closure"
                : caseRecord?.procedure_type === "conciliation" ? "conciliation_approval" : "reorg_approval"} onupdated={() => reloadTick++} />
            {#if reorg || hasReorgApproval || convertedFromReorg}{@render reorgExecution()}{/if}
            {#if conversionType && canEditCase}
              <div class="case-banner">
                <button type="button" class="outline-btn" disabled={converting} onclick={() => openConversion("outcome")}>{conversionLabel}</button>
                {#if convertAt === "outcome"}{@render conversionForm()}{/if}
              </div>
            {/if}
            {#if isAdmin && caseRecord}
              <section class="case-banner audit" aria-label="{caseCopy.audit}">
                <div class="case-actions">
                  <h3>{caseCopy.audit}</h3>
                  <button type="button" class="outline-btn" disabled={auditing} onclick={() => reloadTick++}>{caseCopy.refreshAudit}</button>
                </div>
                {#if auditing}<p role="status">{caseCopy.auditing}</p>
                {:else if auditError}<p class="head-note" role="alert">{caseCopy.auditFailed}</p>
                {:else if auditItems}
                  <strong class:warn={auditHasWarnings} role="status">{auditHasWarnings ? caseCopy.hasWarnings : caseCopy.allPassed}</strong>
                  <ul>
                    {#each auditItems as item (item.key)}
                      <li>
                        <strong class:warn={item.status === "warn"}>{item.status === "pass" ? caseCopy.passed : caseCopy.warning} · {item.label}</strong>
                        <p>{item.summary}</p>
                      </li>
                    {/each}
                  </ul>
                {/if}
                {#if canEditCase}
                  <button type="button" class="primary-btn" disabled={exporting || auditing} onclick={exportDossier}>
                    {exporting ? caseCopy.exporting : caseCopy.export}
                  </button>
                  {#if exportError}<p class="head-note" role="alert">{exportError}</p>{/if}
                {/if}
              </section>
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
  .notice { border-inline-start: 4px solid var(--warning); }
  .notice p, .notice small, .audit .warn { color: var(--warning); }
  .notice p, .audit p, .audit h3 { margin: 0; }
  .audit h3 { font-size: var(--fs-md); }
  .audit ul { display: grid; gap: 8px; margin: 0; padding: 0; width: 100%; list-style: none; }
  .audit li { padding: 8px 10px; background: var(--soft); border-radius: var(--radius-control); }
  .audit li p { padding-top: 4px; color: var(--text-2); }
  .closeout { border: 1px solid var(--border); border-radius: var(--radius-card); background: var(--surface-2); }
  .closeout > summary { padding: 12px 16px; font-weight: 650; cursor: pointer; }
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
