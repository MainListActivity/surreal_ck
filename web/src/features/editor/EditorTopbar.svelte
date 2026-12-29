<script lang="ts">
  import type { EditorRenameOutcome } from "./lib/editor-structure.svelte";
  import { editorCatalog } from "../../lib/i18n/editor";
  import { onMount, tick } from "svelte";
  import Avatar from "../../components/Avatar.svelte";
  import WriteIssueNotice from "../../components/WriteIssueNotice.svelte";
  import Logo from "../../components/Logo.svelte";
  import { ChevronLeft, RefreshCw, AlertCircle, WifiOff, Check, Share, Ellipsis, Pencil, X } from "@lucide/svelte";
  import {
    canWriteSharedStructure as canWriteSharedStructureFn,
    editorAccessLevel as editorAccessLevelFn,
  } from "../../lib/permissions.svelte";
  import { editorStore } from "../../lib/editor-store.svelte";
  import { getSurreal } from "../../lib/surreal";
  import { getWorkspaceRecoveryNotice } from "../../lib/workspace-store.svelte";
  import { exportWorkbookCsv } from "../../lib/workbook-csv-export";
  import { editorUi } from "./lib/editor-ui.svelte";
  import { editorCollaborators, loadEditorCollaborators } from "./lib/editor-collaborators.svelte";
  import { collaboratorInitial, collaboratorTooltip } from "./lib/editor-collaborators";
  import { editorStructure, renameWorkbookLabel } from "./lib/editor-structure.svelte";
  import { panelRegistry } from "./registries/panels";
  import { buildMenuRegistry } from "./registries/menu";

  const copy = $derived($editorCatalog.messages);

  let { workbookName = "", onback }: { workbookName?: string; onback?: () => void } = $props();

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  // 顶栏访问级别三分支：editable（admin）/ structure-readonly（participant，数据可写）/ readonly。
  // 徽标只反映权限事实：participant 能写数据行，不得标「只读」。
  const accessLevel = $derived(editorAccessLevelFn());
  const quietReconnect = $derived(getWorkspaceRecoveryNotice() === "quiet");
  const titleValue = $derived(editorStore.workbook?.name ?? workbookName);
  /** 队列里还有未完成的操作时不能报「已保存」（JJI-009）。 */
  const saving = $derived(editorStore.saving || editorStructure.busy);
  /** 真实工作区成员；读不到就是空列表，不显示任何占位头像（JJI-023）。 */
  const collaborators = $derived(editorCollaborators.members);

  let editingTitle = $state(false);
  let titleDraft = $state("");
  let committingTitle = $state(false);
  let titleError = $state<Extract<EditorRenameOutcome, { ok: false }> | null>(null);
  let titleInputEl = $state<HTMLInputElement | null>(null);

  // 只在挂载时读一次成员：写状态放在 effect 里容易造成自触发更新。
  onMount(() => {
    void loadEditorCollaborators();
  });

  async function startRenameTitle(event?: MouseEvent) {
    event?.stopPropagation();
    if (!canWriteSharedStructure || editorStore.loading || Boolean(editorStore.error)) return;
    titleDraft = titleValue || copy.untitledWorkbook;
    titleError = null;
    editingTitle = true;
    await tick();
    titleInputEl?.focus();
    titleInputEl?.select();
  }

  function cancelRenameTitle() {
    editingTitle = false;
    titleDraft = "";
    titleError = null;
  }

  async function commitRenameTitle() {
    if (!editingTitle || committingTitle) return;
    const next = titleDraft.trim();
    if (next && next === titleValue) {
      cancelRenameTitle();
      return;
    }
    committingTitle = true;
    titleError = null;
    const outcome = await renameWorkbookLabel(next);
    committingTitle = false;
    if (outcome.ok) {
      cancelRenameTitle();
      return;
    }
    // 失败时保留待提交名称并明确报错，不静默丢弃用户输入（JJI-009）。
    titleError = outcome;
  }

  function handleTitleKeydown(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitRenameTitle();
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelRenameTitle();
    }
  }

  function toggleMenu(event: MouseEvent) {
    event.stopPropagation();
    editorUi.showMenu = !editorUi.showMenu;
  }

  function openShare(event?: MouseEvent) {
    event?.stopPropagation();
    editorUi.showShare = true;
  }

  async function exportWorkbook() {
    const workbook = editorStore.workbook;
    if (!workbook || editorStore.loading || editorStore.error) return;
    try {
      await exportWorkbookCsv({
        conn: getSurreal(),
        workbookId: workbook.id,
        workbookName: workbook.name,
        sheets: editorStore.sheets,
      });
    } catch (err) {
      globalThis.alert($editorCatalog.language === "zh" ? copy.exportError(String(err)) : copy.exportFailed);
    }
  }

  const menuItems = $derived(buildMenuRegistry({ exportCsv: exportWorkbook }, copy));

  async function runMenuItem(item: (typeof menuItems)[number]) {
    editorUi.showMenu = false;
    await item.action();
  }
