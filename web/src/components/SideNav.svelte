<script lang="ts">
  import { untrack } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Logo from "./Logo.svelte";
  import QuotaNotificationMenu from "./quota/QuotaNotificationMenu.svelte";
  import WorkspaceLanguagePicker from "./WorkspaceLanguagePicker.svelte";
  import WorkspaceSwitcherPanel from "./WorkspaceSwitcherPanel.svelte";
  import { Plus, House, Coins, Folder, Tag, Settings, Hash, Trash2, Search, BookOpen, Pin, Building2, Video, Scale, Users } from "@lucide/svelte";
  import { workbookTemplatesStore } from "../lib/workbook-templates.svelte";
  import { currentUserDisplayName } from "../lib/display-name";
  import { localeTag } from "../lib/i18n/locale";
  import { shellCatalog } from "../lib/i18n/shell";
  import { getConnectionState, getCurrentUser, getCurrentWorkspace } from "../lib/workspace-store.svelte";
  import {
    canWriteSharedStructure as canWriteSharedStructureFn,
    isWorkspaceAdmin as isWorkspaceAdminFn,
  } from "../lib/permissions.svelte";
  import type { WorkspacePage } from "../lib/route";
  import type { WorkbookRow } from "../lib/workbooks";
  import { CreditCard } from "@lucide/svelte";
  import { billingCatalog } from "../lib/i18n/billing";

  // HR-01/03 首页骨架侧栏：保留主导航 / 工具导航 / 新建文档入口，顶部搜索已接入；
  // workspace 切换从底部 inline panel 完成，避免再挂全局 dropdown。
  // legacy 的文件夹树 + 拖拽依赖已废弃的 folder 模型与后端 RPC，新模型下 workbook 表不带
  // folder（跨 workspace 靠 db 边界隔离），故「我的文档」退化为一个导航入口指向 docs 页，
  // 目录树留后续 issue。
  let {
    page,
    query = "",
    wsPanelOpen = $bindable(false),
    pinnedWorkbooks = [],
    allWorkbooks = [],
    onnavigate,
    onnewdoc,
    onsearchchange,
    onpinworkbook,
    onopenworkbook,
    onopenquota,
  }: {
    page: WorkspacePage;
    query?: string;
    wsPanelOpen?: boolean;
    pinnedWorkbooks?: WorkbookRow[];
    allWorkbooks?: WorkbookRow[];
    onnavigate?: (page: WorkspacePage) => void;
    onnewdoc?: () => void;
    onsearchchange?: (q: string) => void;
    onpinworkbook?: (id: string) => void;
    onopenworkbook?: (id: string) => void;
    onopenquota?: (slug: string) => void;
  } = $props();

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  const canOpenAdminConsole = $derived(isWorkspaceAdminFn());
  // 只有装了破产债权模板的工作区才是案件工作区，才显示「案件办理」。
  const hasCaseTemplate = $derived(workbookTemplatesStore.templates.some(({ key }) => key === "bankruptcy-claims"));
  const connectionState = $derived(getConnectionState());
  // 与 HomeScreen 共享按 dbName 去重的 controller，连接恢复或此前失败后自动重读。
  $effect(() => {
    const db = workspace?.dbName;
    const connected = connectionState === "open";
    if (!db || !connected) return;
    // 用 untrack 调用 ensureLoaded，避免错误态变化重新触发 effect 造成死循环；
    // 断连恢复（connected 从 false -> true）或切库时会重新执行。
    untrack(() => { void workbookTemplatesStore.ensureLoaded(); });
  });
  const user = $derived(getCurrentUser());
  const workspace = $derived(getCurrentWorkspace());
  const copy = $derived($shellCatalog.messages);
  const userName = $derived(currentUserDisplayName(user, copy.self));
  const workspaceName = $derived(workspace?.name || workspace?.slug || workspace?.dbName || copy.currentWorkspace);

  let pickerOpen = $state(false);

  const pinnedIds = $derived(new Set(pinnedWorkbooks.map((wb) => wb.id)));
  const unpinnedWorkbooks = $derived(allWorkbooks.filter((wb) => !pinnedIds.has(wb.id)));

  function go(target: WorkspacePage) {
    onnavigate?.(target);
  }

  function handleSearchInput(event: Event) {
    const value = (event.currentTarget as HTMLInputElement).value;
    onsearchchange?.(value);
  }

  function toggleWorkspacePanel() {
    wsPanelOpen = !wsPanelOpen;
  }

  function handlePickerSelect(id: string) {
    onpinworkbook?.(id);
    pickerOpen = false;
  }
</script>

