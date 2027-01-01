<script lang="ts">
  import { listRetries, slowListMessage } from "./lib/workspace-list-progress";
  import { listTimeout } from "./lib/workspace-read-request";
  import { cancelExitOnReload } from "./lib/meeting/resume-exit";
  import { hostedProviderEnabled } from "./lib/provider-links";
  import { booksReady, openingBook } from "./lib/startup-rum";
  import { apiUnavailable, pendingRecovery } from "./lib/api-outage";
  import { getSurreal } from "./lib/surreal";
  import { reopen, saveBooks, type BookLink } from "./lib/reopen";
  import LazyScreen from "./components/LazyScreen.svelte";
  import QuotaToast from "./components/quota/QuotaToast.svelte";
  import WorkspaceTrialReminder from "./components/quota/WorkspaceTrialReminder.svelte";
  import WorkspaceAccessRecovery from "./components/WorkspaceAccessRecovery.svelte";
  import { onMount, untrack } from "svelte";
  import type { InitialWorkspaces } from "./lib/initial-workspaces";
  import type { InitialStartup } from "./lib/startup-workspace";
  import { preloadWorkbookEdit } from "./lib/workbook-edit-preload";
  import AiLauncher from "./components/AiLauncher.svelte";
  import JijiSupportWidget from "./components/JijiSupportWidget.svelte";
  import { ClipboardList } from "@lucide/svelte";
  import PlaceholderScreen from "./screens/PlaceholderScreen.svelte";
  import { startWorkbookRead, type InitialWorkbooks } from "./lib/initial-workbooks";
  import { freshSessionToken, isAuthenticated, logout, refresh, requireAuthenticatedRoute } from "./lib/auth";
  import { contentReaderPath, editorPath, isPublicRoute, parseRoute, workspacePath, type Route, type WorkspacePage } from "./lib/route";
  import { bootstrapWorkspace, takeNavigationList } from "./lib/switch-workspace.svelte";
  import { reportWorkspaceEntryFailure, workspaceEntryFailureCategory } from "./lib/workspace-entry-error";
  import { buildRiskReminderAiContext } from "./lib/risk-reminder-context";
  import type { RiskNotification } from "./lib/risk-notifications";
  import { pendingRun } from "./lib/ai-pending";
  import type { AiDrawerContextSnapshot } from "./lib/ai-drawer";
  import { buildBrowserTitle } from "./lib/browser-title";
  import { localeTag } from "./lib/i18n/locale";
  import { claimsPortalShellCatalog, shellCatalog } from "./lib/i18n/shell";
  import { getConnectionState, getMembershipChange, getCurrentWorkspace, getWorkspaceRecoveryNotice, getWorkspaceWriteStatus, retryWorkspaceWriteStatus } from "./lib/workspace-store.svelte";
  import { workspaceCatalog } from "./lib/i18n/workspace";
  import { startIdleRefresh } from "./lib/idle-refresh";
  import { billingCatalog } from "./lib/i18n/billing";

  let { initialWorkspaces, initialStartup, workspaceScreen }: {
    initialWorkspaces?: InitialWorkspaces;
    initialStartup?: InitialStartup;
    workspaceScreen?: Promise<typeof import("./screens/WorkspaceScreen.svelte")>;
  } = $props();

  function initialRoute(): Route {
    if (typeof window === "undefined") return { kind: "home" };
    return parseRoute(window.location.pathname);
  }

  const bootRoute = initialRoute();
  if (bootRoute.kind === "workspace" && bootRoute.page === "meeting") cancelExitOnReload();
  // 与票据刷新及连库并行，只预取本次访问的首屏。保留原 Promise，
  // 让失败在对应 UI 挂载后统一恢复，包括 Vite 发出的 CSS 预加载错误。
  const loadWorkspace = () => import("./screens/WorkspaceScreen.svelte");
  // 标题只在编辑器加载后读取表格状态，避免首页引入整套编辑器数据层。
  let editorTitle = $state.raw<typeof import("./screens/EditorScreen.svelte").editorTitleFields>();
  async function loadEditor() {
    const screen = await import("./screens/EditorScreen.svelte");
    editorTitle = screen.editorTitleFields;
    return screen;
  }
  const initialWorkspace = bootRoute.kind === "home" || bootRoute.kind === "workspace" ? untrack(() => workspaceScreen) ?? loadWorkspace() : null;
  const initialEditor = bootRoute.kind === "editor" ? loadEditor() : null;
  void (initialWorkspace ?? initialEditor)?.catch(() => {});

  function hasPendingRun(slug: string): boolean {
    try { return Boolean(pendingRun(slug, window.sessionStorage)); }
    catch { return false; }
  }

  let route = $state<Route>(bootRoute);
  let ready = $state(isPublicRoute(bootRoute));
  // workspace 直连建立状态：进入任何业务路由前必须先 bootstrapWorkspace 把连接拉起来。
  // "empty" = 账号还没有任何 workspace（区别于真正的连接错误），由 NoWorkspaceScreen 接管。
  let preview = $state.raw<BookLink[]>([]);
  let requested = $state<string>();
  let wsState = $state<"idle" | "connecting" | "ready" | "error" | "empty">("idle");
  let wsError = $state<{ key: "workspaceForbidden" | "sessionExpired" | "workspaceConnectionFailed"; detail?: string } | null>(null);
  // 空状态下是否允许创建（来自后端 listWorkspaces 的 canCreate）。
  let wsCanCreate = $state(false);
  // 上一次已 bootstrap 的 slug；slug 不变就不重复连库。
  let bootstrappedSlug = $state<string | null>(null);
  let workspaceEntry = 0;
  let firstBooks = $state.raw<InitialWorkbooks>();
  const supportEnabled = hostedProviderEnabled();
  let supportOpen = $state(false);
  let aiDrawerOpen = $state(false);
  let editorActiveScope = $state<string | null>(null);
  let aiContextOverride = $state<AiDrawerContextSnapshot | null>(null);
  $effect(() => {
    if (route.kind !== "editor" && editorActiveScope !== null) editorActiveScope = null;
  });
  const shellCopy = $derived($shellCatalog.messages);
  const shellLanguage = $derived($shellCatalog.language);
  const shellLang = $derived(localeTag(shellLanguage));
  const wsErrorText = $derived(wsError?.detail === listTimeout ? slowListMessage(shellLanguage, true) : wsError
    ? (shellLanguage === "zh" ? wsError.detail : undefined) ?? shellCopy[wsError.key]
    : null);

  const browserTitle = $derived(getMembershipChange() ? shellCopy.brand : buildBrowserTitle({
    route,
    workspaceSlug: getCurrentWorkspace()?.slug,
    workspaceName: getCurrentWorkspace()?.name,
    ...(route.kind === "editor" ? editorTitle?.() : {}),
    billingPageTitle: route.kind === "billing-claim" ? $billingCatalog.messages.claim.title : $billingCatalog.messages.title,
  }, shellCopy));

  function currentPath(): string {
    return `${window.location.pathname}${window.location.search}${window.location.hash}`;
  }

  function syncRoute(): void {
    route = parseRoute(window.location.pathname);
  }

  function navigateTo(path: string): void {
    window.history.pushState({}, "", path);
    syncRoute();
    void ensureWorkspace();
  }

  function navigatePage(slug: string, page: WorkspacePage): void {
    navigateTo(workspacePath(slug, page));
  }

  function openWorkbook(slug: string, workbookId: string): void {
    // The user has chosen a workbook in the verified workspace. Warm the
    // grid's small, late-loaded public module alongside the editor chunk.
    preloadWorkbookEdit();
    navigateTo(editorPath(slug, workbookId));
  }

  function openAiDrawer(): void {
    aiContextOverride = null;
    aiDrawerOpen = true;
  }

  function askAboutNotification(notification: RiskNotification): void {
    aiContextOverride = buildRiskReminderAiContext(notification);
    aiDrawerOpen = true;
  }

  function openNotificationRecord(
    slug: string,
    target: { workbookId: string; sheetId: string; recordId: string },
  ): void {
    navigateTo(`${editorPath(slug, target.workbookId, target.sheetId)}?record=${encodeURIComponent(target.recordId)}`);
  }

  const refreshSession = refresh;

  /** 按当前路由建立 / 复用 workspace 直连；home 落地后跳到具体 /w/:slug。 */
  async function ensureWorkspace(initial?: InitialWorkspaces, startup?: InitialStartup): Promise<void> {
    const r = route;
    const entry = ++workspaceEntry;
    const current = () => workspaceEntry === entry && route === r && isAuthenticated();
    if (isPublicRoute(r) || r.kind === "ops" || r.kind === "billing-quota" || r.kind === "billing-claim" || r.kind === "delivery") {
      return;
    }

    const slug = r.kind === "workspace" || r.kind === "editor" || r.kind === "content-reader" ? r.slug : undefined;
    if (slug && slug === bootstrappedSlug && wsState === "ready") return;

    preview = [];
    requested = undefined;
    wsState = "connecting";
    wsError = null;
    const home = r.kind === "home" || (r.kind === "workspace" && r.page === "home");
    let incoming: InitialWorkbooks | undefined;
    const ticket = freshSessionToken();
    if (home && slug && !initial && !startup) initial = takeNavigationList(slug);
    if (home && !initial && !startup && !bootstrappedSlug) {
      const saved = await reopen(slug, freshSessionToken);
      if (!current()) return;
      if (slug && saved?.denied) {
        wsState = "error";
        wsError = { key: "workspaceForbidden" };
        return;
      }
      const target = saved?.target;
      if (target && saved.links && ticket === freshSessionToken()) {
        preview = saved.links;
        initial = async () => ticket === freshSessionToken() ? { workspaces: [target], canCreate: false } : undefined;
      }
    }
    let result;
    // Never remount an active editor on recovery. Only resume an incomplete bootstrap.
    for (;;) {
      try {
        result = await bootstrapWorkspace(slug, initial, startup, home && (startup || initial) ? (conn) => {
          if (current()) incoming = startWorkbookRead(conn, freshSessionToken);
        } : undefined, current);
        if (!current()) return;
        if (result.ok || result.reason !== "error" || result.noStartupReplay || !pendingRecovery()) break;
      } catch (error) {
        if (!current()) return;
        if (!pendingRecovery()) {
          reportWorkspaceEntryFailure(workspaceEntryFailureCategory(error));
          wsState = "error";
          wsError = { key: "workspaceConnectionFailed", detail: error instanceof Error ? error.message : undefined };
          return;
        }
      }
      preview = [];
      await pendingRecovery();
      if (!current()) return;
      initial = undefined;
      startup = undefined;
    }
    if (!current()) return;
    if (!result.ok) {
      // 账号无任何 workspace 不是连接错误：交给 NoWorkspaceScreen 引导创建 / 提示邀请。
      if (result.reason === "none" && slug !== undefined) {
        wsState = "error";
        wsError = { key: "workspaceForbidden" };
        return;
      }
      if (result.reason === "none") {
        wsCanCreate = result.canCreate;
        wsState = "empty";
        return;
      }
      if (result.reason === "error" || result.reason === "result-unknown") {
        reportWorkspaceEntryFailure(result.category ?? (result.reason === "result-unknown" ? "selection-unconfirmed" : "selection"));
      }
      wsState = "error";
      wsError =
        result.reason === "forbidden"
          ? { key: "workspaceForbidden" }
          : result.reason === "refresh-failed"
            ? { key: "sessionExpired" }
            : { key: "workspaceConnectionFailed", detail: result.message };
      return;
    }

    if (!current()) return;
    const read = incoming;
    const readyToken = freshSessionToken();
    const selectedSlug = result.slug;
    firstBooks = read && (async conn => {
      const rows = await read(conn);
      if (rows && readyToken && readyToken === freshSessionToken() && !getMembershipChange()) {
        saveBooks(readyToken, selectedSlug, rows);
      }
      return rows;
    });
    let open: string | undefined;
    if (preview.length && firstBooks) {
      const active = getSurreal();
      const rows = await firstBooks(active);
      if (!current() || getMembershipChange()) return;
      if (readyToken !== freshSessionToken()) {
        preview = [];
        wsState = "error";
        wsError = { key: "sessionExpired" };
        return;
      }
      firstBooks = rows ? async conn => conn === active && readyToken === freshSessionToken() ? rows : undefined : undefined;
      if (requested && rows?.some(row => String(row.id) === requested)) open = requested;
    }
    preview = [];
    bootstrappedSlug = result.slug;
    wsState = "ready";
    if (open) return openWorkbook(result.slug, open);

    // 根路径 / 缺 slug：连上后跳到具体 workspace URL，让地址栏可分享。
    if (r.kind === "home") {
      window.history.replaceState({}, "", workspacePath(result.slug));
      syncRoute();
    }
  }

  onMount(() => {
    syncRoute();

    if (isPublicRoute(route)) {
      // 公开路由不强制登录；已登录访客静默刷新 token，让 evaluate 可走成员路径。
      ready = true;
      if (route.kind === "discover" && isAuthenticated()) void refreshSession();
      return;
    }

    if (!requireAuthenticatedRoute(currentPath())) return;

    ready = true;
    void (async () => {
      const token = await refreshSession();
      if (!token) return;
      await ensureWorkspace(initialWorkspaces, initialStartup);
    })();

    const handlePopState = () => {
      syncRoute();
      void ensureWorkspace();
    };
    const stopRefresh = startIdleRefresh("session", async () => {
      await refreshSession();
      return "ok";
    });
    window.addEventListener("popstate", handlePopState);

    return () => {
      workspaceEntry++;
      stopRefresh();
      window.removeEventListener("popstate", handlePopState);
    };
  });