</script>

<header class="doc-topbar" data-refresh-busy={saving} data-unsaved={editorStore.pendingDraftCount > 0 ? "true" : undefined}
  data-refresh-unsafe={editorStore.draftPersistenceFailed ? "true" : undefined}>
  <button class="icon-btn" aria-label={copy.back} onclick={() => onback?.()}>
    <ChevronLeft size={17} />
  </button>
  <button class="logo-btn" aria-label={copy.back} onclick={() => onback?.()}>
    <Logo size="sm" />
  </button>
  <span class="divider"></span>
  <strong class="doc-title">
    {#if editingTitle}
      <input
        bind:this={titleInputEl}
        class="title-input"
        bind:value={titleDraft}
        disabled={committingTitle}
        aria-label={copy.workbookName}
        onblur={() => void commitRenameTitle()}
        onkeydown={handleTitleKeydown}
      />
      <button
        type="button"
        class="icon-btn title-action"
        title={copy.cancelRename}
        aria-label={copy.cancelRename}
        disabled={committingTitle}
        onmousedown={(event) => event.preventDefault()}
        onclick={cancelRenameTitle}
      >
        <X size={13} />
      </button>
      {#if titleError}
        <span class="title-error" role="alert">{copy[titleError.code]}</span>
      {/if}
    {:else}
      <button
        type="button"
        class="title-button"
        title={canWriteSharedStructure ? copy.doubleClickWorkbook : (titleValue || copy.untitledWorkbook)}
        disabled={!canWriteSharedStructure}
        ondblclick={(event) => void startRenameTitle(event)}
      >
        <span class="title-text">{titleValue || copy.untitledWorkbook}</span>
      </button>
      {#if canWriteSharedStructure}
        <button
          type="button"
          class="icon-btn title-action"
          title={copy.renameWorkbook}
          aria-label={copy.renameWorkbook}
          onclick={(event) => void startRenameTitle(event)}
        >
          <Pencil size={13} />
        </button>
      {/if}
    {/if}
  </strong>
  <span
    class="sync"
    class:error={Boolean(editorStore.saveError)}
    class:warning={accessLevel === "readonly" && !quietReconnect}
    title={saving ? copy.savePendingHint : undefined}
  >
    {#if saving}
      <RefreshCw size={13} />{copy.saving}
    {:else if editorStore.saveIssue}
      <AlertCircle size={13} />
    {:else if editorStore.saveError}
      <AlertCircle size={13} />{copy.saveFailed}
    {:else if editorStore.error}
      <AlertCircle size={13} />{copy.loadFailed}
    {:else if accessLevel === "readonly" && !quietReconnect}
      <WifiOff size={13} />{copy.readOnly}
    {:else if editorStore.draftPersistenceFailed}
      <AlertCircle size={13} /><span role="status">{copy.draftPreservationFailed}</span>
    {:else if editorStore.pendingDraftCount > 0}
      <AlertCircle size={13} /><span role="status">{copy.unsavedRecordDrafts}</span>
    {:else if editorStore.saveReadback}
      <Check size={13} /><span role="status">{copy.saveReadback}</span>
    {:else}
      <Check size={13} />{copy.saved}
    {/if}
  </span>
  {#if accessLevel === "structure-readonly"}
    <span class="access-badge" title={copy.structureReadOnlyHint}>{copy.structureReadOnly}</span>
  {/if}
  {#if editorStore.pendingDraftCount > 0}
    <span class="draft-hint" title={copy.draftHint}>
      <AlertCircle size={12} />
      {editorStore.pendingDraftCount} {copy.unsavedDraftSuffix}
    </span>
  {/if}
  <span class="divider"></span>
  {#each panelRegistry as tab}
    <button
      class="icon-btn panel-toggle"
      class:active={editorUi.panelOpen && editorUi.panelTab === tab.id}
      title={copy[tab.labelKey]}
      aria-label={copy[tab.labelKey]}
      onclick={() => editorUi.togglePanel(tab.id)}
    >
      <tab.icon size={15} />
    </button>
  {/each}
  <span class="divider"></span>
  <button class="share-btn" onclick={openShare}>
    <Share size={13} color="#fff" />{copy.share}
  </button>
  {#if collaborators.length}
    <div class="member-stack" title={copy.workspaceMembers(collaborators.length)}>
      {#each collaborators as member (member.id)}
        <span class="member-avatar" role="img" aria-label={collaboratorTooltip(member, copy)} title={collaboratorTooltip(member, copy)}>
          <Avatar name={collaboratorInitial(member.name)} size={28} />
        </span>
      {/each}
    </div>
  {/if}
  <div class="menu-wrap">
    <button class="icon-btn" onclick={toggleMenu} title={copy.moreActions} aria-label={copy.moreActions}>
      <Ellipsis size={16} />
    </button>
    {#if editorUi.showMenu}
      <div class="menu-pop">
        {#each menuItems as item}
          <button class:danger={item.danger} title={item.hint} onclick={() => runMenuItem(item)}>
            {item.label}
          </button>
        {/each}
      </div>
    {/if}
  </div>
</header>
{#if editorStore.saveIssue && !saving}
  <WriteIssueNotice issue={editorStore.saveIssue} language={$editorCatalog.language} />
{/if}

<style>
  .doc-topbar {
    display: flex;
    height: 48px;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }

  .logo-btn {
    display: flex;
    align-items: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    padding: 4px 6px;
    cursor: pointer;
  }

  .logo-btn:hover {
    background: var(--bg);
  }

  .divider {
    width: 1px;
    height: 20px;
    background: var(--border);
  }

  .doc-title {
    display: flex;
    align-items: center;
    min-width: 160px;
    flex: 1;
    overflow: hidden;
    color: var(--text-1);
    font-size: 14px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title-button {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    align-items: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  .title-button:hover:not(:disabled) {
    background: var(--bg);
  }

  .title-button:disabled {
    cursor: default;
  }

  .title-text {
    overflow: hidden;
    padding: 4px 7px;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title-input {
    width: min(420px, 100%);
    height: 30px;
    min-width: 120px;
    border: 1px solid var(--primary);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 14px;
    font-weight: 650;
    padding: 0 8px;
    outline: 0;
  }

  .title-action {
    flex: 0 0 auto;
  }

  .sync {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--success);
    font-size: 12px;
  }

  .sync.warning {
    color: var(--warning);
  }

  .sync.error {
    color: var(--error);
  }

  .access-badge {
    display: inline-flex;
    height: 22px;
    flex-shrink: 0;
    align-items: center;
    padding: 0 8px;
    border-radius: 11px;
    background: var(--bg);
    color: var(--text-2);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }

  .draft-hint {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px;
    border-radius: 11px;
    background: var(--warning-bg);
    color: var(--warning);
    font-size: 11px;
    font-weight: 600;
  }

  .panel-toggle.active {
    background: var(--primary-light);
    color: var(--primary);
  }

  .share-btn {
    display: inline-flex;
    height: 30px;
    align-items: center;
    gap: 6px;
    padding: 0 14px;
    border: 0;
    border-radius: 7px;
    background: var(--primary);
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .member-stack {
    display: flex;
    margin-left: 2px;
  }

  .member-stack :global(.avatar) {
    margin-left: -6px;
    border: 2px solid #fff;
  }

  .member-avatar {
    display: inline-flex;
  }

  .title-error {
    max-width: 220px;
    overflow: hidden;
    color: var(--error);
    font-size: 12px;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .menu-wrap {
    position: relative;
  }

  .menu-pop {
    position: absolute;
    top: 36px;
    right: 0;
    z-index: 30;
    min-width: 156px;
    padding: 4px 0;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    box-shadow: 0 4px 16px rgba(0, 0, 0, .12);
  }

  .menu-pop button {
    width: 100%;
    padding: 8px 16px;
    border: 0;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    text-align: left;
  }

  .menu-pop button:hover {
    background: var(--bg);
  }

  .menu-pop button.danger {
    color: var(--error);
  }

  @media (max-width: 960px) {
    .doc-topbar { height: auto; flex-wrap: wrap; padding: 4px 8px; gap: 4px; }
    .logo-btn, .divider { display: none; }
    .doc-title { min-width: 0; flex: 1 1 65%; }
    button { min-height: 40px; min-width: 40px; flex-shrink: 0; }
    .title-button { flex-shrink: 1; }
    .menu-wrap { margin-left: auto; }
  }
</style>
