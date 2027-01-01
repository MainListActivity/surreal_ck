import { rememberEntry } from "./lib/startup-clock";

import "./app.css";
import { monitorApi } from "./lib/api-outage";
import { readInitialWorkspaces, type InitialWorkspaces } from "./lib/initial-workspaces";
import { mount, unmount } from "svelte";
import { browserChunkRecoveryEnv, recoverFromStaleChunks } from "./lib/chunk-recovery";
import { loadFailureZh } from "./lib/i18n/load-failure.zh";
import { loadFailureEn } from "./lib/i18n/load-failure.en";
import { currentLocale, setPageLocale } from "./lib/i18n/locale";
import { rememberLoginLocale, resolvePublicLocale } from "./lib/i18n/public-locale";
import { isPublicRoute, parseRoute } from "./lib/route";
import { parseRosterInvitation } from "./lib/meeting/roster-invitation";
import { RUM_PATH, webRumRouteTemplate } from "@surreal-ck/shared/rum-constants";
import { RUM_ERROR_PATH } from "@surreal-ck/shared/rum-constants";
import type { InitialStartup } from "./lib/startup-workspace";

import { getWebRuntimeConfig, showWebConfigurationError } from "./runtime-config";
import { browserTabSession } from "./lib/browser-tab-session";
import { browserSessionCopy } from "./lib/i18n/browser-session";

const runtime = getWebRuntimeConfig();
// Install before dynamic clients capture fetch. Only monitor the configured API origin.
if (runtime) {
  const apiOrigin = new URL(runtime.apiBaseUrl || "/", location.origin);
  window.fetch = monitorApi(window.fetch.bind(window), new URL("/api/health", apiOrigin));
}

// 浏览器错误采集：在一切分包加载之前安装监听——chunk 加载失败本身就是重点采集对象。
const cachedReleaseSha = import.meta.env.SCK_RELEASE_SHA || undefined;
let activeRumTemplate = webRumRouteTemplate(window.location.pathname);
rememberEntry(activeRumTemplate);
document.documentElement.dataset.buildSha = cachedReleaseSha ?? "";
if (runtime) void import("./lib/deferred-startup").then(({ initRumError, installUpdateNotice }) => {
  // The claims portal owns its inline, draft-aware release notice. Keep
  // ordinary chunk-error listening even on its full-entry fallback.
  const segments = window.location.pathname.split("/").filter(Boolean);
  const claims = segments.length === 3 && segments[0] === "claims";
  installUpdateNotice(claims ? undefined : cachedReleaseSha);
  initRumError({
    endpoint: `${window.location.origin}${RUM_ERROR_PATH}`,
    get pathTemplate() { return activeRumTemplate; },
    lang: document.documentElement.lang?.startsWith("zh") ? "zh" : "en",
    releaseSha: () => cachedReleaseSha,
  });
}).catch(() => undefined);

const target = document.getElementById("app");
if (!target) throw new Error("#app not found");
const root = target;
let activeView: ReturnType<typeof mount> | undefined;
let sessionRetired = false;

/** Hide and unmount the entire old view before displaying the local notice.
 * Do not navigate the retiring business document: a beforeunload confirmation
 * must never leave its content or connection usable. */
function showOtherTabSignOut(): void {
  if (sessionRetired) return;
  sessionRetired = true;
  const dirty = Boolean(document.querySelector('[data-unsaved="true"], [data-refresh-busy="true"]'))
    || new URLSearchParams(window.location.search).get("unsaved") === "1";
  root.inert = true;
  root.style.display = "none";
  const previous = activeView;
  activeView = undefined;
  const language = previous ? currentLocale.current : resolvePublicLocale(window.location.search, navigator.languages, document.cookie);
  document.title = browserSessionCopy[language].otherTabSignedOut;
  // The same synchronous retirement signal lets auth flush existing local
  // draft hooks and retire the connection before we change the route/unmount.
  void Promise.resolve().then(async () => {
    window.history.replaceState(null, "", "/auth/login?otherTab=1" + (dirty ? "&unsaved=1" : ""));
    setPageLocale(language);
    activeRumTemplate = "/auth/login";
    if (previous) await unmount(previous).catch(() => {});
    renderRetiredFallback(dirty);
    mountLogin(undefined, true);
  });
}

