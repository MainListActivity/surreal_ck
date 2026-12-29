<script module lang="ts">
  import { dashboardStore } from "../features/dashboard/lib/dashboard-store.svelte";
  import { editorUi } from "../features/editor/lib/editor-ui.svelte";
  import { editorStore } from "../lib/editor-store.svelte";

  export function editorTitleFields() {
    return {
      loadedWorkbookId: editorStore.workbook?.id,
      workbookName: editorStore.workbook?.name,
      activeSheetId: editorStore.activeSheetId,
      sheetName: editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId)?.label ?? null,
      dashboardWorkbookId: dashboardStore.workbookId,
      dashboardTitle: dashboardStore.activePage?.title,
      editorPageKind: editorUi.pageKind,
    };
  }
</script>

<script lang="ts">
  import LazyScreen from "../components/LazyScreen.svelte";
  import { localeTag } from "../lib/i18n/locale";
  import { clipboardStatusText, editorCatalog } from "../lib/i18n/editor";
  import { onMount, untrack } from "svelte";
  import EmptyState from "../components/EmptyState.svelte";
  import { Grid3x3 } from "@lucide/svelte";
  import EditorTopbar from "../features/editor/EditorTopbar.svelte";
  import EditorToolbar from "../features/editor/EditorToolbar.svelte";
  import EditorWorkbookNav from "../features/editor/EditorWorkbookNav.svelte";
  import RightPanel from "../features/editor/RightPanel.svelte";
  import { getTool } from "../features/editor/registries/tools";
  import { getView } from "../features/editor/registries/views";
  import { createEditorRouteController } from "../lib/editor-route-controller";
  import { editorPath, type Route } from "../lib/route";
  import { referenceCache } from "../lib/reference-cache.svelte";
  import { getSurreal } from "../lib/surreal";
  import { recordIdentityEquals } from "../lib/record-id";
  import { monitorWorkbookLifecycle, type WorkbookLifecycle } from "../lib/workbook-lifecycle";
  import { isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { isWorkspaceWriteLocked } from "../lib/workspace-store.svelte";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import { isInsideEditorPopupTarget } from "../features/editor/lib/editor-ui";
  import { toolPanelFocus } from "../features/editor/lib/tool-panel-focus";

  const copy = $derived($editorCatalog.messages);

  type Props = {
    slug: string;
    workbookId: string;
    sheetId?: string | null;
    onback?: () => void;
    onroute?: (path: string) => void;
    onavailabilitychange?: (available: boolean) => void;
    selectedRecordId?: string | null;
  };

  let { slug, workbookId, sheetId = null, selectedRecordId = null, onback, onroute, onavailabilitychange }: Props = $props();
  let viewportWidth = $state(1440);
  const scope = $derived(`${slug}/${workbookId}`);
  let checked = $state<{ scope: string; status: WorkbookLifecycle }>({ scope: "", status: "checking" });
  const lifecycle = $derived(checked.scope === scope ? checked.status : "checking");
  let watch: ReturnType<typeof monitorWorkbookLifecycle> | undefined;
  let openedScope = $state<string | null>(null);
  let openedRoute = "";
  let retryingRead = $state.raw<{ key: string } | null>(null);
  let restoring = $state(false);
  let watchRetry = $state(0);
  let restoreFailed = $state(false);
  const canRestore = $derived(isWorkspaceAdmin() && !isWorkspaceWriteLocked());

  function closeEditorUi() {
    editorUi.closeAllPopups();
    editorUi.closeFieldEditor();
    editorUi.showShare = false;
    editorUi.showTemplateImport = false;
    editorUi.showDataCheck = false;
    editorUi.panelOpen = false;
    editorUi.closeReferencePanel();
  }

  $effect(() => {
    const key = scope;
    const id = workbookId;
    void watchRetry;
    checked = { scope: key, status: "checking" };
    restoring = false;
    restoreFailed = false;
    try {
      const monitor = untrack(() => monitorWorkbookLifecycle(getSurreal(), id, (status) => {
        if ((status === "trash" || status === "missing") && openedScope === key) {
          // End this editor's unsent work in the notification turn, before a
          // later restore or asynchronous component teardown can revive it.
          editorStore.reset(true);
          void routeController.open({ kind: "home" });
          openedScope = null;
          openedRoute = "";
          closeEditorUi();
        }
        checked = { scope: key, status };
      }));
      watch = monitor;
      return () => { monitor.stop(); if (watch === monitor) watch = undefined; };
    } catch {
      checked = { scope: key, status: "unverified" };
    }
  });

  $effect(() => onavailabilitychange?.(lifecycle === "active"));

  async function restoreWorkbook() {
    if (lifecycle !== "trash" || !canRestore || restoring) return;
    const id = workbookId;
    const key = scope;
    restoring = true;
    restoreFailed = false;
    try {
      const restored = await workbooksStore.restore(id);
      if (key !== scope) return;
      restoreFailed = !restored;
      watch?.retry();
    } finally {
      if (key === scope) restoring = false;
    }
  }


  const routeController = createEditorRouteController({
    loadWorkbook: (id, nextSheetId) => editorStore.loadWorkbook(id, nextSheetId),
    switchSheet: (nextSheetId) => editorStore.switchSheet(nextSheetId),
    resetEditor: () => {
      editorStore.reset();
      editorUi.selectRow(null);
    },
    enterSheetPage: () => {
      editorUi.pageKind = "sheet";
      editorUi.dashboardPageId = null;
    },
  });

  async function retryWorkbookRead() {
    const key = `${scope}/${sheetId ?? ""}`;
    if (lifecycle !== "active" || openedRoute !== key || openedScope !== scope
      || editorStore.loading || !editorStore.error || editorStore.confirmedNoSheets
      || retryingRead?.key === key) return;
    const retry = { key };
    retryingRead = retry;
    try {
      await editorStore.retryWorkbookRead(workbookId, sheetId ?? undefined);
    } finally {
      if (retryingRead === retry) retryingRead = null;
    }
  }

  const currentView = $derived(getView(editorUi.view));
  const activeToolEntry = $derived(
    editorUi.activeTool ? getTool(editorUi.activeTool) ?? null : null,
  );
  const toolOverlayStyle = $derived.by(() => {
    const anchor = editorUi.activeToolAnchor;
    const tool = activeToolEntry;
    if (!anchor || !tool) return "";

    const panelWidth = Math.min(tool.panelWidth ?? 360, viewportWidth - 24);
    const left = Math.max(12, Math.min(anchor.left, viewportWidth - panelWidth - 12));
    const top = anchor.top + anchor.height + 8;
    const minWidth = Math.max(anchor.width, Math.min(panelWidth, 240));

    return `left:${Math.round(left)}px;top:${Math.round(top)}px;width:${Math.round(panelWidth)}px;min-width:${Math.round(minWidth)}px;`;
  });

  $effect(() => {
    const route: Route = { kind: "editor", slug, workbookId, sheetId };
    const key = scope;
    const status = lifecycle;
    untrack(() => {
      if (status === "trash" || status === "missing") {
        if (openedScope === key) void routeController.open({ kind: "home" });
        openedScope = null;
        openedRoute = "";
        closeEditorUi();
        return;
      }
      if (status !== "active") return;
      const nextRoute = `${key}/${sheetId ?? ""}`;
      if (openedRoute === nextRoute) return;
      retryingRead = null;
      openedRoute = nextRoute;
      openedScope = key;
      void routeController.open(route);
    });
  });

  $effect(() => {
    const selected = lifecycle === "active" && selectedRecordId
      ? editorStore.rows.find((row) => recordIdentityEquals(row.id, selectedRecordId)) : undefined;
    if (selected) {
      editorUi.selectRow(selected.id);
      editorUi.openPanel("detail");
    }
  });

  // workbook 数据就绪后预取该 workbook 的 dashboard 页（直连列表 + 首页聚合）。
  $effect(() => {
    const currentWorkbookId = editorStore.workbook?.id;
    if (lifecycle !== "active" || !currentWorkbookId) return;
    untrack(() => {
      void dashboardStore.open({ workbookId: currentWorkbookId });
    });
  });

  $effect(() => {
    if (lifecycle !== "active") return;
    const targets = editorStore.columns.flatMap(column =>
      column.fieldType === "reference" && column.referenceTable ? [column.referenceTable] : [],
    );
    if (targets.length) return untrack(() => referenceCache.watch(getSurreal(), targets));
  });

  function handleGlobalPointer(event: MouseEvent) {
    if (isInsideEditorPopupTarget(event.target)) return;
    editorUi.closeAllPopups();
  }

  function handleSwitchSheet(nextSheetId: string) {
    onroute?.(editorPath(slug, workbookId, nextSheetId));
  }

  onMount(() => {
    viewportWidth = window.innerWidth;
    const handleResize = () => {
      viewportWidth = window.innerWidth;
    };
    document.addEventListener("mousedown", handleGlobalPointer);
    window.addEventListener("resize", handleResize);
    return () => {
      document.removeEventListener("mousedown", handleGlobalPointer);
      window.removeEventListener("resize", handleResize);
    };
  });
</script>

{#if lifecycle !== "active"}
  <section class="lifecycle-notice" role="status" lang={localeTag($editorCatalog.language)}>
    {#if lifecycle === "trash"}
      <strong>{copy.workbookInTrash}</strong>
      <span>{copy.readOnly}</span>
      {#if isWorkspaceAdmin()}
        <button type="button" disabled={!canRestore || restoring} onclick={() => void restoreWorkbook()}>{restoring ? copy.saving : copy.restoreWorkbook}</button>
        {#if restoreFailed}<span role="alert">{copy.restoreWorkbookFailed}</span>{/if}
      {/if}
    {:else if lifecycle === "missing"}
      <strong>{copy.workbookUnavailable}</strong>
    {:else if lifecycle === "unverified"}
      <strong>{copy.workbookLifecycleUnverified}</strong>
      <button type="button" onclick={() => { if (watch) watch.retry(); else watchRetry++; }}>{copy.retryWorkbookLifecycle}</button>
    {:else}
      <strong>{copy.checkingWorkbookLifecycle}</strong>
    {/if}
    <button type="button" onclick={() => onback?.()}>{copy.returnWorkspaceHome}</button>
  </section>
{/if}
{#if lifecycle === "active" || ((lifecycle === "checking" || lifecycle === "unverified") && openedScope === scope)}
<section class="editor" lang={localeTag($editorCatalog.language)} inert={lifecycle !== "active"}>
  <EditorTopbar workbookName={editorStore.workbook?.name ?? workbookId} {onback} />

  <div class="body">
    <EditorWorkbookNav onswitchsheet={handleSwitchSheet} />
    <div class="main-view">
      {#if editorStore.loading}
        <div class="body-state">{copy.loadingWorkbook}</div>
      {:else if editorStore.error && !editorStore.confirmedNoSheets}
        <div class="body-state error" role="alert">
          <span>{copy.workbookReadFailed}</span>
          <button type="button" disabled={retryingRead?.key === `${scope}/${sheetId ?? ""}`} onclick={() => void retryWorkbookRead()}>{copy.retryWorkbookRead}</button>
        </div>
      {:else if !editorStore.activeSheetId}
        <div class="body-state">
          <EmptyState icon={Grid3x3} title={copy.noData} desc={copy.noSheets} />
        </div>
      {:else if editorUi.pageKind === "dashboard"}
        <LazyScreen load={() => import("../features/dashboard/WorkbookDashboardScreen.svelte")}>
          {#snippet children(WorkbookDashboardScreen)}
            <WorkbookDashboardScreen />
          {/snippet}
        </LazyScreen>
      {:else}
        <EditorToolbar />
        {#if currentView}
          {@const ViewComponent = currentView.component}
          <ViewComponent />
        {/if}
      {/if}
    </div>

    {#if activeToolEntry}
      <div
        class="tool-overlay"
        class:has-panel={!!activeToolEntry.panel}
        role="presentation"
        style={toolOverlayStyle}
        onmousedown={(event) => event.stopPropagation()}
      >
        {#if activeToolEntry.panel}
          {@const tool = activeToolEntry}
          {#key tool.id}
            <LazyScreen load={activeToolEntry.panel}>
              {#snippet children(ToolPanel)}
                <div use:toolPanelFocus={tool.id}>
                  <ToolPanel />
                </div>
              {/snippet}
            </LazyScreen>
          {/key}
        {:else}
          <span class="tool-overlay-text" role="status">{clipboardStatusText(editorUi.clipboardStatus, $editorCatalog)}</span>
        {/if}
      </div>
    {/if}

    <RightPanel />
  </div>
</section>
{/if}

{#if lifecycle === "active"}
<!-- 首次打开才加载，之后保留实例，让弹窗自己处理关闭、草稿和进行中的任务。 -->
<LazyScreen enabled={!!editorUi.editingFieldKey} load={() => import("../features/editor/modals/FieldsModal.svelte")}>
  {#snippet children(FieldsModal)}<FieldsModal />{/snippet}
</LazyScreen>
<LazyScreen enabled={!!editorUi.showShare} load={() => import("../features/editor/modals/ShareModal.svelte")}>
  {#snippet children(ShareModal)}<ShareModal />{/snippet}
</LazyScreen>
<LazyScreen enabled={!!editorUi.showTemplateImport} load={() => import("../features/editor/modals/TemplateSheetImportDialog.svelte")}>
  {#snippet children(TemplateSheetImportDialog)}<TemplateSheetImportDialog />{/snippet}
</LazyScreen>
<LazyScreen enabled={!!editorUi.showDataCheck} load={() => import("../features/editor/modals/DataCheckDialog.svelte")}>
  {#snippet children(DataCheckDialog)}<DataCheckDialog />{/snippet}
</LazyScreen>
{/if}

<style>
  .lifecycle-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 18px 24px;
    color: var(--text-1);
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .lifecycle-notice button {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 12px;
    background: var(--surface);
    color: var(--text-1);
  }
  .lifecycle-notice button:disabled { opacity: .55; }
  .editor {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    overflow: hidden;
    background: var(--surface);
  }

  .body {
    position: relative;
    display: flex;
    min-height: 0;
    flex: 1;
    overflow: hidden;
  }

  .main-view {
    display: flex;
    min-width: 0;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    overflow: hidden;
  }

  .tool-overlay {
    position: fixed;
    z-index: 20;
    max-height: min(420px, calc(100vh - 120px));
    overflow: auto;
    border: 1px solid rgba(219, 226, 236, .95);
    border-radius: 8px;
    background: rgba(255, 255, 255, .98);
    box-shadow:
      0 24px 48px rgba(15, 23, 42, .14),
      0 8px 20px rgba(15, 23, 42, .08);
    backdrop-filter: blur(16px);
  }

  .tool-overlay:not(.has-panel) {
    display: flex;
    height: 28px;
    max-height: 28px;
    align-items: center;
    padding: 0 14px;
    border-radius: 8px;
    background: #f7f8fa;
    box-shadow: 0 8px 18px rgba(15, 23, 42, .08);
  }

  .tool-overlay-text {
    color: var(--text-3);
    font-size: 11px;
  }

  .body-state {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    color: var(--text-3);
    font-size: 13px;
  }

  .body-state.error {
    color: var(--error);
    flex-direction: column;
    gap: 10px;
  }
  .body-state.error button {
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    cursor: pointer;
  }
  .body-state.error button:disabled { opacity: .55; cursor: default; }
</style>
