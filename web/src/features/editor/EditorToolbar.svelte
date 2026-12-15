<script lang="ts">
  import { editorCatalog } from "../../lib/i18n/editor";
  import { SearchCheck, Upload } from "@lucide/svelte";
  import { editorStore } from "../../lib/editor-store.svelte";
  import { editorUi } from "./lib/editor-ui.svelte";
  import { viewRegistry } from "./registries/views";
  import { toolRegistry, getTool } from "./registries/tools";

  const copy = $derived($editorCatalog.messages);

  const selectedCount = $derived(editorUi.selectedRowId ? 1 : 0);

  function badgeFor(toolId: string): number {
    const vp = editorStore.viewParams;
    if (toolId === "filter") return vp.filters?.length ?? 0;
    if (toolId === "sort") return vp.sorts?.length ?? 0;
    if (toolId === "fields") return vp.hiddenFields?.length ?? 0;
    if (toolId === "group") return vp.groupBy ? 1 : 0;
    return 0;
  }

  async function clickTool(toolId: string, event: MouseEvent) {
    event.stopPropagation();
    const tool = getTool(toolId);
    if (tool?.command) {
      await tool.command();
      return;
    }
    const target = event.currentTarget;
    const rect = target instanceof HTMLElement ? target.getBoundingClientRect() : null;
    editorUi.toggleTool(
      toolId,
      rect
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : undefined,
    );
  }
</script>

<div class="toolbar">
  <div class="view-tabs">
    {#each viewRegistry as item}
      <button class:active={editorUi.view === item.id} onclick={() => (editorUi.view = item.id)}>
        <item.icon size={13} />{copy[item.labelKey]}
      </button>
    {/each}
  </div>
  <span class="divider"></span>
  {#each toolRegistry as action}
    {@const badge = badgeFor(action.id)}
    <button
      class="tool-btn"
      data-editor-tool={action.id}
      aria-expanded={editorUi.activeTool === action.id}
      class:active={editorUi.activeTool === action.id}
      class:applied={badge > 0}
      onclick={(event) => clickTool(action.id, event)}
    >
      <action.icon size={13} />{copy[action.labelKey]}
      {#if badge > 0}<span class="badge">{badge}</span>{/if}
    </button>
  {/each}
  <div class="toolbar-fill"></div>
  <button
    class="tool-btn"
    title={copy.importFormat}
    disabled={!editorStore.activeSheetId || editorStore.saving}
    onclick={() => (editorUi.showTemplateImport = true)}
  >
    <Upload size={13} />{copy.importFile}
  </button>
  <span class="format-hint" title={`${copy.importFormat} ${copy.exportFormat}`}>
    {copy.importExportFormats}
  </span>
  <button
    class="tool-btn"
    disabled={!editorStore.workbook?.id || editorStore.saving}
    onclick={() => (editorUi.showDataCheck = true)}
  >
    <SearchCheck size={13} />{copy.dataCheck}
  </button>
  {#if selectedCount > 0}
    <span class="selected-hint">{copy.selectedRows(selectedCount)}</span>
  {/if}
</div>

<style>
  .toolbar {
    display: flex;
    min-height: 40px;
    flex-shrink: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    white-space: nowrap;
  }

  .toolbar > :not(.toolbar-fill) {
    flex-shrink: 0;
  }

  .divider {
    width: 1px;
    height: 20px;
    background: var(--border);
  }

  .view-tabs {
    display: flex;
    align-self: stretch;
    flex-wrap: wrap;
    max-width: 100%;
  }

  .view-tabs button,
  .toolbar > button {
    display: flex;
    height: 28px;
    align-items: center;
    gap: 5px;
    padding: 0 9px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
  }

  .view-tabs button {
    position: relative;
    height: 40px;
    border-radius: 0;
  }

  .view-tabs button.active {
    color: var(--primary);
    font-weight: 650;
  }

  .view-tabs button.active::after {
    position: absolute;
    right: 10px;
    bottom: 0;
    left: 10px;
    height: 2px;
    background: var(--primary);
    content: "";
  }

  .tool-btn.active {
    border: 1px solid var(--primary);
    background: var(--primary-light);
    color: var(--primary);
  }

  .tool-btn.applied {
    color: var(--primary);
  }

  .badge {
    display: inline-flex;
    min-width: 14px;
    height: 14px;
    padding: 0 4px;
    align-items: center;
    justify-content: center;
    border-radius: 7px;
    background: var(--primary);
    color: #fff;
    font-size: 11px;
    font-weight: 600;
    margin-left: 2px;
  }

  .toolbar-fill {
    flex: 1;
  }

  .selected-hint {
    margin-right: 8px;
    color: var(--text-3);
    font-size: 11px;
  }

  .format-hint {
    color: var(--text-3);
    font-size: 11px;
    white-space: nowrap;
  }

  .tool-btn:disabled {
    opacity: .55;
    cursor: not-allowed;
  }

  @media (max-width: 960px) {
    .toolbar, .view-tabs { flex-wrap: nowrap; }
    .toolbar { overflow-x: auto; padding: 4px 8px; }
    .view-tabs { max-width: none; }
    .view-tabs button, .toolbar > button { min-height: 40px; flex-shrink: 0; }
  }
</style>
