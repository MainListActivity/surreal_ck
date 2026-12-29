<script lang="ts">
  import WorkspaceLanguagePicker from "../components/WorkspaceLanguagePicker.svelte";
  import type { InitialWorkbooks } from "../lib/initial-workbooks";
  import LazyScreen from "../components/LazyScreen.svelte";
  import SideNav from "../components/SideNav.svelte";
  import WorkspaceTrialReminder from "../components/quota/WorkspaceTrialReminder.svelte";
  import HomeScreen from "./HomeScreen.svelte";
  import TrashScreen from "./TrashScreen.svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import PlaceholderScreen from "./PlaceholderScreen.svelte";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import {
    canWriteSharedStructure as canWriteSharedStructureFn,
    isWorkspaceAdmin as isWorkspaceAdminFn,
  } from "../lib/permissions.svelte";
  import type { WorkspacePage } from "../lib/route";
  import { Lock, Menu, Activity, X } from "@lucide/svelte";
  import { getCurrentWorkspace, getCurrentUser } from "../lib/workspace-store.svelte";
  import { pinWorkbook, readPinnedWorkbooks } from "../lib/workbook-home";
  import type { WorkbookRow } from "../lib/workbooks";
  import type { RiskNotification } from "../lib/risk-notifications";
  import { homeCatalog } from "../lib/i18n/home";

  // workspace 首页 shell：左侧 SideNav + 右侧按 page 切换内容。
  // 已迁功能（首页 workbook 列表）直接可用；未迁页面（模板/仪表盘/个人设置/
  // 回收站）给明确占位，入口不丢——这是 D2-09 删除 web/legacy/ 前的安全阀。
  let {
    firstBooks,
    slug,
    page,
    onopenworkbook,
    onopenaichat,
    onopenrecord,
    onasknotification,
    onopenquota,
    onnavigate,
    onopencontent,
  }: {
    firstBooks?: InitialWorkbooks;
    slug: string;
    page: WorkspacePage;
    onopenworkbook?: (workbookId: string) => void;
    onopenaichat?: () => void;
    onopenrecord?: (target: { workbookId: string; sheetId: string; recordId: string }) => void;
    onasknotification?: (notification: RiskNotification) => void;
    onopenquota?: (slug: string) => void;
    onnavigate?: (page: WorkspacePage) => void;
    onopencontent?: (publicId: string) => void;
  } = $props();

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  const canOpenAdminConsole = $derived(isWorkspaceAdminFn());
  let query = $state("");
  let mobilePanel = $state<"navigation" | "activity" | null>(null);
  function toggleSwitcher() {
    if (window.matchMedia("(max-width: 960px)").matches) mobilePanel = "navigation";
    wsPanelOpen = !wsPanelOpen;
  }
  let wsPanelOpen = $state(false);

  const currentWorkspace = $derived(getCurrentWorkspace());
  const canOpenBilling = $derived(canOpenAdminConsole && currentWorkspace?.slug === slug);
  const dbName = $derived(currentWorkspace?.dbName ?? "");

  let pinnedIds = $state<string[]>([]);

  $effect(() => {
    if (dbName) {
      pinnedIds = readPinnedWorkbooks(localStorage, dbName);
    }
  });

  const pinnedWorkbooks = $derived<WorkbookRow[]>(
    pinnedIds
      .map((id) => workbooksStore.workbooks.find((wb) => wb.id === id))
      .filter((wb): wb is WorkbookRow => wb !== undefined),
  );

  function handlePinWorkbook(id: string) {
    if (!dbName) return;
    pinnedIds = pinWorkbook(localStorage, dbName, id);
  }

  function goHome() {
    onnavigate?.("home");
  }

  const createCopy = $derived($homeCatalog.messages);

  async function createBlankAndOpen() {
    if (!canWriteSharedStructure) {
      onnavigate?.("home");
      return;
    }
    const wb = await workbooksStore.createBlank(createCopy.untitledWorkbook, createCopy.blankNameColumn);
    if (wb) onopenworkbook?.(wb.id);
    else onnavigate?.("home");
  }

  async function moveToTrash(workbook: WorkbookRow) {
    if (!canOpenAdminConsole) return;
    if (!window.confirm($shellCatalog.messages.pages.trashMoveConfirm(workbook.name))) return;
    const ok = await workbooksStore.trash(workbook.id);
    if (!ok) window.alert(workbooksStore.error ?? $shellCatalog.messages.pages.trashMoveFailed);
  }
