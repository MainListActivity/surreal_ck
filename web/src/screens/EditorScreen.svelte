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
  import { toolPanelFocus } from "../features/editor/lib/tool-panel-focus";

  const copy = $derived($editorCatalog.messages);

  type Props = {
    slug: string;
    workbookId: string;
    sheetId?: string | null;
    onback?: () => void;
    onroute?: (path: string) => void;
    selectedRecordId?: string | null;
  };

  let { slug, workbookId, sheetId = null, selectedRecordId = null, onback, onroute }: Props = $props();
  let viewportWidth = $state(1440);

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
    untrack(() => {
      void routeController.open(route);
    });
  });

  $effect(() => {
    if (selectedRecordId && editorStore.rows.some((row) => row.id === selectedRecordId)) {
      editorUi.selectRow(selectedRecordId as import("@surreal-ck/shared").RecordIdString);
      editorUi.openPanel("detail");
    }
  });

  // workbook 数据就绪后预取该 workbook 的 dashboard 页（直连列表 + 首页聚合）。
  $effect(() => {
    const currentWorkbookId = editorStore.workbook?.id;
    if (!currentWorkbookId) return;
    untrack(() => {
      void dashboardStore.open({ workbookId: currentWorkbookId });
    });
  });

  $effect(() => {
    const targets = editorStore.columns.flatMap(column =>
      column.fieldType === "reference" && column.referenceTable ? [column.referenceTable] : [],
    );
    if (targets.length) return untrack(() => referenceCache.watch(getSurreal(), targets));
  });

  function handleGlobalPointer(event: MouseEvent) {
    const target = event.target;
    if (
      target instanceof HTMLElement
      && target.closest(".menu-wrap, .tool-overlay, .tool-btn, .field-menu, .row-menu, .select-menu, .select-trigger")
    ) return;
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

<section class="editor" lang={localeTag($editorCatalog.language)}>
  <EditorTopbar workbookName={editorStore.workbook?.name ?? workbookId} {onback} />

  <div class="body">
    <EditorWorkbookNav onswitchsheet={handleSwitchSheet} />
    <div class="main-view">
      {#if editorStore.loading}
        <div class="body-state">{copy.loadingWorkbook}</div>
      {:else if editorStore.error}
        <div class="body-state error">{$editorCatalog.language === "zh" ? editorStore.error : copy.loadFailed}</div>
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

<style>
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
  }
</style>
