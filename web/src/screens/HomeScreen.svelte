<script lang="ts">
  import { booksReady } from "../lib/startup-rum";
  import type { InitialWorkbooks } from "../lib/initial-workbooks";
  import { waitUntilVisible } from "../lib/idle-refresh";
  import { onMount, untrack } from "svelte";
  import {
    ArrowRight,
    Calculator,
    GitCompareArrows,
    Clock,
    Grid3x3,
    LayoutTemplate,
    Link2,
    List,
    ListFilter,
    Megaphone,
    MoreHorizontal,
    Pin,
    Plus,
    Trash2,
    Scale,
    Upload,
    UserPlus,
    Users,
  } from "@lucide/svelte";
  import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
  import { workbooksStore } from "../lib/workbooks.svelte";
  import { workbookTemplatesStore } from "../lib/workbook-templates.svelte";
  import { currentUserDisplayName, editableDisplayName } from "../lib/display-name";
  import { canWriteSharedStructure as canWriteSharedStructureFn, isWorkspaceAdmin } from "../lib/permissions.svelte";
  import { getConnectionState, getCurrentUser, getCurrentWorkspace, getWorkspaceWriteStatus } from "../lib/workspace-store.svelte";
  import { getSurreal } from "../lib/surreal";
  import {
    connectionDotPresentation,
    filterHomeWorkbooks,
    formatWorkbookUpdatedAt,
    homeGreetingForDate,
    loadHomeMemberMetric,
    readWorkbookViewMode,
    workbookCardPresentation,
    writeWorkbookViewMode,
    type WorkbookHomeTab,
    type HomeWorkspaceMetric,
    type WorkbookViewMode,
  } from "../lib/workbook-home";
  import type { WorkbookRow } from "../lib/workbooks";
  import AccountActions from "../components/AccountActions.svelte";
  import LazyScreen from "../components/LazyScreen.svelte";
  import WriteIssueNotice from "../components/WriteIssueNotice.svelte";
  import JijiAssistant from "../components/JijiAssistant.svelte";
  import type { ParsedCsvImport } from "../lib/csv-import";
  import { createCreditorAnnouncementsApi } from "../lib/creditor-announcements-api";
  import type { ParsedXlsxImport } from "../lib/xlsx-import";
  import type { createXlsxParseTask } from "../lib/xlsx-parse-task";
  import { workspacePath } from "../lib/route";
  import { createBrowserNavigate } from "../lib/browser-navigate";
  import { localeTag } from "../lib/i18n/locale";
  import { homeCatalog, homeIssueText, type HomeIssue } from "../lib/i18n/home";
  import { workspaceCatalog } from "../lib/i18n/workspace";

  const navigateInApp = createBrowserNavigate(window);

  // workspace 首页：真实 workbook 列表（直连 SurrealDB）+ quick actions。
  // 跨 workspace 隔离靠 db 边界，列表查询不带鉴权过滤；写权限由 access 类型卡死，
  // 这里的 canWriteSharedStructure 仅做 UI 态。
  let {
    firstBooks,
    query = "",
    onopen,
    ontemplates,
    onopenaichat,
    onworkspaceclick,
    onpin,
    ontrash,
    pinnedIds = [],
  }: {
    firstBooks?: InitialWorkbooks;
    query?: string;
    onopen?: (workbookId: string) => void;
    ontemplates?: () => void;
    onopenaichat?: () => void;
    onworkspaceclick?: () => void;
    onpin?: (workbookId: string) => void;
    ontrash?: (workbook: WorkbookRow) => void;
    pinnedIds?: string[];
  } = $props();

  const language = $derived($homeCatalog.language);
  const copy = $derived($homeCatalog.messages);
  const tabs = $derived<Array<{ id: WorkbookHomeTab; label: string }>>([
    { id: "all", label: copy.tabs.all },
    { id: "mine", label: copy.tabs.mine },
    { id: "pinned", label: copy.tabs.pinned },
  ]);

  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());
  const writeStatus = $derived(getWorkspaceWriteStatus());
  const structureDisabledHint = $derived({
    checking: $workspaceCatalog.messages.writeStatusChecking,
    unverified: $workspaceCatalog.messages.writeStatusUnverified,
    lapsed: $workspaceCatalog.messages.hostedReadOnly,
    upgrading: $workspaceCatalog.messages.upgradeReadOnly,
    writable: copy.needsAdmin,
  }[writeStatus]);
  const canInviteMembers = $derived(isWorkspaceAdmin());
  const workspace = $derived(getCurrentWorkspace());
  const currentUser = $derived(getCurrentUser());
  const connectionState = $derived(getConnectionState());
  let tab = $state<WorkbookHomeTab>("all");
  let view = $state<WorkbookViewMode>("grid");
  let sort = $state<"recent" | "name">("recent");
  let creating = $state(false);
  let importStatus = $state<HomeIssue | null>(null);
  let fileInput = $state<HTMLInputElement>();
  let csvImport = $state<ParsedCsvImport | null>(null);
  let xlsxImport = $state<ParsedXlsxImport | null>(null);
  let xlsxParseTask = $state<ReturnType<typeof createXlsxParseTask> | null>(null);
  let inviteOpen = $state(false);
  let memberMetric = $state<HomeWorkspaceMetric | null>(null);
  let caseProgress = $state.raw<{ scope: string; connection: ReturnType<typeof getSurreal>; progress: CreditorCaseProgress } | null>(null);
  let caseProgressRetry = $state(0);
  let caseProgressAttempt = $state(0);
  let caseProgressFailure = $state("");
  let caseProgressPending = $state(false);
  let caseProgressScope = "";
  let workbooksLoadedScope = $state("");
  let workbooksLoadedConnection = $state.raw<ReturnType<typeof getSurreal> | undefined>();
  let workbookReadGeneration = 0;
  let usedFirstBooks = false;

  const greeting = $derived(homeGreetingForDate(new Date(), copy));
  const connectionDot = $derived(connectionDotPresentation(connectionState, copy));
  const workspaceName = $derived(workspace?.name || workspace?.slug || workspace?.dbName || copy.currentWorkspace);
  const userName = $derived(currentUserDisplayName(currentUser, copy.you));
  // 没有设置称呼时只显示问候语，不把邮箱前缀当名字。
  const hasChosenName = $derived(!!(editableDisplayName(currentUser?.displayName)
    || editableDisplayName(currentUser?.oidcDisplayName) || editableDisplayName(currentUser?.name)));
  const currentUserId = $derived(currentUser?.subject ? `user:${currentUser.subject}` : currentUser?.email);
  const filteredWorkbooks = $derived(
    filterHomeWorkbooks(workbooksStore.workbooks, { query, tab, currentUserId, pinnedIds }),
  );
  const visibleWorkbooks = $derived(
    sort === "name"
      ? [...filteredWorkbooks].sort((a, b) => a.name.localeCompare(b.name, localeTag(language)))
      : filteredWorkbooks,
  );
  // Older valid workspace sessions can omit the subject claim. Keep their
  // ordinary reads available; cached values without a known identity may be
  // reused only on the same live connection.
  const knownHomeIdentity = $derived(currentUser?.subject || currentUser?.email || "");
  const homeScope = $derived(workspace?.dbName ? JSON.stringify([knownHomeIdentity, workspace.dbName, workspace.slug]) : "");
  function currentReadConnection() {
    if (connectionState !== "open") return undefined;
    try { return getSurreal(); } catch { return undefined; }
  }
  const countConfirmed = $derived(!!homeScope && workbooksLoadedScope === homeScope &&
    (!!knownHomeIdentity || (!!workbooksLoadedConnection && currentReadConnection() === workbooksLoadedConnection)));
  const totalCount = $derived(countConfirmed ? workbooksStore.workbooks.length : null);
  const countStale = $derived(countConfirmed && (!!workbooksStore.error || workbooksStore.loading || connectionState !== "open"));
  const hasBankruptcyTemplate = $derived(workbookTemplatesStore.templates.some(({ key }) => key === "bankruptcy-claims"));
  const caseOverview = $derived.by(() => {
    if (!caseProgress || caseProgress.scope !== homeScope || (!knownHomeIdentity && caseProgress.connection !== currentReadConnection())) return null;
    const { progress } = caseProgress;
    const hasCaseData = progress.publishedAnnouncements > 0 || progress.rosterSize > 0 || progress.externalSubmitted > 0
      || progress.publishedDecisions > 0 || progress.rosterMeetingCount > 0;
    return hasCaseData || hasBankruptcyTemplate ? progress : null;
  });
  const caseProgressFailed = $derived(!!homeScope && caseProgressFailure === homeScope);
  const showCaseWorkflow = $derived(!!workspace?.slug && (!!caseOverview || hasBankruptcyTemplate || caseProgressFailed));
  // templateRef → 模板的解析：类型语义只活在 workbook_template 数据里，这里按引用查回模板，
  // 卡片展示（图标 / 强调色 / 类型名）全部由模板派生，前端不硬编码类型。
  const templateById = $derived(
    new Map(workbookTemplatesStore.templates.map((tpl) => [tpl.id, tpl])),
  );

  function presentationFor(wb: WorkbookRow) {
    const template = wb.templateRef ? templateById.get(wb.templateRef) : undefined;
    return workbookCardPresentation(template, copy);
  }

  onMount(() => {
    view = readWorkbookViewMode(window.localStorage);
  });

  async function loadHomeWorkbooks(initial?: InitialWorkbooks) {
    const scope = homeScope;
    if (!scope || connectionState !== "open") return;
    const generation = ++workbookReadGeneration;
    let conn: ReturnType<typeof getSurreal> | undefined;
    try { conn = getSurreal(); } catch { /* the existing list loader reports the connection error */ }
    await workbooksStore.load(initial);
    if (generation !== workbookReadGeneration || scope !== homeScope || workbooksStore.error || !conn) return;
    try {
      if (conn === getSurreal()) { workbooksLoadedScope = scope; workbooksLoadedConnection = conn; }
    } catch { /* connection changed before publication */ }
  }

  $effect(() => {
    const scope = homeScope;
    const connected = connectionState === "open";
    if (!scope || !connected) return;
    untrack(() => {
      void workbookTemplatesStore.ensureLoaded();
      if (workbooksLoadedScope !== scope || workbooksStore.error || workbooksLoadedConnection !== currentReadConnection()) {
        const initial = !usedFirstBooks ? firstBooks : undefined;
        usedFirstBooks = true;
        void loadHomeWorkbooks(initial);
      }
    });
  });

  $effect(() => {
    const metricWorkspace = workspace?.dbName;
    memberMetric = null;
    if (!metricWorkspace || connectionState !== "open") return;

    let active = true;
    void (async () => {
      try {
        const metric = await loadHomeMemberMetric(getSurreal());
        if (active) memberMetric = metric;
      } catch {
        if (active) memberMetric = null;
      }
    })();

    return () => {
      active = false;
    };
  });

  $effect(() => {
    const slug = workspace?.slug;
    const scope = homeScope;
    if (!slug || !scope || connectionState !== "open") {
      caseProgressPending = false;
      return;
    }
    if (caseProgressScope !== scope) {
      caseProgressScope = scope;
      untrack(() => { caseProgressRetry = 0; caseProgressFailure = ""; });
    }
    const retryCount = caseProgressRetry;
    void caseProgressAttempt;
    caseProgressPending = true;
    const request = new AbortController();
    const connection = currentReadConnection();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    // Only the actual GET, including the body, has a read deadline. Waiting for
    // the visible tab is not counted. The existing initial+one retry budget remains.
    void waitUntilVisible(request.signal).then(() => createCreditorAnnouncementsApi(slug).progress(
      AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]),
    )).then((progress) => {
      if (request.signal.aborted || homeScope !== scope) return;
      if (!connection || connection !== currentReadConnection()) {
        caseProgressFailure = scope;
        caseProgressPending = false;
        return;
      }
      caseProgress = { scope, connection, progress };
      caseProgressFailure = "";
      caseProgressPending = false;
    }, () => {
      if (request.signal.aborted || homeScope !== scope) return;
      if (retryCount < 1) {
        retryTimer = setTimeout(() => {
          if (!request.signal.aborted && connectionState === "open") caseProgressRetry += 1;
        }, 1500);
      } else {
        caseProgressFailure = scope;
        caseProgressPending = false;
      }
    });
    return () => {
      clearTimeout(retryTimer);
      request.abort();
    };
  });

  function retryCaseProgress() {
    if (connectionState !== "open" || caseProgressPending) return;
    caseProgressRetry = 0;
    caseProgressAttempt += 1;
  }

  async function handleCreateBlank() {
    if (creating || !canWriteSharedStructure) return;
    creating = true;
    try {
      const wb = await workbooksStore.createBlank(copy.untitledWorkbook, copy.blankNameColumn);
      if (wb) onopen?.(wb.id);
    } finally {
      creating = false;
    }
  }

  // 首页「导入文件」走新建工作簿路径（importCsvWorkbook / importXlsxWorkbook），
  // 会建实体表，因此和「空白工作簿」一样受结构权限约束；编辑器工具栏的
  // 「导入文件到当前数据表」是独立入口，只写现有表，权限保持原样。
  function handleImportClick() {
    if (!canWriteSharedStructure) return;
    workbooksStore.clearImportError();
    importStatus = null;
    fileInput?.click();
  }

  async function handleImportFile(event: Event): Promise<void> {
    if (!canWriteSharedStructure) return;
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (!/\.(?:csv|xls|xlsx)$/iu.test(file.name)) {
      importStatus = { key: "chooseFile" };
      return;
    }
    try {
      if (/\.(?:xlsx|xls)$/iu.test(file.name)) {
        importStatus = { key: "parsingExcel" };
        xlsxParseTask = (await import("../lib/xlsx-parse-task")).createXlsxParseTask(file);
        xlsxImport = await xlsxParseTask.promise;
        importStatus = null;
        return;
      }
      const source = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      csvImport = (await import("../lib/csv-import")).parseCsvImport(source, file.name);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        importStatus = null;
        return;
      }
      importStatus = error instanceof TypeError
        ? { key: "invalidUtf8" }
        : { key: "parseFailed", detail: error instanceof Error ? error.message : undefined };
    } finally {
      xlsxParseTask = null;
    }
  }

  function cancelImportParsing(): void {
    xlsxParseTask?.cancel();
  }

  function open(wb: WorkbookRow) {
    onopen?.(wb.id);
  }

  function setView(next: WorkbookViewMode) {
    view = next;
    writeWorkbookViewMode(window.localStorage, next);
  }

  function pinWorkbook(event: MouseEvent, wb: WorkbookRow) {
    event.stopPropagation();
    onpin?.(wb.id);
  }

  function emptyMessage(): string {
    if (query) return copy.noMatch(query);
    if (tab === "pinned") return copy.noPinned;
    if (tab === "mine") return copy.noMine;
    return copy.noWorkbooks;
  }