</script>

<svelte:window onkeydown={(event) => {
  if (event.key === "Escape" && !event.defaultPrevented && !wsPanelOpen) mobilePanel = null;
}} />

<div class="workspace-shell" class:show-nav={mobilePanel === "navigation"} class:show-activity={page === "home" && mobilePanel === "activity"}>
  <div class="mobile-bar">
    <button type="button" aria-expanded={mobilePanel === "navigation"} onclick={() => (mobilePanel = mobilePanel === "navigation" ? null : "navigation")}>
      {#if mobilePanel === "navigation"}<X size={18} />{:else}<Menu size={18} />{/if}
      {$shellCatalog.messages.navigation}
    </button>
    {#if page === "home"}
      <button type="button" aria-expanded={mobilePanel === "activity"} onclick={() => (mobilePanel = mobilePanel === "activity" ? null : "activity")}>
        {#if mobilePanel === "activity"}<X size={18} />{:else}<Activity size={18} />{/if}
        {$shellCatalog.messages.workspaceActivity}
      </button>
    {/if}
    <div class="mobile-language"><WorkspaceLanguagePicker /></div>
  </div>
  <SideNav
    {page}
    {query}
    bind:wsPanelOpen
    {pinnedWorkbooks}
    allWorkbooks={workbooksStore.workbooks}
    onnavigate={(target) => { mobilePanel = null; onnavigate?.(target); }}
    onnewdoc={() => void createBlankAndOpen()}
    onsearchchange={(q) => (query = q)}
    onpinworkbook={handlePinWorkbook}
    onopenworkbook={(id) => onopenworkbook?.(id)}
    {onopenquota}
  />

  <div class="workspace-content" class:meeting-content={page === "meeting"}>
    {#if page === "home" || page === "docs" || page === "dashboard"}
      <WorkspaceTrialReminder {slug} />
    {/if}
    {#if page === "home"}
      <HomeScreen
        {firstBooks}
        {query}
        {pinnedIds}
        onopen={(workbookId) => onopenworkbook?.(workbookId)}
        onpin={handlePinWorkbook}
        ontrash={(workbook) => void moveToTrash(workbook)}
        ontemplates={() => onnavigate?.("templates")}
        onopenaichat={() => onopenaichat?.()}
        onworkspaceclick={toggleSwitcher}
      />
    {:else if page === "docs"}
      <HomeScreen
        {query}
        {pinnedIds}
        onopen={(workbookId) => onopenworkbook?.(workbookId)}
        onpin={handlePinWorkbook}
        ontrash={(workbook) => void moveToTrash(workbook)}
        ontemplates={() => onnavigate?.("templates")}
        onopenaichat={() => onopenaichat?.()}
        onworkspaceclick={toggleSwitcher}
      />
    {:else if page === "templates"}
      <LazyScreen load={() => import("./TemplatesScreen.svelte")}>
        {#snippet children(TemplatesScreen)}
          <TemplatesScreen
            onopen={(workbookId) => onopenworkbook?.(workbookId)}
            onback={goHome}
          />
        {/snippet}
      </LazyScreen>
    {:else if page === "content"}
      <LazyScreen load={() => import("./ContentEntryScreen.svelte")}>
        {#snippet children(ContentEntryScreen)}
          <ContentEntryScreen onopen={(publicId) => onopencontent?.(publicId)} />
        {/snippet}
      </LazyScreen>
    {:else if page === "dashboard"}
      <LazyScreen load={() => import("../features/dashboard/WorkbookDashboardScreen.svelte")}>
        {#snippet children(DashboardScreen)}
          <DashboardScreen workspaceScope />
        {/snippet}
      </LazyScreen>
    {:else if page === "office"}
      <LazyScreen load={() => import("./OfficeScreen.svelte")}>
        {#snippet children(OfficeScreen)}
          <OfficeScreen {slug} />
        {/snippet}
      </LazyScreen>
    {:else if page === "meeting"}
      <LazyScreen load={() => import("../features/meeting/MeetingScreen.svelte")}>
        {#snippet children(MeetingScreen)}
          <MeetingScreen />
        {/snippet}
      </LazyScreen>
    {:else if page === "contacts"}
      {#if currentWorkspace?.slug === slug && dbName && getCurrentUser()?.subject}
        {#key JSON.stringify([dbName, getCurrentUser()?.subject])}
          <LazyScreen load={() => import("../features/collaboration/ContactsScreen.svelte")}>
            {#snippet children(ContactsScreen)}
              <ContactsScreen />
            {/snippet}
          </LazyScreen>
        {/key}
      {/if}
    {:else if page === "case"}
      <LazyScreen load={() => import("../features/case/CaseWorkbenchScreen.svelte")}>
        {#snippet children(CaseWorkbenchScreen)}
          <CaseWorkbenchScreen onopenworkbook={(id) => onopenworkbook?.(id)} />
        {/snippet}
      </LazyScreen>
    {:else if page === "admin"}
      <LazyScreen load={() => import("./WorkspaceSettingsScreen.svelte")}>
        {#snippet children(WorkspaceSettingsScreen)}
          <WorkspaceSettingsScreen />
        {/snippet}
      </LazyScreen>
    {:else if page === "admin-console"}
      {#if canOpenAdminConsole}
        <LazyScreen load={() => import("./AdminConsoleScreen.svelte")}>
          {#snippet children(AdminConsoleScreen)}
            <AdminConsoleScreen />
          {/snippet}
        </LazyScreen>
      {:else}
        <PlaceholderScreen
          icon={Lock}
          title={$shellCatalog.messages.pages.admin}
          desc={$shellCatalog.messages.pages.consoleOnly}
          actionLabel={$shellCatalog.messages.pages.back}
          onaction={goHome}
        />
      {/if}
    {:else if page === "billing"}
      {#key `${slug}:${canOpenBilling}`}
        <LazyScreen load={() => import("./WorkspaceBillingScreen.svelte")}>
          {#snippet children(WorkspaceBillingScreen)}
            <WorkspaceBillingScreen
              {slug}
              workspaceName={currentWorkspace?.slug === slug ? currentWorkspace.name ?? slug : slug}
              canManage={canOpenBilling}
            />
          {/snippet}
        </LazyScreen>
      {/key}
    {:else if page === "settings"}
      <LazyScreen load={() => import("./ProfileScreen.svelte")}>
        {#snippet children(ProfileScreen)}
          <ProfileScreen />
        {/snippet}
      </LazyScreen>
    {:else if page === "trash"}
      <TrashScreen />
    {/if}
  </div>
  {#if page === "home"}
    <LazyScreen load={() => import("../components/ActivityPanel.svelte")}>
      {#snippet children(ActivityPanel)}
        <ActivityPanel {slug} {onopenrecord} onaskai={onasknotification} />
      {/snippet}
    </LazyScreen>
  {/if}
</div>

<style>
  .mobile-bar { display: none; }
  .workspace-shell {
    display: flex;
    height: 100vh;
    overflow: hidden;
  }

  .workspace-content {
    display: flex;
    flex: 1;
    min-width: 0;
    flex-direction: column;
    overflow: hidden;
  }

  .meeting-content {
    overflow-y: auto;
  }

  @media (max-width: 960px) {
    .workspace-shell { flex: 1; min-height: 0; flex-direction: column; }
    .mobile-bar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 4px; padding: 4px 12px; background: var(--surface); border-bottom: 1px solid var(--border); }
    .mobile-language :global(select) { min-height: 40px; }
    .mobile-bar button { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 10px; color: var(--brand-strong); border: none; border-radius: 8px; background: transparent; }
    .mobile-bar button[aria-expanded="true"] { background: var(--primary-light); }
    .workspace-content { min-height: 0; }
    .workspace-shell:not(.show-nav) :global(.side-nav),
    .workspace-shell:not(.show-activity) :global(.activity-panel),
    .show-nav .workspace-content, .show-activity .workspace-content { display: none; }
    .workspace-shell :global(.side-nav), .workspace-shell :global(.activity-panel) { width: 100%; height: auto; min-height: 0; flex: 1; }
  }
</style>