/** This minimal notice requires no further network load. The ordinary login
 * view replaces it when available; its explicit action uses the same login. */
function renderRetiredFallback(dirty: boolean): void {
  const copy = browserSessionCopy[currentLocale.current];
  const panel = document.createElement("main");
  panel.lang = currentLocale.current;
  panel.style.cssText = "max-width:28rem;margin:20vh auto;padding:1.5rem;text-align:center";
  const title = document.createElement("h1");
  title.textContent = copy.otherTabSignedOut;
  panel.append(title);
  if (dirty) {
    const warning = document.createElement("p");
    warning.textContent = copy.otherTabUnsaved;
    warning.setAttribute("role", "status");
    panel.append(warning);
  }
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = copy.signInAgain;
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  button.onclick = () => {
    if (button.disabled) return;
    button.disabled = true;
    void import("./lib/auth").then(({ login }) => login("/", { force: true, explicitAfterRemoteEnd: true })).catch(() => {
      feedback.textContent = copy.retryLogin;
      button.disabled = false;
    });
  };
  panel.append(button, feedback);
  root.replaceChildren(panel);
  root.inert = false;
  root.style.display = "";
}

/** 入口分包加载失败时先自愈坏缓存并重载；仍失败则给出可操作的提示，而不是白屏。 */
function mounted() {
  window.dispatchEvent(new Event("ck:mounted"));
}

function chunkFailed(error: unknown) {
  if (sessionRetired) return;
  // 首屏由 HTML 守护统一处理，避免 link 错误与 import 拒绝各触发一次恢复。
  const detail = error instanceof Error ? error.message.match(/https?:\/\/\S+?\.(?:js|css)\b/u)?.[0] : undefined;
  if (!window.dispatchEvent(new CustomEvent("ck:chunk-failed", { cancelable: true, detail }))) return;
  void recoverFromStaleChunks(error, browserChunkRecoveryEnv()).then((reloading) => {
    if (reloading || sessionRetired) return;
    const box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText = "max-width:28rem;margin:20vh auto;padding:1.5rem;font:14px/1.6 system-ui,sans-serif;text-align:center";
    const text = document.createElement("p");
    const copy = currentLocale.current === "en" ? loadFailureEn : loadFailureZh;
    text.textContent = copy.message;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = copy.reload;
    // 已挂载时走更新提示栏的刷新确认（忙碌时等待、未保存内容先提醒），不直接重载。
    button.onclick = () => document.getElementById("boot")
      ? window.location.reload()
      : document.querySelector<HTMLButtonElement>(".runtime-update button")?.click();
    box.append(text, button);
    root.replaceChildren(box);
  });
}

function mountLogin(attempt?: Promise<boolean>, notice = false) {
  if (sessionRetired && !notice) return;
  // RUM：登录前首屏性能采集（隐私约束与采样见 shared/rum-client；后续可扩到登录后）。
  void import("@surreal-ck/shared/rum-client").then(({ initRum }) => {
    initRum({
      endpoint: `${window.location.origin}${RUM_PATH}`,
      pathTemplate: "/auth/login",
      lang: document.documentElement.lang?.startsWith("zh") ? "zh" : "en",
    });
  }).catch(() => undefined);
  void import("./routes/auth/login.svelte").then(({ default: LoginRoute }) => {
    if (sessionRetired && !notice) return;
    if (notice && root.querySelector("button:disabled")) return;
    if (notice) root.replaceChildren();
    activeView = mount(LoginRoute, { target: root, props: { attempt } });
    if (notice) { root.inert = false; root.style.display = ""; }
    mounted();
  }).catch(error => {
    if (!notice) chunkFailed(error);
    else if (!root.querySelector("h1")) renderRetiredFallback(new URLSearchParams(window.location.search).get("unsaved") === "1");
  });
}

