<script lang="ts">
  import { getWorkspaceWriteStatus } from "../../../lib/workspace-store.svelte";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { Eye, Ellipsis, Plus } from "@lucide/svelte";
  import { canWriteSharedStructure as canWriteSharedStructureFn } from "../../../lib/permissions.svelte";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import { runEditorMutation } from "../lib/editor-structure.svelte";
  import { getFieldTypeMeta } from "../lib/field-type-meta";

  const copy = $derived($editorCatalog.messages);

  const hidden = $derived(new Set(editorStore.viewParams.hiddenFields ?? []));

  let dragKey = $state<string | null>(null);
  let dragOverKey = $state<string | null>(null);
  let menuKey = $state<string | null>(null);
  const blockedColumnHint = $derived(getWorkspaceWriteStatus() === "lapsed" ? copy.expiredAddField : copy.onlyAdminCanAddFields);
  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());

  function toggleVisibility(key: string) {
    const next = new Set(hidden);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    editorStore.setHiddenFields(Array.from(next));
  }

  function openMenu(key: string, event: MouseEvent) {
    event.stopPropagation();
    menuKey = menuKey === key ? null : key;
  }

  function closeMenu() {
    menuKey = null;
  }

  function editField(key: string, event: MouseEvent) {
    const button = event.currentTarget;
    if (button instanceof HTMLElement) button.closest(".row")?.querySelector<HTMLElement>(".more")?.focus();
    closeMenu();
    editorUi.openFieldEditor(key);
  }

  async function deleteField(key: string) {
    closeMenu();
    if (!canWriteSharedStructure) return;
    const plan = await editorStore.planFieldRemoval(key);
    if (!plan || plan.blockers.length) return;
    const impact = plan.affectedRecordCount > 0
      ? copy.deleteFieldRecords(plan.affectedRecordCount, plan.fieldLabel)
      : copy.deleteFieldWarning(plan.fieldLabel);
    if (!globalThis.confirm(copy.cannotUndo(impact))) return;
    await runEditorMutation(() => editorStore.confirmFieldRemoval(plan.token));
  }

  function addField() {
    if (!canWriteSharedStructure) {
      editorStore.blockAddField();
      return;
    }
    editorUi.openNewFieldEditor();
  }

  function onDragStart(event: DragEvent, key: string) {
    if (!canWriteSharedStructure) {
      event.preventDefault();
      return;
    }
    dragKey = key;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", key);
    }
  }

  function onDragOver(event: DragEvent, key: string) {
    if (!dragKey || dragKey === key) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    dragOverKey = key;
  }

  async function onDrop(event: DragEvent, targetKey: string) {
    event.preventDefault();
    if (!canWriteSharedStructure) return;
    const src = dragKey;
    dragKey = null;
    dragOverKey = null;
    if (!src || src === targetKey) return;
    const order = editorStore.columns.map((c) => c.key);
    const from = order.indexOf(src);
    const to = order.indexOf(targetKey);
    if (from === -1 || to === -1) return;
    order.splice(from, 1);
    order.splice(to, 0, src);
    await runEditorMutation(() => editorStore.reorderFields(order));
  }

  function onDragEnd() {
    dragKey = null;
    dragOverKey = null;
  }
</script>