<aside class="side-nav" lang={localeTag($shellCatalog.language)}>
  <div class="sidebar-top">
    <button class="brand" onclick={() => go("home")}><Logo brand={copy.brand} descriptor={copy.brandDescriptor} /></button>
    <div class="sidebar-language"><WorkspaceLanguagePicker /></div>
    <label class="sidebar-search" aria-label={copy.searchWorkbooks}>
      <Search size={14} color="var(--text-3)" />
      <input type="search" value={query} oninput={handleSearchInput} placeholder={copy.searchPlaceholder} />
    </label>
  </div>

  <div class="sidebar-nav">
    <button
      class="new-doc primary-btn"
      disabled={!canWriteSharedStructure}
      title={canWriteSharedStructure ? copy.newDocument : copy.adminRequired}
      onclick={() => onnewdoc?.()}
    >
      <Plus size={15} color="#fff" />{copy.newDocument}
    </button>

    <span class="nav-label">{copy.navigation}</span>
    <nav class="main-nav">
      <button class:active={page === "home"} onclick={() => go("home")}>
        <House size={16} />{copy.home}
      </button>
      {#if hasCaseTemplate}
        <button class:active={page === "case"} onclick={() => go("case")}>
          <Scale size={16} />{copy.cases}
        </button>
      {:else if workbookTemplatesStore.error && !workbookTemplatesStore.loading}
        <button type="button" onclick={() => void workbookTemplatesStore.load({ force: true })}>
          <Scale size={16} />{copy.retryTemplates}
        </button>
      {/if}
      <button class:active={page === "dashboard"} onclick={() => go("dashboard")}>
        <Coins size={16} />{copy.dashboard}
      </button>
      <button class:active={page === "office"} onclick={() => go("office")}>
        <Building2 size={16} />{copy.office}
      </button>
      <button class:active={page === "meeting"} onclick={() => go("meeting")}>
        <Video size={16} />{copy.meetings}
      </button>
      <button class:active={page === "docs"} onclick={() => go("docs")}>
        <Folder size={16} />{copy.documents}
      </button>
      <button class:active={page === "content"} onclick={() => go("content")}>
        <BookOpen size={16} />{copy.content}
      </button>
      <button class:active={page === "templates"} onclick={() => go("templates")}>
        <Tag size={16} />{copy.templates}
      </button>
      <button class:active={page === "contacts"} onclick={() => go("contacts")}>
        <Users size={16} />{copy.contacts}
      </button>
    </nav>

    <div class="pinned-section">
      <div class="pinned-header">
        <span class="pinned-title">{copy.pinned}</span>
        <button
          class="pin-add-btn"
          title={copy.pinWorkbook}
          aria-label={copy.pinWorkbook}
          onclick={() => (pickerOpen = !pickerOpen)}
        >
          <Plus size={13} />
        </button>
      </div>

      {#if pickerOpen && unpinnedWorkbooks.length > 0}
        <div class="pin-picker" role="listbox" aria-label={copy.chooseWorkbookToPin}>
          {#each unpinnedWorkbooks as wb (wb.id)}
            <button
              class="pin-picker-item"
              role="option"
              aria-selected="false"
              onclick={() => handlePickerSelect(wb.id)}
            >
              <BookOpen size={13} />
              <span>{wb.name}</span>
            </button>
          {/each}
        </div>
      {:else if pickerOpen}
        <div class="pin-picker-empty">{copy.allPinned}</div>
      {/if}

      {#each pinnedWorkbooks as wb (wb.id)}
        <button class="pinned-item" onclick={() => onopenworkbook?.(wb.id)} title={wb.name}>
          <Pin size={13} color="var(--seed)" />
          <span class="pinned-name">{wb.name}</span>
        </button>
      {/each}
    </div>

    <span class="nav-label tool-label">{copy.tools}</span>
    <div class="tool-nav">
      {#if canOpenAdminConsole}
        <button class:active={page === "admin"} onclick={() => go("admin")}>
          <Settings size={16} />{copy.workspaceSettings}
        </button>
      {/if}
      <button
        class:active={page === "admin-console"}
        disabled={!canOpenAdminConsole}
        title={canOpenAdminConsole ? copy.sqlConsole : copy.adminRequired}
        onclick={() => go("admin-console")}
      >
        <Hash size={16} />{copy.sqlConsole}
      </button>
      {#if canOpenAdminConsole}
        <button
          type="button"
          class:active={page === "billing"}
          aria-current={page === "billing" ? "page" : undefined}
          onclick={() => go("billing")}
        >
          <CreditCard size={16} />{$billingCatalog.messages.title}
        </button>
      {:else if getCurrentWorkspace()?.role === "participant"}
        <button type="button" class:active={page === "billing"} onclick={() => go("billing")}>
          <Coins size={16} />{$billingCatalog.messages.sharedUsage}
        </button>
      {/if}
      {#if canOpenAdminConsole}
        <button class:active={page === "trash"} onclick={() => go("trash")}>
          <Trash2 size={16} />{copy.trash}
        </button>
      {/if}
    </div>
  </div>

  <div class="sidebar-footer" aria-hidden="true"></div>

  <WorkspaceSwitcherPanel bind:open={wsPanelOpen} />

  <div class="sidebar-userbar" class:active={page === "settings"}>
    <div class="user-main">
      <Avatar name={userName} size={30} />
      <div>
        <button
          type="button"
          class="workspace-name"
          aria-expanded={wsPanelOpen}
          onclick={toggleWorkspacePanel}
        >
          {workspaceName}
        </button>
        <button type="button" class="user-name" title={copy.openProfile} onclick={() => go("settings")}>
          {userName}
        </button>
      </div>
    </div>
    <QuotaNotificationMenu {onopenquota} />
  </div>
</aside>

<style>
  .side-nav {
    display: flex;
    width: 256px;
    height: 100%;
    flex-shrink: 0;
    flex-direction: column;
    overflow: hidden;
    border-right: 1px solid var(--border);
    background: var(--surface);
  }

  .sidebar-language { display: flex; justify-content: flex-end; }
  @media (max-width: 960px) { .sidebar-language { display: none; } }
  .sidebar-top,
  .sidebar-footer,
  .sidebar-userbar {
    flex-shrink: 0;
  }

  .sidebar-top {
    padding: 16px 16px 14px;
  }

  .brand {
    display: flex;
    width: 100%;
    margin-bottom: 14px;
    padding: 2px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    cursor: pointer;
  }

  .sidebar-search {
    display: flex;
    width: 100%;
    height: 38px;
    align-items: center;
    gap: 9px;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: 11px;
    background: var(--bg);
  }

  .sidebar-search:focus-within {
    border-color: var(--primary);
    background: var(--surface);
  }

  .sidebar-search input {
    width: 100%;
    min-width: 0;
    flex: 1;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--text-1);
    font-size: 13px;
  }

  .new-doc {
    width: calc(100% - 32px);
    height: 42px;
    margin: 0 16px 18px;
    border-radius: 12px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 8px 18px -8px rgba(47, 122, 76, .6);
    transition: transform .15s ease, box-shadow .15s ease, background .15s ease;
  }

  .new-doc:hover:not(:disabled) {
    background: var(--brand-strong);
    transform: translateY(-1px);
    box-shadow: 0 12px 22px -8px rgba(47, 122, 76, .7);
  }

  .new-doc:disabled {
    opacity: .55;
    cursor: not-allowed;
    box-shadow: none;
  }

  .sidebar-nav {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
    padding: 0 0 8px;
  }

  .nav-label {
    padding: 0 22px 8px;
    color: var(--text-3);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 1.5px;
    text-transform: uppercase;
  }

  .tool-label {
    padding-top: 18px;
  }

  .main-nav,
  .tool-nav {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .main-nav button,
  .tool-nav button {
    display: flex;
    align-items: center;
    gap: 11px;
    width: calc(100% - 32px);
    margin: 0 16px;
    padding: 9px 12px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--text-2);
    font-size: 13px;
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    transition: background .15s ease, color .15s ease;
  }

  .main-nav button:hover,
  .tool-nav button:hover:not(:disabled) {
    background: var(--bg);
    color: var(--text-1);
  }

  .tool-nav button:disabled {
    cursor: not-allowed;
    opacity: .52;
  }

  button.active {
    background: var(--primary-light);
    color: var(--brand-strong);
    font-weight: 600;
  }

  .tool-nav {
    margin-top: auto;
  }

  .sidebar-footer {
    flex-shrink: 0;
    padding: 0 12px 8px;
  }

  .sidebar-userbar {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
  }

  .sidebar-userbar.active {
    background: var(--primary-light);
  }

  .user-main {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    gap: 9px;
    padding: 2px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    text-align: left;
  }

  .user-main div {
    min-width: 0;
    flex: 1;
  }

  .workspace-name,
  .user-name {
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    overflow: hidden;
    font: inherit;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .workspace-name {
    color: var(--text-1);
    font-size: 12px;
    font-weight: 650;
  }

  .workspace-name:hover,
  .user-name:hover {
    color: var(--primary);
  }

  .user-name {
    color: var(--text-3);
    font-size: 11px;
  }

  .pinned-section {
    display: flex;
    flex-direction: column;
    margin-top: 22px;
    padding: 0;
  }

  .pinned-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 22px 8px;
  }

  .pinned-title {
    color: var(--text-3);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 1.5px;
    text-transform: uppercase;
  }

  .pin-add-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
  }

  .pin-add-btn:hover {
    background: var(--bg);
    color: var(--text-1);
  }

  .pinned-item {
    display: flex;
    align-items: center;
    gap: 9px;
    width: calc(100% - 28px);
    margin: 0 14px;
    padding: 7px 10px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--text-2);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    transition: background .15s ease;
  }

  .pinned-item:hover {
    background: var(--bg);
  }

  .pinned-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pin-picker {
    display: flex;
    flex-direction: column;
    margin: 0 14px 4px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
    overflow: hidden;
  }

  .pin-picker-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    border: 0;
    border-bottom: 1px solid var(--border);
    background: transparent;
    color: var(--text-2);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
  }

  .pin-picker-item:last-child {
    border-bottom: 0;
  }

  .pin-picker-item:hover {
    background: var(--bg);
  }

  .pin-picker-empty {
    padding: 8px 10px;
    color: var(--text-3);
    font-size: 12px;
    margin: 0 14px 4px;
  }

  @media (max-width: 960px) {
    :is(button, input) { min-height: 40px; min-width: 40px; }
    .sidebar-search { height: auto; }
    .sidebar-userbar :global(button) { min-width: 40px; min-height: 40px; }
  }
</style>
