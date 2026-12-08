<script lang="ts">
  import { onMount } from "svelte";
  import LoginRoute from "./routes/auth/login.svelte";
  import CallbackRoute from "./routes/auth/callback.svelte";
  import AiDrawer from "./components/AiDrawer.svelte";
  import JijiAssistant from "./components/JijiAssistant.svelte";
  import JijiSupportWidget from "./components/JijiSupportWidget.svelte";
  import { ClipboardList } from "@lucide/svelte";
  import EditorScreen from "./screens/EditorScreen.svelte";
  import WorkspaceScreen from "./screens/WorkspaceScreen.svelte";
  import ContentReaderScreen from "./screens/ContentReaderScreen.svelte";
  import NoWorkspaceScreen from "./screens/NoWorkspaceScreen.svelte";
  import PlaceholderScreen from "./screens/PlaceholderScreen.svelte";
  import DiscoverScreen from "./screens/DiscoverScreen.svelte";
  import ClaimsPortalScreen from "./screens/ClaimsPortalScreen.svelte";
  import ObserverDashboardScreen from "./features/observer/ObserverDashboardScreen.svelte";
  import PublicAnnouncementsScreen from "./screens/PublicAnnouncementsScreen.svelte";
  import BillingQuotaScreen from "./screens/BillingQuotaScreen.svelte";
  import BillingClaimScreen from "./screens/BillingClaimScreen.svelte";
  import DeliveryWizardScreen from "./screens/DeliveryWizardScreen.svelte";
  import UpgradeProbeScreen from "./screens/UpgradeProbeScreen.svelte";
  import { isAuthenticated, logout, refresh, requireAuthenticatedRoute } from "./lib/auth";
  import { getSurreal } from "./lib/surreal";
  import { contentReaderPath, editorPath, isPublicRoute, parseRoute, workspacePath, type Route, type WorkspacePage } from "./lib/route";
  import { bootstrapWorkspace } from "./lib/switch-workspace.svelte";
  import { buildRiskReminderAiContext, type RiskNotification } from "./lib/risk-notifications";
  import type { AiDrawerContextSnapshot } from "./lib/ai-drawer";
  import { buildBrowserTitle } from "./lib/browser-title";
  import { localeTag } from "./lib/i18n/locale";
  import { claimsPortalShellCatalog, shellCatalog } from "./lib/i18n/shell";
  import { getCurrentWorkspace, getWorkspaceWriteStatus, retryWorkspaceWriteStatus } from "./lib/workspace-store.svelte";
  import { workspaceCatalog } from "./lib/i18n/workspace";
  import { editorStore } from "./lib/editor-store.svelte";
  import { editorUi } from "./features/editor/lib/editor-ui.svelte";
  import { dashboardStore } from "./features/dashboard/lib/dashboard-store.svelte";
  import { billingCatalog } from "./lib/i18n/billing";

  const REFRESH_INTERVAL_MS = 60_000;

  function initialRoute(): Route {
    if (typeof window === "undefined") return { kind: "home" };
    return parseRoute(window.location.pathname);
  }

  const bootRoute = initialRoute();
  let route = $state<Route>(bootRoute);
  let ready = $state(isPublicRoute(bootRoute));
  // workspace 直连建立状态：进入任何业务路由前必须先 bootstrapWorkspace 把连接拉起来。
  // "empty" = 账号还没有任何 workspace（区别于真正的连接错误），由 NoWorkspaceScreen 接管。
  let wsState = $state<"idle" | "connecting" | "ready" | "error" | "empty">("idle");
  let wsError = $state<{ key: "workspaceForbidden" | "sessionExpired" | "workspaceConnectionFailed"; detail?: string } | null>(null);
  // 空状态下是否允许创建（来自后端 listWorkspaces 的 canCreate）。
  let wsCanCreate = $state(false);
  // 上一次已 bootstrap 的 slug；slug 不变就不重复连库。
  let bootstrappedSlug = $state<string | null>(null);
  let aiDrawerOpen = $state(false);
  let aiContextOverride = $state<AiDrawerContextSnapshot | null>(null);
  const shellCopy = $derived($shellCatalog.messages);
  const shellLanguage = $derived($shellCatalog.language);
  const shellLang = $derived(localeTag(shellLanguage));
  const wsErrorText = $derived(wsError
    ? (shellLanguage === "zh" ? wsError.detail : undefined) ?? shellCopy[wsError.key]
    : null);

  const activeSheetName = $derived(
    editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId)?.label ?? null,
  );
  const browserTitle = $derived(buildBrowserTitle({
    route,
    workspaceSlug: getCurrentWorkspace()?.slug,
    workspaceName: getCurrentWorkspace()?.name,
    loadedWorkbookId: editorStore.workbook?.id,
    workbookName: editorStore.workbook?.name,
    activeSheetId: editorStore.activeSheetId,
    sheetName: activeSheetName,
    dashboardWorkbookId: dashboardStore.workbookId,
    dashboardTitle: dashboardStore.activePage?.title,
    editorPageKind: editorUi.pageKind,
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

  // 上一次已用于在线重签的 access token：silent refresh 轮换后需要重新 signin
  // SurrealDB（scope 在 IdP 会话侧持久，换新 token 仍带 db/ac claim）。
  let lastReauthToken: string | null = null;

  async function refreshSession(): Promise<string | null> {
    const token = await refresh();
    if (!token || token === lastReauthToken) return token;
    const first = lastReauthToken === null;
    lastReauthToken = token;
    // 首轮（连接尚未建立）不需要在线重签：建连本身会用最新 token。
    if (!first && wsState === "ready") {
      try {
        await getSurreal().authenticate(token);
      } catch {
        // 重签失败不致命：重连层退避重拨时会用已更新的 token 快照重试。
      }
    }
    return token;
  }

  /** 按当前路由建立 / 复用 workspace 直连；home 落地后跳到具体 /w/:slug。 */
  async function ensureWorkspace(): Promise<void> {
    const r = route;
    if (isPublicRoute(r) || r.kind === "ops" || r.kind === "billing-quota" || r.kind === "billing-claim" || r.kind === "delivery") {
      return;
    }

    const slug = r.kind === "workspace" || r.kind === "editor" || r.kind === "content-reader" ? r.slug : undefined;
    if (slug && slug === bootstrappedSlug && wsState === "ready") return;

    wsState = "connecting";
    wsError = null;
    let result;
    try {
      result = await bootstrapWorkspace(slug);
    } catch (error) {
      wsState = "error";
      wsError = { key: "workspaceConnectionFailed", detail: error instanceof Error ? error.message : undefined };
      return;
    }
    if (!result.ok) {
      // 账号无任何 workspace 不是连接错误：交给 NoWorkspaceScreen 引导创建 / 提示邀请。
      if (result.reason === "none") {
        wsCanCreate = result.canCreate;
        wsState = "empty";
        return;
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

    bootstrappedSlug = result.slug;
    wsState = "ready";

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
      await ensureWorkspace();
    })();

    const handlePopState = () => {
      syncRoute();
      void ensureWorkspace();
    };
    const refreshTimer = window.setInterval(() => {
      void refreshSession();
    }, REFRESH_INTERVAL_MS);
    window.addEventListener("popstate", handlePopState);

    return () => {
      window.clearInterval(refreshTimer);
      window.removeEventListener("popstate", handlePopState);
    };
  });
</script>

{#snippet writeStatusBanner()}
  {@const status = getWorkspaceWriteStatus()}
  {#if status !== "writable"}
    {@const messages = $workspaceCatalog.messages}
    <div class="workspace-read-only">
      <span role="status">{status === "lapsed" ? messages.hostedReadOnly
        : status === "checking" ? messages.writeStatusChecking : messages.writeStatusUnverified}</span>
      {#if status === "unverified"}
        <button type="button" onclick={retryWorkspaceWriteStatus}>{messages.retryWriteStatus}</button>
      {/if}
    </div>
  {/if}
{/snippet}

<svelte:head>
  <title>{browserTitle}</title>
</svelte:head>

{#if route.kind === "login"}
  <LoginRoute />
{:else if route.kind === "callback"}
  <CallbackRoute />
{:else if route.kind === "form" || route.kind === "form-success"}
  <main class="standalone">
    <PlaceholderScreen
      icon={ClipboardList}
      title={route.kind === "form-success" ? "提交成功" : "公开表单待迁移"}
      desc={route.kind === "form-success"
        ? "表单已提交。公开表单发布功能正在迁移中。"
        : "公开表单发布功能尚未迁移。如需录入数据，请登录后在工作簿内操作。"}
      actionLabel="前往登录"
      onaction={() => navigateTo("/auth/login")}
    />
  </main>
{:else if route.kind === "discover"}
  <DiscoverScreen onlogin={() => navigateTo("/auth/login")} />
{:else if route.kind === "claims-portal"}
  {#key route.slug + "/" + route.token}
    <ClaimsPortalScreen slug={route.slug} token={route.token} />
  {/key}
{:else if route.kind === "public-announcements"}
  {#key route.slug}
    <PublicAnnouncementsScreen slug={route.slug} />
  {/key}
{:else if route.kind === "observer-portal"}
  {#key route.slug}
    <ObserverDashboardScreen slug={route.slug} />
  {/key}
{:else if route.kind === "upgrade-probe"}
  {#key route.upgradeId}
    <UpgradeProbeScreen id={route.upgradeId} />
  {/key}
{:else if ready && isAuthenticated()}
  {#if route.kind === "ops"}
    <main class="ops-migration">
      <h1>运营控制台已迁移</h1>
      <p>配额与平台运营功能已移到独立运营控制台。</p>
      <a href="/ops/">打开独立运营控制台</a>
      <button type="button" onclick={() => navigateTo("/")}>返回首页</button>
    </main>
  {:else if route.kind === "delivery"}
    {#key route.orderId}
      <DeliveryWizardScreen orderId={route.orderId} onback={() => navigateTo("/")} />
    {/key}
  {:else if route.kind === "billing-quota"}
    <BillingQuotaScreen
      accountKey={route.accountKey}
      onback={() => navigateTo("/")}
      onopenworkspace={(slug) => navigateTo(workspacePath(slug, "admin"))}
    />
  {:else if route.kind === "billing-claim"}
    <BillingClaimScreen />
  {:else if wsState === "connecting" || wsState === "idle"}
    <main class="loading" lang={shellLang} aria-live="polite">{shellCopy.connectingWorkspace}</main>
  {:else if wsState === "empty"}
    <NoWorkspaceScreen
      canCreate={wsCanCreate}
      oncreated={() => {
        // 创建对话框已 enterWorkspace + navigate /w/:slug；重新同步路由并 bootstrap 进入。
        syncRoute();
        void ensureWorkspace();
      }}
    />
  {:else if wsState === "error"}
    <main class="loading" lang={shellLang} aria-live="polite">
      <p>{wsErrorText}</p>
      <button type="button" onclick={() => void logout()}>{shellCopy.signInAgain}</button>
    </main>
  {:else if route.kind === "editor"}
    {@const r = route}
    <div class="app-with-ai">
      <main class="editor-shell app-main">
        {@render writeStatusBanner()}
        <EditorScreen
          slug={r.slug}
          workbookId={r.workbookId}
          sheetId={r.sheetId}
          onback={() => navigatePage(r.slug, "home")}
          onroute={navigateTo}
          selectedRecordId={new URLSearchParams(window.location.search).get("record")}
        />
      </main>
      <AiDrawer
        open={aiDrawerOpen}
        workspaceSlug={r.slug}
        routeScreen="editor"
        contextOverride={aiContextOverride}
        onclose={() => (aiDrawerOpen = false)}
      />
      {#if !aiDrawerOpen}
        <button type="button" class="ai-launcher" lang={shellLang} aria-label={shellCopy.askJiji} onclick={openAiDrawer}>
          <JijiAssistant state="idle" size={34} />
          <span>{shellCopy.askJiji}</span>
        </button>
      {/if}
    </div>
  {:else if route.kind === "content-reader"}
    {@const r = route}
    <ContentReaderScreen
      slug={r.slug}
      publicId={r.publicId}
      onback={() => navigateTo(workspacePath(r.slug, "content"))}
    />
  {:else if route.kind === "workspace"}
    {@const r = route}
    <div class="app-with-ai">
      <main class="app-main">
        {@render writeStatusBanner()}
        <WorkspaceScreen
          slug={r.slug}
          page={r.page}
          onopenworkbook={(workbookId) => openWorkbook(r.slug, workbookId)}
          onopenaichat={openAiDrawer}
          onopenrecord={(target) => openNotificationRecord(r.slug, target)}
          onasknotification={askAboutNotification}
          onopenquota={(slug) => navigatePage(slug, "admin")}
          onnavigate={(page) => navigatePage(r.slug, page)}
          onopencontent={(publicId) => navigateTo(contentReaderPath(r.slug, publicId))}
        />
      </main>
      <AiDrawer
        open={aiDrawerOpen}
        workspaceSlug={r.slug}
        routeScreen={r.page === "dashboard" ? "dashboard" : "workspace"}
        contextOverride={aiContextOverride}
        onclose={() => (aiDrawerOpen = false)}
      />
      {#if !aiDrawerOpen}
        <button type="button" class="ai-launcher" lang={shellLang} aria-label={shellCopy.askJiji} onclick={openAiDrawer}>
          <JijiAssistant state="idle" size={34} />
          <span>{shellCopy.askJiji}</span>
        </button>
      {/if}
    </div>
  {:else}
    <main class="loading" lang={shellLang} aria-live="polite">{shellCopy.enteringWorkspace}</main>
  {/if}
{:else}
  <main class="loading" lang={shellLang} aria-live="polite">{shellCopy.checkingSession}</main>
{/if}

{#if route.kind !== "callback" && route.kind !== "ops" && route.kind !== "observer-portal" && !(ready && isAuthenticated() && wsState === "ready" && (route.kind === "workspace" || route.kind === "editor"))}
  <JijiSupportWidget catalog={route.kind === "claims-portal" ? claimsPortalShellCatalog : shellCatalog} />
{/if}

<style>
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

  .app-with-ai {
    position: relative;
    display: flex;
    height: 100vh;
    min-width: 0;
    overflow: hidden;
    font-family: var(--font-sans);
  }

  .app-main {
    min-width: 0;
    flex: 1;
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

  .ai-launcher {
    position: fixed;
    right: 22px;
    bottom: 22px;
    z-index: 25;
    display: inline-flex;
    height: 48px;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 0 16px 0 8px;
    border: 1px solid color-mix(in srgb, var(--gold) 22%, transparent);
    border-radius: var(--radius-pill);
    background: var(--ink);
    color: var(--ink-foreground);
    box-shadow: 0 12px 28px rgba(22, 21, 19, .24);
    cursor: pointer;
    font-size: 13px;
    font-weight: 650;
  }

  .ai-launcher:hover {
    background: var(--ink-2);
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