</script>

<section class="home" lang={localeTag(language)}>
  <div class="content">
    <header class="page-head">
      <div class="head-text">
        <p class="hello">{hasChosenName ? copy.greetingWithName(greeting, userName) : greeting} 👋</p>
        <h1>
          <button type="button" class="workspace-title" onclick={() => onworkspaceclick?.()}>
            {workspaceName}
          </button>
        </h1>
        <div class="stats">
          <span class="stat">
            <span
              class={`conn-dot ${connectionDot.tone}`}
              title={copy.connectionTitle(connectionDot.label)}
              aria-label={copy.connectionTitle(connectionDot.label)}
            ></span>
            {copy.database(connectionDot.label)}
          </span>
          <span class="divider"></span>
          <span class="stat" aria-live="polite">
            {#if totalCount !== null}<strong>{totalCount}</strong> {copy.workbookUnit(totalCount)}{#if countStale} <small>{copy.lastRead}</small>{/if}
            {:else}<strong>—</strong> {copy.workbookCountUnknown}{/if}
          </span>
          {#if memberMetric}
            <span class="divider"></span>
            <span class="stat"><strong>{memberMetric.value}</strong> {copy.memberUnit(memberMetric.value)}</span>
          {/if}
        </div>
      </div>
      <div class="head-actions">
        {#if canInviteMembers}
          <button type="button" class="invite-btn" onclick={() => (inviteOpen = true)}>
            <UserPlus size={16} />
            {copy.invite}
          </button>
        {:else}
          <span class="invite-hint">{copy.inviteAdminOnly}</span>
        {/if}
        <AccountActions />
      </div>
    </header>
    {#if workbooksStore.writeIssue}
      <WriteIssueNotice issue={workbooksStore.writeIssue} {language} />
    {/if}

    {#if !query}
      {#if showCaseWorkflow}
        <section class="case-flow" aria-labelledby="case-flow-title">
          <header class="case-flow-header">
            <h2 id="case-flow-title">{copy.caseTitle}</h2>
            {#if workspace?.slug}
              <a class="case-open" href={workspacePath(workspace.slug, "case")}
                onclick={(event) => { event.preventDefault(); if (workspace?.slug) navigateInApp(workspacePath(workspace.slug, "case")); }}>{copy.openCase}</a>
            {/if}
            {#if caseOverview}
              <p>{copy.caseSummary(caseOverview.externalSubmitted, caseOverview.openRosterMeetingCount)}{#if caseProgressFailed || caseProgressPending || connectionState !== "open"} <small>{copy.lastRead}</small>{/if}</p>
            {/if}
            {#if caseProgressFailed || connectionState !== "open"}
              <p role="alert">{copy.caseLoadFailed}</p>
              <button type="button" class="retry-btn" disabled={caseProgressPending || connectionState !== "open"} onclick={retryCaseProgress}>{copy.retry}</button>
            {:else if !caseOverview || caseProgressPending}
              <p>{copy.caseLoading}</p>
            {/if}
          </header>
          {#if caseOverview && workspace?.slug}
            {@const progress = caseOverview}
            {@const slug = workspace.slug}
            {@const isAdmin = workspace.role === "admin"}
            <LazyScreen load={() => import("../features/case/HomeCaseSteps.svelte")}>
              {#snippet children(HomeCaseSteps)}
                <HomeCaseSteps caseOverview={progress} {slug} {isAdmin} {canWriteSharedStructure} />
              {/snippet}
            </LazyScreen>
          {/if}
        </section>
      {:else if workbookTemplatesStore.error && !workbookTemplatesStore.loading}
        <div class="inline-note" role="alert">
          <span>{copy.templates.homeLoadFailed}</span>
          <button type="button" class="retry-btn" onclick={() => void workbookTemplatesStore.load({ force: true })}>{copy.retry}</button>
        </div>
      {/if}
      <div class="quick-actions">
        <button
          type="button"
          class="qa qa-brand"
          onclick={handleCreateBlank}
          disabled={creating || !canWriteSharedStructure}
        >
          <span class="qa-icon"><Plus size={21} /></span>
          <span class="qa-text">
            <strong>{creating ? copy.creating : copy.blank}</strong>
            <small>{canWriteSharedStructure ? copy.blankHint : structureDisabledHint}</small>
          </span>
        </button>
        <button type="button" class="qa qa-seed" onclick={() => ontemplates?.()} disabled={!canWriteSharedStructure}>
          <span class="qa-icon"><LayoutTemplate size={21} /></span>
          <span class="qa-text">
            <strong>{copy.fromTemplate}</strong>
            <small>{copy.templateHint}</small>
          </span>
        </button>
        <input
          class="file-input"
          bind:this={fileInput}
          type="file"
          accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onchange={(event) => void handleImportFile(event)}
        />
        <button
          type="button"
          class="qa qa-neutral"
          onclick={handleImportClick}
          disabled={!canWriteSharedStructure}
        >
          <span class="qa-icon"><Upload size={21} /></span>
          <span class="qa-text">
            <strong>{copy.importFile}</strong>
            <small>{canWriteSharedStructure ? copy.importHint : structureDisabledHint}</small>
          </span>
        </button>
      </div>
      {#if importStatus}
        <div class="inline-note">{homeIssueText(importStatus, language, copy)}{#if xlsxParseTask}<button type="button" onclick={cancelImportParsing}>{copy.cancelParsing}</button>{/if}</div>
      {/if}
    {/if}

    <section class="ai-banner" aria-label={copy.askJiji}>
      <span class="ai-orb"><JijiAssistant state="idle" size={64} /></span>
      <div class="ai-copy">
        <div class="ai-title">
          <strong>{copy.askJiji}</strong>
          <span class="ai-beta">BETA</span>
        </div>
        <p>{copy.jijiPrompt}</p>
      </div>
      <button type="button" class="ai-action" onclick={() => onopenaichat?.()}>
        {copy.askJiji}
        <ArrowRight size={16} />
      </button>
    </section>

    <section class="workbook-section" use:booksReady aria-label={copy.workbooks}>
      <div class="toolbar">
        <div class="section-title">
          <h2>{copy.workbooks}</h2>
          <span class="count">{countConfirmed ? copy.visibleCount(visibleWorkbooks.length) : "—"}{#if countStale} <small>{copy.lastRead}</small>{/if}</span>
        </div>
        <div class="controls">
          <div class="segment" role="tablist" aria-label={copy.filter}>
            {#each tabs as item}
              <button
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                class:active={tab === item.id}
                onclick={() => (tab = item.id)}
              >
                {item.label}
              </button>
            {/each}
          </div>
          <label class="sort">
            <ListFilter size={14} color="var(--text-3)" />
            <select bind:value={sort} aria-label={copy.sort}>
              <option value="recent">{copy.recent}</option>
              <option value="name">{copy.byName}</option>
            </select>
          </label>
          <div class="segment view-toggle" aria-label={copy.viewToggle}>
            <button
              type="button"
              class:active={view === "grid"}
              aria-label={copy.gridView}
              title={copy.gridView}
              onclick={() => setView("grid")}
            >
              <Grid3x3 size={16} />
            </button>
            <button
              type="button"
              class:active={view === "list"}
              aria-label={copy.listView}
              title={copy.listView}
              onclick={() => setView("list")}
            >
              <List size={16} />
            </button>
          </div>
        </div>
      </div>

      {#if workbooksStore.loading}
        <div class="state-msg">{copy.loading}</div>
      {:else if workbooksStore.error}
        <div class="state-msg error" role="alert">
          {homeIssueText({ key: "loadFailed", detail: workbooksStore.error ?? undefined }, language, copy)}
          <button type="button" class="retry-btn" onclick={() => void loadHomeWorkbooks()}>{copy.retry}</button>
        </div>
      {:else if !countConfirmed}
        <div class="state-msg" role="status">{copy.loading}</div>
      {:else if visibleWorkbooks.length === 0}
        <div class="empty">
          <span class="empty-icon"><LayoutTemplate size={26} color="var(--primary)" /></span>
          <p>{emptyMessage()}</p>
        </div>
      {:else if view === "list"}
        <div class="workbook-table">
          {#each visibleWorkbooks as wb, i (wb.id)}
            {@const presentation = presentationFor(wb)}
            <button
              type="button"
              class="list-row"
              style={`--workbook-intro-delay:${(0.03 * i).toFixed(2)}s`}
              onclick={() => open(wb)}
            >
              <span class="list-icon" style={`background:${presentation.soft};color:${presentation.accent}`}>
                {#if presentation.previewKind === "graph"}
                  {@render graphMark(presentation.accent)}
                {:else if presentation.previewKind === "blank"}
                  {@render blankMark(presentation.accent)}
                {:else}
                  {@render tableMark(presentation.accent)}
                {/if}
              </span>
              <span class="list-main">
                <span class="list-title-row">
                  <strong>{wb.name}</strong>
                  <span class="tag" style={`color:${presentation.accent};background:${presentation.soft}`}>{presentation.templateLabel}</span>
                </span>
                <small>{presentation.templateLabel}</small>
              </span>
              <span class="list-updated">{formatWorkbookUpdatedAt(wb.updatedAt, new Date(), copy, language)}</span>
            </button>
          {/each}
        </div>
      {:else}
        <div class="workbook-grid">
          {#each visibleWorkbooks as wb, i (wb.id)}
            {@const presentation = presentationFor(wb)}
            <article class="workbook-card" style={`--workbook-intro-delay:${(0.04 * i).toFixed(2)}s`}>
              <button type="button" class="card-main" onclick={() => open(wb)}>
                <div class="card-preview" style={`background:${presentation.soft}`}>
                  <div class="card-grid-bg" style={`background-image:linear-gradient(${presentation.accent} 1px,transparent 1px),linear-gradient(90deg,${presentation.accent} 1px,transparent 1px)`}></div>
                  <span class="card-kind" style={`color:${presentation.accent}`}>
                    {#if presentation.previewKind === "graph"}
                      {@render graphMark(presentation.accent)}
                    {:else if presentation.previewKind === "blank"}
                      {@render blankMark(presentation.accent)}
                    {:else}
                      {@render tableMark(presentation.accent)}
                    {/if}
                  </span>
                </div>
                <div class="card-info">
                  <span class="tag" style={`color:${presentation.accent};background:${presentation.soft}`}>{presentation.templateLabel}</span>
                  <h3 title={wb.name}>{wb.name}</h3>
                  <p class="card-sub">{presentation.templateLabel}</p>
                  <div class="card-footer">
                    <span class="updated"><Clock size={12} />{formatWorkbookUpdatedAt(wb.updatedAt, new Date(), copy, language)}</span>
                  </div>
                </div>
              </button>

              <div class="more-menu">
                <button type="button" class="more-trigger" aria-label={copy.moreActions} title={copy.moreActions}>
                  <MoreHorizontal size={16} />
                </button>
                <div class="menu-popover" role="menu">
                  <button type="button" role="menuitem" onclick={(event) => pinWorkbook(event, wb)}>
                    <Pin size={14} />
                    <span>{copy.pin}</span>
                  </button>
                  <button type="button" role="menuitem" disabled={!isWorkspaceAdmin()} onclick={() => ontrash?.(wb)}>
                    <Trash2 size={14} />
                    <span>{copy.delete}</span>
                  </button>
                </div>
              </div>
            </article>
          {/each}
        </div>
      {/if}
    </section>
  </div>
</section>

{#if csvImport}
  {@const parsed = csvImport}
  <LazyScreen load={() => import("../components/CsvImportDialog.svelte")}>
    {#snippet children(CsvImportDialog)}
      <CsvImportDialog
        {parsed}
        onclose={() => {
          workbooksStore.clearImportError();
          csvImport = null;
        }}
        onopen={(workbookId) => onopen?.(workbookId)}
      />
    {/snippet}
  </LazyScreen>
{/if}

{#if xlsxImport}
  {@const parsed = xlsxImport}
  <LazyScreen load={() => import("../components/XlsxImportDialog.svelte")}>
    {#snippet children(XlsxImportDialog)}
      <XlsxImportDialog
        {parsed}
        onclose={() => {
          workbooksStore.clearImportError();
          xlsxImport = null;
        }}
        onopen={(workbookId) => onopen?.(workbookId)}
      />
    {/snippet}
  </LazyScreen>
{/if}






{#if inviteOpen}
  <LazyScreen load={() => import("../components/InviteMemberDialog.svelte")}>
    {#snippet children(InviteMemberDialog)}
      <InviteMemberDialog onclose={() => (inviteOpen = false)} />
    {/snippet}
  </LazyScreen>
{/if}

{#snippet tableMark(color: string)}
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={color} stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="4" y="4" width="16" height="16" rx="2.5" />
    <path d="M4 10h16M4 15h16M10 4v16" />
  </svg>
{/snippet}

{#snippet graphMark(color: string)}
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={color} stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="5" cy="6" r="2.4" /><circle cx="19" cy="8" r="2.4" /><circle cx="12" cy="18" r="2.4" />
    <path d="M7 7l3.5 9M17 9.5 13 16" />
  </svg>
{/snippet}

{#snippet blankMark(color: string)}
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={color} stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="5" y="3" width="14" height="18" rx="2.5" />
    <path d="M9 8h6M9 12h6M9 16h3" />
  </svg>
{/snippet}

<style>
  .file-input {
    display: none;
  }

  .home {
    display: flex;
    flex: 1;
    flex-direction: column;
    overflow: hidden;
    background: var(--bg);
  }

  .content {
    flex: 1;
    overflow: auto;
    padding: 44px 48px 72px;
  }

  .content > * {
    max-width: 1200px;
    margin-left: auto;
    margin-right: auto;
  }

  @keyframes omFadeUp {
    from { opacity: 0; transform: translateY(14px); }
    to { opacity: 1; transform: translateY(0); }
  }

  @keyframes omWorkbookFade {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes omWorkbookDecorRise {
    from { transform: translateY(14px); }
    to { transform: translateY(0); }
  }

  @keyframes omPulse {
    0%, 100% { box-shadow: 0 0 0 0 rgba(47, 122, 76, .25); }
    50% { box-shadow: 0 0 0 6px rgba(47, 122, 76, 0); }
  }

  @keyframes omSway {
    0%, 100% { transform: rotate(-3deg); }
    50% { transform: rotate(3deg); }
  }

  /* ---------- header ---------- */
  .page-head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
    margin-bottom: 30px;
    animation: omFadeUp .6s cubic-bezier(.2, .7, .2, 1) both;
  }

  .head-text {
    min-width: 0;
  }

  .head-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .retry-btn {
    margin-left: 10px;
    height: 28px;
    padding: 0 12px;
    border: 1px solid currentColor;
    border-radius: var(--radius-control);
    background: transparent;
    color: inherit;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .case-flow {
    display: grid;
    gap: 12px;
    margin-bottom: 18px;
    padding: 16px 18px;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface-2);
    box-shadow: var(--shadow-xs);
  }
  .case-flow-header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 14px; }
  .case-flow-header h2 { margin: 0; color: var(--text-1); font-size: var(--fs-lg); font-weight: 650; }
  .case-flow-header p { margin: 0; color: var(--text-2); font-size: var(--fs-sm); }
  .case-open { color: var(--primary); font-size: var(--fs-sm); font-weight: 600; text-decoration: none; }
  .case-open:hover { text-decoration: underline; text-underline-offset: 3px; }

  .invite-hint {
    color: var(--text-2);
    font-size: 13px;
  }

  .hello {
    margin: 0 0 10px;
    color: var(--text-3);
    font-size: 13px;
  }

  h1 {
    margin: 0;
  }

  .workspace-title {
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-1);
    font-family: var(--font-serif);
    font-size: 42px;
    font-weight: 600;
    line-height: 1.08;
    letter-spacing: -.5px;
    text-align: left;
    cursor: pointer;
  }

  .workspace-title:hover {
    color: var(--primary);
  }

  .stats {
    display: flex;
    align-items: center;
    gap: 18px;
    margin-top: 14px;
    flex-wrap: wrap;
  }

  .stat {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text-2);
    font-size: 12.5px;
  }

  .stat strong {
    color: var(--text-1);
    font-weight: 700;
  }

  .divider {
    width: 1px;
    height: 13px;
    background: var(--border-dark);
  }

  .conn-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }

  .conn-dot.connected {
    background: var(--primary);
    animation: omPulse 2.4s ease-in-out infinite;
  }

  .conn-dot.disconnected {
    background: var(--error);
  }

  .invite-btn {
    display: inline-flex;
    height: 42px;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
    padding: 0 18px;
    border: 1px solid var(--border-dark);
    border-radius: 11px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: border-color .15s ease, box-shadow .15s ease;
  }

  .invite-btn:hover {
    border-color: var(--primary);
    box-shadow: 0 8px 18px -10px rgba(47, 122, 76, .5);
  }

  /* ---------- quick actions ---------- */
  .quick-actions {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
    margin-bottom: 16px;
  }

  .qa {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 18px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface);
    text-align: left;
    cursor: pointer;
    animation: omFadeUp .55s cubic-bezier(.2, .7, .2, 1) both;
    transition: border-color .18s ease, box-shadow .18s ease, transform .18s ease;
  }

  .qa:hover:not(:disabled) {
    transform: translateY(-2px);
  }

  .qa-brand:hover:not(:disabled) {
    border-color: var(--brand-mid);
    box-shadow: 0 16px 32px -18px rgba(47, 122, 76, .5);
  }

  .qa-seed:hover:not(:disabled) {
    border-color: #e2a782;
    box-shadow: 0 16px 32px -18px rgba(204, 107, 58, .45);
  }

  .qa-neutral:hover:not(:disabled) {
    border-color: var(--border-dark);
    box-shadow: 0 16px 32px -18px rgba(34, 30, 23, .3);
  }

  .qa:disabled {
    opacity: .55;
    cursor: not-allowed;
  }

  .qa-icon {
    display: grid;
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    place-items: center;
    border-radius: 13px;
  }

  .qa-brand .qa-icon {
    background: var(--primary-light);
    color: var(--primary);
  }

  .qa-seed .qa-icon {
    background: var(--seed-soft);
    color: var(--seed);
  }

  .qa-neutral .qa-icon {
    background: var(--bg);
    color: var(--text-2);
  }

  .qa-text {
    min-width: 0;
  }

  .qa-text strong {
    display: block;
    margin-bottom: 3px;
    color: var(--text-1);
    font-size: 14px;
    font-weight: 700;
  }

  .qa-text small {
    display: block;
    color: var(--text-3);
    font-size: 12px;
  }

  .inline-note {
    margin: 0 0 16px;
    color: var(--text-3);
    font-size: 12px;
  }

  /* ---------- AI banner ---------- */
  .ai-banner {
    position: relative;
    display: flex;
    align-items: center;
    gap: 20px;
    margin-bottom: 34px;
    padding: 22px 26px;
    border-radius: 18px;
    background: linear-gradient(105deg, #234e36 0%, #2f7a4c 55%, #3c8f5a 100%);
    overflow: hidden;
    animation: omFadeUp .55s cubic-bezier(.2, .7, .2, 1) both .24s;
  }

  .ai-banner::before,
  .ai-banner::after {
    position: absolute;
    border-radius: 50%;
    content: "";
    pointer-events: none;
  }

  .ai-banner::before {
    right: -40px;
    top: -50px;
    width: 220px;
    height: 220px;
    background: radial-gradient(circle, rgba(255, 255, 255, .14), transparent 70%);
  }

  .ai-banner::after {
    right: 120px;
    bottom: -70px;
    width: 160px;
    height: 160px;
    background: radial-gradient(circle, rgba(141, 212, 154, .25), transparent 70%);
  }

  .ai-orb {
    display: grid;
    width: 64px;
    height: 64px;
    flex-shrink: 0;
    place-items: center;
  }

  .ai-copy {
    flex: 1;
    min-width: 0;
    position: relative;
  }

  .ai-title {
    display: flex;
    align-items: center;
    gap: 9px;
    margin-bottom: 5px;
  }

  .ai-title strong {
    color: #fff;
    font-size: 15px;
    font-weight: 700;
  }

  .ai-beta {
    padding: 2px 8px;
    border-radius: 99px;
    background: rgba(255, 255, 255, .18);
    color: #eaf6e9;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: .6px;
  }

  .ai-copy p {
    margin: 0;
    max-width: 560px;
    color: rgba(255, 255, 255, .82);
    font-size: 13px;
    line-height: 1.5;
  }

  .ai-action {
    position: relative;
    display: inline-flex;
    height: 42px;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
    padding: 0 20px;
    border: 0;
    border-radius: 12px;
    background: var(--surface-2);
    color: var(--brand-strong);
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: transform .15s ease, box-shadow .15s ease;
  }

  .ai-action:hover {
    transform: translateY(-1px);
    box-shadow: 0 14px 26px -12px rgba(0, 0, 0, .4);
  }

  /* ---------- workbook section ---------- */
  .workbook-section {
    min-width: 0;
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 20px;
    flex-wrap: wrap;
    animation: omFadeUp .5s cubic-bezier(.2, .7, .2, 1) both .3s;
  }

  .section-title {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }

  .section-title h2 {
    margin: 0;
    color: var(--text-1);
    font-family: var(--font-serif);
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -.2px;
  }

  .count {
    color: var(--text-3);
    font-size: 13px;
  }

  .controls {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .segment {
    display: inline-flex;
    gap: 2px;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 11px;
    background: var(--bg);
  }

  .segment button {
    display: grid;
    height: 30px;
    place-items: center;
    padding: 0 14px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-3);
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: all .15s ease;
  }

  .segment button.active {
    background: var(--surface);
    color: var(--text-1);
    box-shadow: 0 1px 3px rgba(34, 30, 23, .12);
  }

  .view-toggle button {
    width: 32px;
    padding: 0;
    color: var(--text-3);
  }

  .view-toggle button.active {
    color: var(--text-1);
  }

  .sort {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .sort :global(svg) {
    position: absolute;
    left: 11px;
    pointer-events: none;
  }

  .sort select {
    appearance: none;
    height: 36px;
    padding: 0 30px 0 32px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    color: var(--text-2);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }

  /* ---------- grid ---------- */
  .workbook-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: 18px;
  }

  .workbook-card {
    position: relative;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: 18px;
    background: var(--surface);
    overflow: hidden;
    animation: omWorkbookFade .5s cubic-bezier(.2, .7, .2, 1) both var(--workbook-intro-delay, 0s);
    transition: box-shadow .2s ease, border-color .2s ease;
  }

  .workbook-card:hover {
    border-color: var(--border-dark);
    box-shadow: 0 22px 44px -22px rgba(34, 30, 23, .4);
  }

  .card-main {
    display: flex;
    width: 100%;
    flex-direction: column;
    padding: 0;
    border: 0;
    background: transparent;
    text-align: left;
    cursor: pointer;
  }

  .card-preview {
    position: relative;
    height: 118px;
    overflow: hidden;
  }

  .card-grid-bg {
    position: absolute;
    inset: 0;
    opacity: .5;
    background-size: 26px 26px;
    mask-image: linear-gradient(160deg, #000, transparent 75%);
    -webkit-mask-image: linear-gradient(160deg, #000, transparent 75%);
  }

  .card-kind {
    position: absolute;
    left: 18px;
    top: 18px;
    display: grid;
    width: 42px;
    height: 42px;
    place-items: center;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: 0 4px 12px -4px rgba(34, 30, 23, .18);
    transition: transform .2s ease;
  }

  .workbook-card:hover .card-kind {
    transform: translateY(-4px);
  }

  .card-info {
    display: flex;
    flex-direction: column;
    padding: 16px 18px 14px;
  }

  .tag {
    align-self: flex-start;
    padding: 2px 9px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
  }

  .card-info h3 {
    margin: 9px 0 6px;
    color: var(--text-1);
    font-size: 15px;
    font-weight: 700;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .card-sub {
    margin: 0 0 16px;
    color: var(--text-3);
    font-size: 12px;
  }

  .card-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }

  .updated {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text-3);
    font-size: 11.5px;
  }

  /* ---------- list ---------- */
  .workbook-table {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface);
    overflow: hidden;
  }

  .list-row {
    display: flex;
    align-items: center;
    gap: 16px;
    width: 100%;
    padding: 14px 18px;
    border: 0;
    border-bottom: 1px solid var(--border);
    background: transparent;
    text-align: left;
    cursor: pointer;
    animation: omWorkbookFade .5s cubic-bezier(.2, .7, .2, 1) both var(--workbook-intro-delay, 0s);
    transition: background .15s ease;
  }

  .list-row:last-child {
    border-bottom: 0;
  }

  .list-row:hover {
    background: var(--bg);
  }

  /* Keep the visual rise and stagger on decoration, not on the button or its
     container. The workbook has stable hit bounds as soon as it is visible. */
  .card-main > .card-preview,
  .card-main > .card-info,
  .list-row > span {
    pointer-events: none;
    animation: omWorkbookDecorRise .5s cubic-bezier(.2, .7, .2, 1) both var(--workbook-intro-delay, 0s);
  }

  @media (prefers-reduced-motion: reduce) {
    .workbook-card,
    .list-row,
    .card-main > .card-preview,
    .card-main > .card-info,
    .list-row > span {
      animation: none;
    }

    .workbook-card:hover .card-kind {
      transform: none;
    }
  }

  .list-icon {
    display: grid;
    width: 40px;
    height: 40px;
    flex-shrink: 0;
    place-items: center;
    border-radius: 11px;
  }

  .list-main {
    flex: 1;
    min-width: 0;
  }

  .list-title-row {
    display: flex;
    align-items: center;
    gap: 9px;
  }

  .list-title-row strong {
    color: var(--text-1);
    font-size: 14px;
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .list-title-row .tag {
    flex-shrink: 0;
    padding: 1px 8px;
    border-radius: 5px;
    font-size: 11px;
  }

  .list-main small {
    display: block;
    margin-top: 3px;
    color: var(--text-3);
    font-size: 12px;
  }

  .list-updated {
    width: 96px;
    flex-shrink: 0;
    text-align: right;
    color: var(--text-3);
    font-size: 12px;
  }

  /* ---------- states ---------- */
  .state-msg {
    padding: 48px 0;
    color: var(--text-3);
    font-size: 13px;
    text-align: center;
  }

  .state-msg.error {
    color: var(--error);
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 64px 20px;
    border: 1px dashed var(--border-dark);
    border-radius: 18px;
    background: var(--surface);
  }

  .empty-icon {
    display: grid;
    width: 60px;
    height: 60px;
    place-items: center;
    border-radius: 18px;
    background: var(--primary-light);
  }

  .empty p {
    margin: 0;
    color: var(--text-2);
    font-size: 14px;
  }

  /* ---------- more menu ---------- */
  .more-menu {
    position: absolute;
    top: 16px;
    right: 16px;
    z-index: 2;
    opacity: 0;
    pointer-events: none;
    transition: opacity .15s ease;
  }

  .workbook-card:hover .more-menu,
  .more-menu:focus-within {
    opacity: 1;
    pointer-events: auto;
  }

  .more-trigger {
    display: grid;
    width: 30px;
    height: 30px;
    place-items: center;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface);
    color: var(--text-2);
    cursor: pointer;
    box-shadow: 0 6px 16px rgba(34, 30, 23, .12);
  }

  .menu-popover {
    position: absolute;
    top: 36px;
    right: 0;
    display: none;
    min-width: 144px;
    padding: 5px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface);
    box-shadow: 0 14px 28px rgba(34, 30, 23, .14);
  }

  .more-menu:hover .menu-popover,
  .more-menu:focus-within .menu-popover {
    display: grid;
    gap: 2px;
  }

  .menu-popover button {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 8px 9px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
  }

  .menu-popover button:hover:not(:disabled) {
    background: var(--bg);
    color: var(--text-1);
  }

  .menu-popover button:disabled {
    opacity: .5;
    cursor: not-allowed;
  }

  @media (max-width: 960px) {
    :is(button, input, select) { min-height: 40px; min-width: 40px; }
    .content { padding: 20px 16px 48px; }
    .toolbar, .controls, .ai-banner, .ai-title { flex-wrap: wrap; }
    .ai-copy { min-width: 0; flex-basis: 190px; }
    .quick-actions { grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 10px; }
    .segment, .sort { height: auto; max-width: 100%; }
    .segment { flex-wrap: wrap; }
  }
</style>
