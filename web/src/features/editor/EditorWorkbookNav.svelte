<script lang="ts">
  import type { EditorRenameOutcome } from "./lib/editor-structure.svelte";
  import { editorCatalog } from "../../lib/i18n/editor";
  import { tick } from "svelte";
  import { ChevronRight, ChevronLeft, Grid3x3, Coins, Pencil, Check, X } from "@lucide/svelte";
  import { dashboardStore } from "../dashboard/lib/dashboard-store.svelte";
  import { editorStore } from "../../lib/editor-store.svelte";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../../lib/permissions.svelte";
  import { editorUi } from "./lib/editor-ui.svelte";
  import { renameSheetLabel, sheetDisplayLabel, sheetRenameError } from "./lib/editor-structure.svelte";
  import type { SheetMeta } from "../../lib/editor-store.svelte";

  const copy = $derived($editorCatalog.messages);

  let { onswitchsheet }: { onswitchsheet?: (sheetId: string) => void } = $props();

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());

  let collapsed = $state(typeof window !== "undefined" && window.matchMedia("(max-width: 960px)").matches);
  let renamingSheetId = $state<string | null>(null);
  let renameDraft = $state("");
  let committingRename = $state(false);
  let renameError = $state<Extract<EditorRenameOutcome, { ok: false }> | null>(null);
  let renameInputEl = $state<HTMLInputElement | null>(null);

  async function openSheet(sheetId: string) {
    editorUi.pageKind = "sheet";
    editorUi.dashboardPageId = null;
    if (editorStore.activeSheetId === sheetId) return;
    editorUi.selectRow(null);
    if (onswitchsheet) {
      onswitchsheet(sheetId);
      return;
    }
    await editorStore.switchSheet(sheetId);
  }

  async function openDashboard(pageId: string) {
    editorUi.pageKind = "dashboard";
    editorUi.dashboardPageId = pageId;
    if (dashboardStore.activePageId !== pageId) {
      await dashboardStore.selectPage(pageId);
    }
  }

  async function startRenameSheet(event: MouseEvent, sheet: SheetMeta, label: string) {
    event.stopPropagation();
    if (!canWriteSharedStructure) return;
    renamingSheetId = sheet.id;
    renameDraft = label;
    renameError = null;
    await tick();
    renameInputEl?.focus();
    renameInputEl?.select();
  }

  function cancelRenameSheet() {
    renamingSheetId = null;
    renameDraft = "";
    renameError = null;
  }

  async function commitRenameSheet() {
    if (!renamingSheetId || committingRename) return;
    const id = renamingSheetId;
    const next = renameDraft.trim();
    const current = editorStore.sheets.find((sheet) => sheet.id === id);
    if (current && next === current.label) {
      cancelRenameSheet();
      return;
    }
    committingRename = true;
    renameError = null;
    // 改名与结构变更串行执行：改名没落库前，加列 / 加记录不会启动（JJI-009）。
    const outcome = await renameSheetLabel(id, next);
    committingRename = false;
    if (outcome.ok) {
      cancelRenameSheet();
      return;
    }
    // 失败时保留待提交名称并明确报错，不静默丢弃（JJI-009）。
    renameError = outcome;
  }

  function handleRenameKeydown(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitRenameSheet();
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelRenameSheet();
    }
  }

  function toggleCollapsed() {
    collapsed = !collapsed;
  }
</script>

