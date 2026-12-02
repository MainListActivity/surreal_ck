<script lang="ts">
  import { onMount } from "svelte";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import BankruptcyCasePanel from "../../components/BankruptcyCasePanel.svelte";
  import ClaimsImportDialog from "../../components/ClaimsImportDialog.svelte";
  import ClaimsInterestDialog from "../../components/ClaimsInterestDialog.svelte";
  import ClaimsReconcileDialog from "../../components/ClaimsReconcileDialog.svelte";
  import ClaimsTokenDialog from "../../components/ClaimsTokenDialog.svelte";
  import CreditorAnnouncementsDialog from "../../components/CreditorAnnouncementsDialog.svelte";
  import { createBrowserNavigate } from "../../lib/browser-navigate";
  import { casePagePath, caseWorkflowSteps, parseCaseStep, type CaseStepKey } from "../../lib/case-workflow";
  import { createCreditorAnnouncementsApi } from "../../lib/creditor-announcements-api";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../../lib/permissions.svelte";
  import { workspacePath } from "../../lib/route";
  import { getConnectionState, getCurrentWorkspace } from "../../lib/workspace-store.svelte";
  import CaseWorkflowSteps from "./CaseWorkflowSteps.svelte";

  /**
   * 案件工作台：左栏是按办案顺序排列的步骤，右栏直接展开当前步骤的工具。
   * 当前步骤记在 URL（?step=&view=）上，刷新或分享链接都回到同一处。
   * 各工具复用原有组件的页面形态，接口与业务规则不变。
   */
  let { onopenworkbook }: { onopenworkbook?: (workbookId: string) => void } = $props();

  const navigate = createBrowserNavigate(window);
  const workspace = $derived(getCurrentWorkspace());
  const connectionState = $derived(getConnectionState());
  const canWrite = $derived(canWriteSharedStructureFn());
  const isAdmin = $derived(workspace?.role === "admin");

  let step = $state<CaseStepKey>("roster");
  let view = $state<"reconcile" | "interest">("reconcile");
  let progress = $state<{ slug: string; value: CreditorCaseProgress } | null>(null);
  let progressError = $state(false);
  let reloadTick = $state(0);

  const currentProgress = $derived(progress && progress.slug === workspace?.slug ? progress.value : null);
  const steps = $derived(currentProgress ? caseWorkflowSteps(currentProgress) : []);
  const selected = $derived(steps.find(({ key }) => key === step));
  const basePath = $derived(workspace?.slug ? workspacePath(workspace.slug, "case") : "");

  function readLocation() {
    const params = new URLSearchParams(window.location.search);
    step = parseCaseStep(params.get("step"));
    view = params.get("view") === "interest" ? "interest" : "reconcile";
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
    void step;
    void reloadTick;
    if (!slug || connectionState !== "open") return;
    const request = new AbortController();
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

  function go(next: CaseStepKey, nextView?: "interest") {
    if (!basePath) return;
    navigate(casePagePath(basePath, { step: next, view: nextView }));
  }

  function openRosterMeetings() {
    if (workspace?.slug) navigate(`${workspacePath(workspace.slug, "meeting")}?roster=1`);
  }
</script>

<section class="case-workbench">
  <header class="page-head">
    <div>
      <span class="eyebrow">吉吉 · 案件办理</span>
      <h1>{workspace?.name || workspace?.slug || "案件办理"}</h1>
    </div>
    {#if progressError}
      <p class="head-note" role="status">案件进度暂时读取失败，步骤数字可能不是最新。</p>
    {/if}
  </header>

  <div class="layout">
    <nav class="steps-col" aria-label="办案步骤">
      {#if steps.length}
        <CaseWorkflowSteps {steps} variant="nav" selected={step} onselect={(key) => go(key)} />
      {:else}
        <p class="muted">正在读取案件进度…</p>
      {/if}
    </nav>

    <div class="panel-col">
      {#if workspace?.slug && connectionState === "open"}
        {#key workspace.slug}
          <BankruptcyCasePanel canEdit={isAdmin && canWrite} />
        {/key}
      {/if}
      {#if selected}
        <div class="step-intro">
          <h2>{selected.title}</h2>
          <p>{selected.hint}</p>
        </div>
      {/if}

      {#if step === "roster"}
        {#if canWrite}
          <ClaimsImportDialog layout="page" onopen={(id) => onopenworkbook?.(id)} />
        {:else}
          <p class="locked" role="status">导入名册需要工作区管理员权限。</p>
        {/if}
      {:else if step === "announce" && workspace?.slug}
        {#key workspace.slug}
          <CreditorAnnouncementsDialog layout="page" slug={workspace.slug} onclose={() => go("announce")} />
        {/key}
      {:else if step === "collect"}
        {#if canWrite}
          <ClaimsTokenDialog layout="page" />
        {:else}
          <p class="locked" role="status">签发填报链接需要工作区管理员权限。</p>
        {/if}
      {:else if step === "review"}
        {#if canWrite}
          <div class="view-tabs" role="tablist" aria-label="审查对账视图">
            <button type="button" role="tab" aria-selected={view === "reconcile"} onclick={() => go("review")}>并排对账</button>
            <button type="button" role="tab" aria-selected={view === "interest"} onclick={() => go("review", "interest")}>利息重算</button>
          </div>
          {#if view === "interest"}
            <ClaimsInterestDialog layout="page" />
          {:else if workspace?.slug}
            {#key workspace.slug}
              <ClaimsReconcileDialog layout="page" slug={workspace.slug} />
            {/key}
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
  .eyebrow { color: var(--primary); font-size: var(--fs-xs); font-weight: 700; letter-spacing: 0.04em; }
  .page-head h1 { margin: 4px 0 0; color: var(--text-1); font-size: 26px; font-weight: 700; }
  .head-note { margin: 0; color: var(--warning); font-size: var(--fs-sm); }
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