</script>

{#if $apiUnavailable}
  <div class="service-outage" role="status" lang={shellLang}>{shellCopy.serviceUnavailable}</div>
{/if}

{#key getCurrentWorkspace()?.dbName}
  {#key getCurrentWorkspace()?.slug}
    <QuotaToast database={getCurrentWorkspace()?.dbName} slug={getCurrentWorkspace()?.slug} admin={getCurrentWorkspace()?.role === "admin"} />
  {/key}
{/key}

{#snippet writeStatusBanner()}
  {@const status = getWorkspaceWriteStatus()}
  {@const connection = getConnectionState()}
  {#if status !== "writable" && getWorkspaceRecoveryNotice() !== "quiet"}
    {@const messages = $workspaceCatalog.messages}
    <div class="workspace-read-only">
      <span role="status">{connection === "closing" ? messages.databaseReconnecting
        : connection === "closed" ? messages.databaseDisconnected
        : status === "lapsed" ? messages.hostedReadOnly
        : status === "upgrading" ? messages.upgradeReadOnly
        : status === "checking" ? messages.writeStatusChecking : messages.writeStatusUnverified}</span>
      {#if connection === "closed"}
        <button type="button" onclick={() => void logout()}>{shellCopy.signInAgain}</button>
      {:else if connection === "open" && status === "lapsed"}
        {@const scope = getCurrentWorkspace()}
        {#if scope?.slug && scope.role === "admin"}
          <a href={workspacePath(scope.slug, "billing")}>{messages.upgradeOrRenew}</a>
        {:else}
          <span>{$billingCatalog.messages.contactWorkspaceAdmin}</span>
        {/if}
      {:else if connection === "open" && status === "unverified"}
        <button type="button" onclick={retryWorkspaceWriteStatus}>{messages.retryWriteStatus}</button>
      {/if}
    </div>
  {/if}
{/snippet}

<svelte:head>
  <title>{browserTitle}</title>
</svelte:head>

{#if getMembershipChange() && !isPublicRoute(route)}
  <main class="loading" lang={shellLang} aria-live="polite">
    {#if getMembershipChange() === "demoted"}
      <p>{shellCopy.workspaceRoleChanged}</p>
      <button type="button" onclick={() => window.location.reload()}>{shellCopy.reloadPage}</button>
    {:else}
      <p>{shellCopy.workspaceForbidden}</p>
      <WorkspaceAccessRecovery />
    {/if}
  </main>
{:else if route.kind === "login"}
  <LazyScreen load={() => import("./routes/auth/login.svelte")}>
    {#snippet children(LoginRoute)}<LoginRoute />{/snippet}
  </LazyScreen>
{:else if route.kind === "callback"}
  <LazyScreen load={() => import("./routes/auth/callback.svelte")}>
    {#snippet children(CallbackRoute)}<CallbackRoute />{/snippet}
  </LazyScreen>
{:else if route.kind === "form" || route.kind === "form-success"}
  <main class="standalone">
    <PlaceholderScreen
      icon={ClipboardList}
      title={route.kind === "form-success" ? shellCopy.pages.submitted : shellCopy.pages.form}
      desc={route.kind === "form-success"
        ? shellCopy.pages.sent
        : shellCopy.pages.pending}
      actionLabel={shellCopy.pages.login}
      onaction={() => navigateTo("/auth/login")}
    />
  </main>
{:else if route.kind === "discover"}
  <LazyScreen load={() => import("./screens/DiscoverScreen.svelte")}>
    {#snippet children(DiscoverScreen)}
      <DiscoverScreen onlogin={() => navigateTo("/auth/login")} oncontact={supportEnabled ? () => (supportOpen = true) : undefined} />
    {/snippet}
  </LazyScreen>
{:else if route.kind === "claims-portal"}
  {@const r = route}
  {#key r.slug + "/" + r.token}
    <LazyScreen load={() => import("./screens/ClaimsPortalScreen.svelte")}>
      {#snippet children(ClaimsPortalScreen)}
        <ClaimsPortalScreen slug={r.slug} token={r.token} />
      {/snippet}
    </LazyScreen>
  {/key}
{:else if route.kind === "public-announcements"}
  {@const r = route}
  {#key r.slug}
    <LazyScreen load={() => import("./screens/PublicAnnouncementsScreen.svelte")}>
      {#snippet children(PublicAnnouncementsScreen)}
        <PublicAnnouncementsScreen slug={r.slug} />
      {/snippet}
    </LazyScreen>
  {/key}
{:else if route.kind === "observer-portal"}
  {@const r = route}
  {#key r.slug}
    <LazyScreen load={() => import("./features/observer/ObserverDashboardScreen.svelte")}>
      {#snippet children(ObserverDashboardScreen)}
        <ObserverDashboardScreen slug={r.slug} />
      {/snippet}
    </LazyScreen>
  {/key}
{:else if route.kind === "upgrade-probe"}
  {@const r = route}
  {#key r.upgradeId}
    <LazyScreen load={() => import("./screens/UpgradeProbeScreen.svelte")}>
      {#snippet children(UpgradeProbeScreen)}
        <UpgradeProbeScreen id={r.upgradeId} />
      {/snippet}
    </LazyScreen>
  {/key}
{:else if ready && isAuthenticated()}
  {#if route.kind === "ops"}
    <main class="ops-migration">
      <h1>{shellCopy.pages.ops}</h1>
      <p>{shellCopy.pages.opsDesc}</p>
      <a href="/ops/">{shellCopy.pages.openOps}</a>
      <button type="button" onclick={() => navigateTo("/")}>{shellCopy.pages.back}</button>
    </main>
  {:else if route.kind === "delivery"}
    {@const r = route}
    {#key r.orderId}
      <LazyScreen load={() => import("./screens/DeliveryWizardScreen.svelte")}>
        {#snippet children(DeliveryWizardScreen)}
          <DeliveryWizardScreen orderId={r.orderId} onback={() => navigateTo("/")} />
        {/snippet}
      </LazyScreen>
    {/key}
  {:else if route.kind === "billing-quota"}
    {@const r = route}
    <LazyScreen load={() => import("./screens/BillingQuotaScreen.svelte")}>
      {#snippet children(BillingQuotaScreen)}
        <BillingQuotaScreen
          accountKey={r.accountKey}
          onback={() => navigateTo("/")}
          onopenworkspace={(slug) => navigateTo(workspacePath(slug, "admin"))}
        />
      {/snippet}
    </LazyScreen>
  {:else if route.kind === "billing-claim"}
    <LazyScreen load={() => import("./screens/BillingClaimScreen.svelte")}>
      {#snippet children(BillingClaimScreen)}
        <BillingClaimScreen />
      {/snippet}
    </LazyScreen>
  {:else if wsState === "connecting" || wsState === "idle"}
    {#if preview.length && (route.kind === "home" || (route.kind === "workspace" && route.page === "home"))}
      <main class="book-preview" use:booksReady lang={shellLang}>
        <p role="status">{$listRetries ? slowListMessage(shellLanguage) : shellCopy.connectingWorkspace}</p>
        {#each preview as book}
          <button class="list-row" aria-pressed={requested === book.id} onclick={() => {
            openingBook();
            requested = book.id;
            preloadWorkbookEdit();
            void loadEditor().catch(() => {});
          }}>{book.name}</button>
        {/each}
      </main>
    {:else}
      <main class="loading" lang={shellLang} aria-live="polite">{$listRetries ? slowListMessage(shellLanguage) : shellCopy.connectingWorkspace}</main>
    {/if}
  {:else if wsState === "empty"}
    <LazyScreen load={() => import("./screens/NoWorkspaceScreen.svelte")}>
      {#snippet children(NoWorkspaceScreen)}
        <NoWorkspaceScreen
          canCreate={wsCanCreate}
          oncreated={() => {
            // The successful switch already navigated and dispatched popstate.
            // Only a no-op that actually leaves the empty root needs fallback.
            if (route.kind === "home" && wsState === "empty") {
              syncRoute();
              void ensureWorkspace();
            }
          }}
        />
      {/snippet}
    </LazyScreen>
  {:else if wsState === "error"}
    <main class="loading" lang={shellLang} aria-live="polite">
      <p>{wsErrorText}</p>
      {#if wsError?.key === "workspaceForbidden"}<WorkspaceAccessRecovery />
      {:else}
        {#if wsError?.key === "workspaceConnectionFailed"}
          <button type="button" onclick={() => void ensureWorkspace()}>{shellCopy.reconnectWorkspace}</button>
        {/if}
        <button type="button" onclick={() => void logout()}>{shellCopy.signInAgain}</button>
      {/if}
    </main>
  {:else if route.kind === "editor"}
    {@const r = route}
    {@const editorScope = `${r.slug}/${r.workbookId}`}
    <div class="app-with-ai">
      <main class="editor-shell app-main">
        {@render writeStatusBanner()}
        <WorkspaceTrialReminder slug={r.slug} />
        <LazyScreen load={() => initialEditor ?? loadEditor()}>
          {#snippet children(EditorScreen)}
            <EditorScreen
              slug={r.slug}
              workbookId={r.workbookId}
              sheetId={r.sheetId}
              onback={() => navigatePage(r.slug, "home")}
              onroute={navigateTo}
              onavailabilitychange={(available) => {
                if (route.kind !== "editor" || `${route.slug}/${route.workbookId}` !== editorScope) return;
                editorActiveScope = available ? editorScope : null;
                if (!available) aiDrawerOpen = false;
              }}
              selectedRecordId={new URLSearchParams(window.location.search).get("record")}
            />
          {/snippet}
        </LazyScreen>
      </main>
      {#if editorActiveScope === editorScope}
      <LazyScreen load={() => import("./components/AiDrawer.svelte")} enabled={aiDrawerOpen || hasPendingRun(r.slug)}>
        {#snippet children(AiDrawer)}
          <AiDrawer
            open={aiDrawerOpen}
            workspaceSlug={r.slug}
            routeScreen="editor"
            contextOverride={aiContextOverride}
            onclose={() => (aiDrawerOpen = false)}
          />
        {/snippet}
      </LazyScreen>
      {#if !aiDrawerOpen}
        <AiLauncher onclick={openAiDrawer} />
      {/if}
      {/if}
    </div>
  {:else if route.kind === "content-reader"}
    {@const r = route}
    <LazyScreen load={() => import("./screens/ContentReaderScreen.svelte")}>
      {#snippet children(ContentReaderScreen)}
        <ContentReaderScreen
          slug={r.slug}
          publicId={r.publicId}
          onback={() => navigateTo(workspacePath(r.slug, "content"))}
        />
      {/snippet}
    </LazyScreen>
  {:else if route.kind === "workspace"}
    {@const r = route}
    <div class="app-with-ai">
      <main class="app-main">
        {@render writeStatusBanner()}
        <LazyScreen load={() => initialWorkspace ?? loadWorkspace()}>
          {#snippet children(WorkspaceScreen)}
            <WorkspaceScreen
              {firstBooks}
              slug={r.slug}
              page={r.page}
              onopenworkbook={(workbookId) => { openingBook(); openWorkbook(r.slug, workbookId); }}
              onopenaichat={openAiDrawer}
              onopenrecord={(target) => openNotificationRecord(r.slug, target)}
              onasknotification={askAboutNotification}
              onopenquota={(slug) => navigatePage(slug, "admin")}
              onnavigate={(page) => navigatePage(r.slug, page)}
              onopencontent={(publicId) => navigateTo(contentReaderPath(r.slug, publicId))}
            />
          {/snippet}
        </LazyScreen>
      </main>
      <LazyScreen load={() => import("./components/AiDrawer.svelte")} enabled={aiDrawerOpen || hasPendingRun(r.slug)}>
        {#snippet children(AiDrawer)}
          <AiDrawer
            open={aiDrawerOpen}
            workspaceSlug={r.slug}
            routeScreen={r.page === "dashboard" ? "dashboard" : "workspace"}
            contextOverride={aiContextOverride}
            onclose={() => (aiDrawerOpen = false)}
          />
        {/snippet}
      </LazyScreen>
      {#if !aiDrawerOpen}
        <AiLauncher onclick={openAiDrawer} />
      {/if}
    </div>
  {:else}
    <main class="loading" lang={shellLang} aria-live="polite">{shellCopy.enteringWorkspace}</main>
  {/if}
{:else}
  <main class="loading" lang={shellLang} aria-live="polite">{shellCopy.checkingSession}</main>
{/if}

{#if route.kind !== "callback" && route.kind !== "ops" && route.kind !== "observer-portal" && !(ready && isAuthenticated() && wsState === "ready" && (route.kind === "workspace" || route.kind === "editor"))}
  {#if supportEnabled}<JijiSupportWidget bind:open={supportOpen} catalog={route.kind === "claims-portal" ? claimsPortalShellCatalog : shellCatalog} />{/if}
{/if}

<style>
  .book-preview { max-width: 900px; margin: auto; padding: 24px; }
  .book-preview button { width: 100%; text-align: start; padding: 14px; border: none; background: transparent; color: inherit; cursor: pointer; overflow-wrap: anywhere; }
  .book-preview button:hover, .book-preview button[aria-pressed="true"] { background: #80808022; }

  .service-outage {
    position: fixed;
    inset: 12px 12px auto;
    z-index: 11000;
    margin: auto;
    width: fit-content;
    max-width: calc(100vw - 24px);
    padding: 10px 16px;
    border: 1px solid #efbd99;
    border-radius: 10px;
    background: #fff7ed;
    color: #842d12;
    pointer-events: none;
  }

  .editor-shell,
  .standalone,
  .loading {
    box-sizing: border-box;
    min-height: 100vh;
    font-family: var(--font-sans);
  }

  .editor-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
  }

  .workspace-read-only {
    flex: none;
    position: relative;
    z-index: 20;
    margin: 0;
    padding: 8px 16px;
    background: var(--surface-2);
    border-bottom: 1px solid var(--gold);
  }

  .standalone {
    display: flex;
  }

  .loading {
    display: grid;
    place-items: center;
    gap: 1rem;
    padding: 2rem;
  }

  .loading {
    color: var(--text-2);
  }

  .ops-migration {
    max-width: 560px;
    margin: 15vh auto;
    padding: 32px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--panel);
  }

  .ops-migration h1 { margin: 0 0 12px; font-size: 24px; }
  .ops-migration p { color: var(--text-2); }
  .ops-migration a, .ops-migration button {
    display: inline-block;
    margin: 12px 12px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--soft);
    color: var(--text);
    cursor: pointer;
    text-decoration: none;
  }
</style>