function mountCallback() {
  if (sessionRetired) return;
  // 顶层回调不等待选择器的脚本和样式。嵌入页仍在挂载后判断是否由父页换票。
  const href = window.location.href;
  const exchange = window.self === window.top
    ? import("./lib/auth").then(({ handleCallback }) => handleCallback(href))
    : undefined;
  // 界面分包可能更晚才就绪。保留原 Promise 的失败结果交给组件处理。
  void exchange?.catch(() => {});
  void import("./routes/auth/callback.svelte").then(({ default: CallbackRoute }) => {
    if (sessionRetired) return;
    // 先发换票并取齐选择器，剩余带宽预载首页读取模块，不运行模块或连接数据库。
    if (exchange) {
      const files = document.querySelector<HTMLMetaElement>('meta[name="workbook-list-preload"]')?.content;
      for (const file of files?.split(" ") ?? []) {
        if (!/^assets\/workbook-list-[\w-]+\.js$/.test(file)) continue;
        const link = document.createElement("link");
        link.rel = "modulepreload";
        link.crossOrigin = "";
        link.fetchPriority = "low";
        link.href = "/" + file;
        document.head.append(link);
      }
    }
    let application: ReturnType<typeof load> | undefined;
    function load() { return import("./App.svelte"); }
    function preload() {
      if (!application) {
        application = load();
        void application.catch(() => {});
      }
      return application;
    }
    const callback = activeView = mount(CallbackRoute, {
      target: root,
      props: {
        exchange,
        onprepare(path: string) {
          activeRumTemplate = webRumRouteTemplate(new URL(path, window.location.origin).pathname);
          // 根路径可能只展示选择器，等用户选库再与选库请求并行加载 App。
          if (path !== "/") void preload();
        },
        onselect() { void preload(); },
        onready(initialStartup: InitialStartup, current: () => boolean, stale: () => void, empty: boolean) {
          if (sessionRetired) return;
          if (!current()) { stale(); return; }
          const route = parseRoute(window.location.pathname);
          // 选库通过后即可加载首页静态代码。连接、业务读取仍由 App 消费本次交接后启动。
          if (empty) void import("./screens/NoWorkspaceScreen.svelte").catch(() => {});
          const workspaceScreen = !empty && (route.kind === "home" || route.kind === "workspace")
            ? import("./screens/WorkspaceScreen.svelte") : undefined;
          void workspaceScreen?.catch(() => {});
          void preload().then(async ({ default: App }) => {
            if (sessionRetired) return;
            if (!current()) { stale(); return; }
            activeRumTemplate = webRumRouteTemplate(window.location.pathname);
            activeView = undefined;
            await unmount(callback);
            if (sessionRetired) return;
            activeView = mount(App, { target: root, props: { initialStartup, workspaceScreen } });
            mounted();
          }, (reason: unknown) => { chunkFailed(reason); }).catch(chunkFailed);
        },
      },
    });
    mounted();
  }).catch(chunkFailed);
}

function mountApp(initialWorkspaces?: InitialWorkspaces) {
  if (sessionRetired) return;
  void import("./App.svelte").then(({ default: App }) => {
    if (sessionRetired) return;
    activeView = mount(App, { target: root, props: { initialWorkspaces } });
    mounted();
  }).catch(chunkFailed);
}

