<script lang="ts">
  import LazyScreen from "../components/LazyScreen.svelte";
  import SideNav from "../components/SideNav.svelte";
  import ActivityPanel from "../components/ActivityPanel.svelte";
  import { dashboardStore } from "../features/dashboard/lib/dashboard-store.svelte";
  import HomeScreen from "./HomeScreen.svelte";
  import { shellCatalog } from "../lib/i18n/shell";
  import PlaceholderScreen from "./PlaceholderScreen.svelte";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import {
    canWriteSharedStructure as canWriteSharedStructureFn,
    isWorkspaceAdmin as isWorkspaceAdminFn,
  } from "../lib/permissions.svelte";
  import type { WorkspacePage } from "../lib/route";
  import { Lock, Trash2 } from "@lucide/svelte";
  import { getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import { pinWorkbook, readPinnedWorkbooks } from "../lib/workbook-home";
  import type { WorkbookRow } from "../lib/workbooks";
  import type { RiskNotification } from "../lib/risk-notifications";
  import { homeCatalog } from "../lib/i18n/home";

  // workspace 首页 shell：左侧 SideNav + 右侧按 page 切换内容。
  // 已迁功能（首页 workbook 列表）直接可用；未迁页面（模板/仪表盘/个人设置/
  // 回收站）给明确占位，入口不丢——这是 D2-09 删除 web/legacy/ 前的安全阀。
  let {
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

  $effect(() => {
    if (page === "dashboard") {
      void dashboardStore.open({});
    }
  });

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
</script>

<div class="workspace-shell">
  <SideNav
    {page}
    {query}
    bind:wsPanelOpen
    {pinnedWorkbooks}
    allWorkbooks={workbooksStore.workbooks}
    onnavigate={(target) => onnavigate?.(target)}
    onnewdoc={() => void createBlankAndOpen()}
    onsearchchange={(q) => (query = q)}
    onpinworkbook={handlePinWorkbook}
    onopenworkbook={(id) => onopenworkbook?.(id)}
    {onopenquota}
  />

  <div class="workspace-content" class:meeting-content={page === "meeting"}>
    {#if page === "home"}
      <HomeScreen
        {query}
        {pinnedIds}
        onopen={(workbookId) => onopenworkbook?.(workbookId)}
        onpin={handlePinWorkbook}
        ontemplates={() => onnavigate?.("templates")}
        onopenaichat={() => onopenaichat?.()}
        onworkspaceclick={() => (wsPanelOpen = !wsPanelOpen)}
      />
    {:else if page === "docs"}
      <HomeScreen
        {query}
        {pinnedIds}
        onopen={(workbookId) => onopenworkbook?.(workbookId)}
        onpin={handlePinWorkbook}
        ontemplates={() => onnavigate?.("templates")}
        onopenaichat={() => onopenaichat?.()}
        onworkspaceclick={() => (wsPanelOpen = !wsPanelOpen)}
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
          <DashboardScreen />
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
      <PlaceholderScreen
        icon={Trash2}
        title={$shellCatalog.messages.pages.trashTitle}
        desc={$shellCatalog.messages.pages.trashDesc}
        actionLabel={$shellCatalog.messages.pages.back}
        onaction={goHome}
      />
    {/if}
  </div>
  {#if page === "home"}
    <ActivityPanel {slug} {onopenrecord} onaskai={onasknotification} />
  {/if}
</div>

<style>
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
</style>