<div class="field-manager" role="presentation" onmousedown={closeMenu}>
  <header>
    <strong>{copy.fieldManager}</strong>
  </header>

  <div class="list" role="list">
    {#each editorStore.columns as col (col.key)}
      {@const meta = getFieldTypeMeta(col.fieldType, copy)}
      <div
        class="row"
        role="listitem"
        class:dragging={dragKey === col.key}
        class:drag-over={dragOverKey === col.key && dragKey !== col.key}
        draggable={canWriteSharedStructure}
        ondragstart={(event) => onDragStart(event, col.key)}
        ondragover={(event) => onDragOver(event, col.key)}
        ondrop={(event) => onDrop(event, col.key)}
        ondragend={onDragEnd}
      >
        <span class="grip" aria-hidden="true">
          <span></span><span></span>
          <span></span><span></span>
          <span></span><span></span>
        </span>
        <span class="type-badge" title={meta.label}>
          <meta.icon size={14} />
        </span>
        <span class="label">{col.label}</span>
        <button
          type="button"
          class="icon-btn visibility"
          class:hidden={hidden.has(col.key)}
          onclick={(event) => { event.stopPropagation(); toggleVisibility(col.key); }}
          aria-label={hidden.has(col.key) ? copy.showField : copy.hideField}
        >
          <Eye size={14} />
        </button>
        <button
          type="button"
          class="icon-btn more"
          class:active={menuKey === col.key}
          onclick={(event) => openMenu(col.key, event)}
          aria-label={copy.fieldActions}
        >
          <Ellipsis size={14} />
        </button>

        {#if menuKey === col.key}
          <div class="row-menu" role="menu" tabindex="-1" onmousedown={(event) => event.stopPropagation()}>
            <button class="row-menu-item" role="menuitem" onclick={(event) => editField(col.key, event)}>
              {copy.edit}
            </button>
            <button
              class="row-menu-item danger"
              role="menuitem"
              onclick={() => deleteField(col.key)}
              disabled={!canWriteSharedStructure || editorStore.columns.length <= 1}
            >
              {copy.delete}
            </button>
          </div>
        {/if}
      </div>
    {/each}
  </div>

  <button
    type="button"
    class="add-row"
    onclick={addField}
    title={canWriteSharedStructure ? undefined : blockedColumnHint}
    disabled={!editorStore.activeSheetId || editorStore.saving}
  >
    <Plus size={14} />
    <span>{copy.addField}</span>
  </button>
</div>

<style>
  .field-manager {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 320px;
    padding: 14px 14px 8px;
  }

  header strong {
    color: var(--text-1);
    font-size: 13px;
    font-weight: 600;
  }

  .list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 0;
  }

  .row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    height: 36px;
    padding: 0 4px 0 2px;
    border-radius: 8px;
    background: transparent;
    transition: background-color .15s ease;
  }

  .row:hover {
    background: #f5f7fb;
  }

  .row.dragging {
    opacity: .4;
  }

  .row.drag-over {
    background: #eef3ff;
    box-shadow: inset 0 1px 0 var(--primary), inset 0 -1px 0 var(--primary);
  }

  .grip {
    display: grid;
    grid-template-columns: 2px 2px;
    grid-template-rows: 2px 2px 2px;
    gap: 2px;
    width: 10px;
    margin: 0 2px;
    cursor: grab;
    opacity: 0;
    transition: opacity .15s ease;
  }

  .grip span {
    width: 2px;
    height: 2px;
    border-radius: 50%;
    background: var(--text-3);
  }

  .row:hover .grip {
    opacity: 1;
  }

  .row.dragging .grip,
  .row.drag-over .grip {
    opacity: 1;
  }

  .type-badge {
    display: inline-flex;
    width: 18px;
    height: 18px;
    align-items: center;
    justify-content: center;
    color: #7b8494;
    flex-shrink: 0;
  }

  .label {
    flex: 1;
    min-width: 0;
    color: var(--text-1);
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .icon-btn {
    display: inline-flex;
    width: 24px;
    height: 24px;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
  }

  .icon-btn:hover {
    background: rgba(15, 23, 42, .06);
    color: var(--text-1);
  }

  .icon-btn.visibility.hidden {
    color: var(--text-3);
    opacity: .35;
  }

  .icon-btn.visibility.hidden:hover {
    opacity: 1;
  }

  .icon-btn.more.active {
    background: rgba(15, 23, 42, .08);
    color: var(--text-1);
  }

  .row-menu {
    position: absolute;
    top: 32px;
    right: 4px;
    z-index: 5;
    display: grid;
    min-width: 96px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    box-shadow: 0 12px 28px rgba(15, 23, 42, .14);
  }

  .row-menu-item {
    display: flex;
    align-items: center;
    height: 30px;
    padding: 0 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-1);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .row-menu-item:hover:not(:disabled) {
    background: #f5f7fb;
  }

  .row-menu-item.danger {
    color: var(--error);
  }

  .row-menu-item.danger:hover:not(:disabled) {
    background: #fff0f0;
  }

  .row-menu-item:disabled {
    opacity: .45;
    cursor: not-allowed;
  }

  .add-row {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 36px;
    padding: 0 6px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    cursor: pointer;
    margin-top: 4px;
    border-top: 1px solid var(--border);
    border-radius: 0;
    padding-top: 8px;
    padding-left: 10px;
  }

  .add-row:hover:not(:disabled) {
    color: var(--primary);
  }

  .add-row:disabled {
    opacity: .55;
    cursor: not-allowed;
  }

  @media (max-width: 960px) {
    .field-manager { width: 100%; }
    .row { height: 44px; }
    button { min-width: 40px; min-height: 40px; }
  }
</style>