async function mountDefaultRoute() {
  const pathname = window.location.pathname;
  if (pathname === "/auth/login" || pathname === "/auth/callback") {
    // 登录前界面按浏览器语言/显式 lang 参数解析（此前只有会议公开路径解析，
    // 英文浏览器首访会被带进中文 IdP 登录页）。登录后的语言偏好逻辑不受影响。
    if (pathname === "/auth/login") rememberLoginLocale(window.location.search, navigator.languages, document.cookie);
    else setPageLocale(resolvePublicLocale(window.location.search, navigator.languages, document.cookie));
  }
  if (pathname === "/auth/login") {
    mountLogin();
    return;
  }
  if (pathname === "/auth/callback") {
    mountCallback();
    return;
  }

  const route = parseRoute(pathname);
  // 专属链接无需启动工作区。避免先下载编辑器、工作区状态和数据库客户端再加载申报表。
  if (route.kind === "claims-portal") {
    const { default: ClaimsPortalEntry } = await import("./screens/ClaimsPortalEntry.svelte");
    if (sessionRetired) return;
    activeView = mount(ClaimsPortalEntry, { target: root, props: { slug: route.slug, token: route.token } });
    mounted();
    return;
  }
  const { isAuthenticated, freshSessionToken, hasBooks, beginHomeLogin } = await import("./lib/auth");
  if (sessionRetired || browserTabSession?.check()) return;
  if (!isPublicRoute(route) && !isAuthenticated()) {
    if (sessionRetired) return;
    rememberLoginLocale(window.location.search, navigator.languages, document.cookie);
    const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.replaceState(null, "", `/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    const attempt = returnTo === "/" && window.self === window.top && !browserTabSession?.requiresExplicitLogin()
      ? beginHomeLogin()
      : undefined;
    // 登录界面加载前也可能失败，原 Promise 交由界面展示错误。
    void attempt?.catch(() => {});
    mountLogin(attempt);
    return;
  }
  // API 已在 HTML 中预载。先发起列表读取，再把 UI 分包排入同源连接池。
  // 不等待 HTTP 响应；API 模块失败仍交给入口守护。
  if (route.kind === "home" || route.kind === "workspace" || route.kind === "editor") {
    if ((route.kind === "home" || (route.kind === "workspace" && route.page === "home")) && hasBooks()) return mountApp();
    const { readWorkspaceList } = await import("./lib/api");
    if (sessionRetired) return;
    mountApp(readInitialWorkspaces(freshSessionToken, () => readWorkspaceList("high")));
    return;
  }
  mountApp();
}

if (runtime) {
  browserTabSession?.subscribe(showOtherTabSignOut);
  // A bfcache-restored document stays covered until its durable revision is
  // checked, without restarting a valid session.
  window.addEventListener("pagehide", event => {
    if (event.persisted) root.style.visibility = "hidden";
  });
  const revealIfCurrent = () => {
    browserTabSession?.check();
    root.style.visibility = "";
  };
  window.addEventListener("pageshow", event => {
    // Back from an interrupted account change can restore a suspended
    // document. Never reveal a retired initiating view from the page cache.
    if (event.persisted && browserTabSession?.locallyEnded() && !isPublicRoute(parseRoute(window.location.pathname))) {
      root.style.visibility = "hidden";
      window.location.replace("/auth/login?signedOut=1");
      return;
    }
    revealIfCurrent();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (browserTabSession?.hasSession()) root.style.visibility = "hidden";
    } else revealIfCurrent();
  });
  browserTabSession?.check();
}

const { pathname, search } = window.location;
if (pathname === "/meeting/roster" || pathname === "/meeting/guest") {
  setPageLocale(resolvePublicLocale(search, navigator.languages, document.cookie));
}

if (!runtime) {
  showWebConfigurationError(root);
} else if (sessionRetired) {
  // The same-document signed-out notice owns the root.
} else if (pathname === "/meeting/roster") {
  const invitation = parseRosterInvitation(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  // 在同一标签页重新打开邀请只会改变片段，需要重新读取新凭证。
  window.addEventListener("hashchange", () => {
    if (window.location.hash) window.location.reload();
  });
  void import("./features/meeting/RosterMeetingScreen.svelte").then(({ default: RosterMeetingScreen }) => {
    if (sessionRetired) return;
    activeView = mount(RosterMeetingScreen, { target, props: invitation }); mounted();
  }).catch(chunkFailed);
} else if (pathname === "/meeting/guest") {
  const token = window.location.hash.slice(1);
  window.history.replaceState(null, "", pathname + search);
  void import("./features/meeting/GuestMeetingScreen.svelte").then(({ default: GuestMeetingScreen }) => {
    if (sessionRetired) return;
    activeView = mount(GuestMeetingScreen, { target, props: { token } }); mounted();
  }).catch(chunkFailed);
} else {
  void mountDefaultRoute().catch(chunkFailed);
}