<aside class="workbook-nav" class:collapsed>
  {#if collapsed}
    <button
      type="button"
      class="collapsed-trigger"
      title={copy.expandSidebarHint}
      aria-label={copy.expandSidebar}
      onclick={toggleCollapsed}
    >
      <ChevronRight size={16} />
      <span class="collapsed-hint">{copy.expand}</span>
    </button>
  {:else}
    <div class="nav-header">
      <span class="nav-header-title">{copy.sidebar}</span>
      <button class="icon-btn collapse-btn-inline" title={copy.collapseSidebar} onclick={toggleCollapsed}>
        <ChevronLeft size={14} />
      </button>
    </div>

    <div class="section">
      <div class="section-head">
        <span>{copy.smartTable}</span>
      </div>

      <div class="item-list">
        {#if editorStore.sheets.length === 0}
          <div class="empty-hint">{copy.noTables}</div>
        {/if}
        {#each editorStore.sheets as sheet, index (sheet.id)}
          {@const label = sheetDisplayLabel(sheet.id, sheet.label || copy.fallbackTableName(index + 1))}
          {@const renameFailure = sheetRenameError(sheet.id)}
          {#if renamingSheetId === sheet.id}
            <div
              class="nav-item editing"
              class:active={editorUi.pageKind === "sheet" && editorStore.activeSheetId === sheet.id}
            >
              <Grid3x3 size={15} />
              <input
                bind:this={renameInputEl}
                bind:value={renameDraft}
                disabled={committingRename}
                aria-label={copy.tableName}
                onblur={() => void commitRenameSheet()}
                onkeydown={handleRenameKeydown}
              />
              <button
                type="button"
                class="item-icon"
                title={copy.saveName}
                aria-label={copy.saveName}
                disabled={committingRename}
                onmousedown={(event) => event.preventDefault()}
                onclick={() => void commitRenameSheet()}
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                class="item-icon"
                title={copy.cancelRename}
                aria-label={copy.cancelRename}
                disabled={committingRename}
                onmousedown={(event) => event.preventDefault()}
                onclick={cancelRenameSheet}
              >
                <X size={13} />
              </button>
            </div>
            {#if renameError}
              <p class="rename-error" role="alert">{$editorCatalog.language === "zh" ? renameError.error : copy[renameError.code]}</p>
            {/if}
          {:else}
            <div
              class="nav-item"
              class:active={editorUi.pageKind === "sheet" && editorStore.activeSheetId === sheet.id}
              role="button"
              tabindex="0"
              onclick={() => void openSheet(sheet.id)}
              ondblclick={(event) => void startRenameSheet(event, sheet, label)}
              onkeydown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  void openSheet(sheet.id);
                }
              }}
              title={canWriteSharedStructure ? copy.doubleClickTable(label) : label}
            >
              <Grid3x3 size={15} />
              <span>{label}</span>
              {#if renameFailure}
                <span class="rename-badge" title={$editorCatalog.language === "zh" ? renameFailure : copy.renameTableFailed} aria-label={$editorCatalog.language === "zh" ? renameFailure : copy.renameTableFailed}>!</span>
              {/if}
              {#if canWriteSharedStructure}
                <button
                  type="button"
                  class="item-icon rename-trigger"
                  title={copy.renameTable}
                  aria-label={copy.renameTable}
                  onmousedown={(event) => event.preventDefault()}
                  onclick={(event) => void startRenameSheet(event, sheet, label)}
                >
                  <Pencil size={13} />
                </button>
              {/if}
            </div>
          {/if}
        {/each}
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <span>{copy.dashboard}</span>
        <button
          class="icon-btn"
          title={copy.openDashboard}
          onclick={() => {
            editorUi.pageKind = "dashboard";
            editorUi.dashboardPageId = dashboardStore.activePageId;
          }}
        >
          <ChevronRight size={14} />
        </button>
      </div>

      <div class="item-list">
        {#if dashboardStore.pages.length === 0}
          <div class="empty-hint">{copy.noDashboards}</div>
        {/if}
        {#each dashboardStore.pages as page (page.id)}
          <div
            class="nav-item"
            class:active={editorUi.pageKind === "dashboard" && editorUi.dashboardPageId === page.id}
            role="button"
            tabindex="0"
            onclick={() => void openDashboard(page.id)}
            onkeydown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void openDashboard(page.id);
              }
            }}
            title={page.title}
          >
            <Coins size={15} />
            <span>{page.title}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</aside>

<style>
  .workbook-nav {
    display: flex;
    width: 220px;
    flex-shrink: 0;
    flex-direction: column;
    gap: 18px;
    padding: 16px 12px;
    border-right: 1px solid var(--border);
    background: var(--surface);
    overflow: auto;
    transition: width .18s ease;
    position: relative;
  }

  .workbook-nav.collapsed {
    width: 36px;
    padding: 0;
    align-items: stretch;
    gap: 0;
  }

  .collapsed-trigger {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    padding: 16px 0;
    width: 100%;
    border: 0;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
  }

  .collapsed-trigger:hover {
    background: var(--primary-light);
    color: var(--primary);
  }

  .collapsed-trigger:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }

  .collapsed-hint {
    writing-mode: vertical-rl;
    font-size: 11px;
    letter-spacing: .12em;
  }

  .nav-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
    margin-bottom: -4px;
  }

  .nav-header-title {
    color: var(--text-3);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .08em;
  }

  .collapse-btn-inline {
    color: var(--text-3);
  }

  .section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: var(--text-3);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .08em;
    padding: 0 4px;
  }

  .item-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .nav-item {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 0;
    border-radius: 12px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
    user-select: none;
  }

  .nav-item:hover {
    background: var(--soft);
    color: var(--text-1);
  }

  .nav-item.active {
    background: var(--primary-light);
    color: var(--primary);
    font-weight: 650;
  }

  .nav-item span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .nav-item.editing {
    cursor: default;
  }

  .nav-item input {
    min-width: 0;
    height: 24px;
    flex: 1;
    border: 1px solid var(--primary);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 13px;
    padding: 0 6px;
    outline: 0;
  }

  .item-icon {
    display: inline-flex;
    width: 24px;
    height: 24px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }

  .item-icon:hover:not(:disabled) {
    background: var(--primary-light);
  }

  .item-icon:disabled {
    cursor: default;
    opacity: .55;
  }

  .rename-trigger {
    opacity: 0;
  }

  .nav-item:hover .rename-trigger,
  .nav-item:focus-within .rename-trigger {
    opacity: 1;
  }

  .empty-hint {
    padding: 10px 12px;
    color: var(--text-3);
    font-size: 12px;
  }

  .rename-error {
    margin: 2px 0 4px 34px;
    color: var(--error);
    font-size: 11px;
    line-height: 1.4;
  }

  .rename-badge {
    display: inline-flex;
    width: 16px;
    height: 16px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border-radius: 8px;
    background: var(--error);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
  }

  @media (max-width: 960px) {
    .workbook-nav.collapsed { width: 40px; }
    button { min-height: 40px; min-width: 40px; }
  }
</style>
