import "./zod-jitless";
import "./app.css";
import { mount } from "svelte";
import { browserChunkRecoveryEnv, recoverFromStaleChunks } from "./lib/chunk-recovery";
import { setPageLocale } from "./lib/i18n/locale";
import { resolvePublicLocale } from "./lib/i18n/public-locale";
import { parseRosterInvitation } from "./lib/meeting/roster";
import { RUM_PATH } from "@surreal-ck/shared/rum-constants";

const target = document.getElementById("app");
if (!target) throw new Error("#app not found");
const root = target;

/** 入口分包加载失败时先自愈坏缓存并重载；仍失败则给出可操作的提示，而不是白屏。 */
function chunkFailed(error: unknown) {
  void recoverFromStaleChunks(error, browserChunkRecoveryEnv()).then((reloading) => {
    if (reloading) return;
    const box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText = "max-width:28rem;margin:20vh auto;padding:1.5rem;font:14px/1.6 system-ui,sans-serif;text-align:center";
    const text = document.createElement("p");
    text.textContent = "页面资源加载失败，可能是网络不稳定或系统刚刚更新。";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "重新加载";
    button.onclick = () => window.location.reload();
    box.append(text, button);
    root.replaceChildren(box);
  });
}

function mountLogin() {
  // RUM：登录前首屏性能采集（隐私约束与采样见 shared/rum-client；后续可扩到登录后）。
  void import("@surreal-ck/shared/rum-client").then(({ initRum }) => {
    initRum({
      endpoint: `${window.location.origin}${RUM_PATH}`,
      pathTemplate: "/auth/login",
      lang: document.documentElement.lang?.startsWith("zh") ? "zh" : "en",
    });
  }).catch(() => undefined);
  void import("./routes/auth/login.svelte").then(({ default: LoginRoute }) => mount(LoginRoute, { target: root }), chunkFailed);
}

function mountCallback() {
  void import("./routes/auth/callback.svelte").then(({ default: CallbackRoute }) => mount(CallbackRoute, { target: root }), chunkFailed);
}

function mountApp() {
  void import("./App.svelte").then(({ default: App }) => mount(App, { target: root }), chunkFailed);
}

async function mountDefaultRoute() {
  const pathname = window.location.pathname;
  if (pathname === "/auth/login") {
    mountLogin();
    return;
  }
  if (pathname === "/auth/callback") {
    mountCallback();
    return;
  }

  const [{ isAuthenticated }, { isPublicRoute, parseRoute }] = await Promise.all([
    import("./lib/auth"),
    import("./lib/route"),
  ]);
  if (!isPublicRoute(parseRoute(pathname)) && !isAuthenticated()) {
    const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.replaceState(null, "", `/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
    mountLogin();
    return;
  }
  mountApp();
}

const { pathname, search } = window.location;
if (pathname === "/meeting/roster" || pathname === "/meeting/guest") {
  setPageLocale(resolvePublicLocale(search, navigator.languages, document.cookie));
}

if (pathname === "/meeting/roster") {
  const invitation = parseRosterInvitation(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  // 在同一标签页重新打开邀请只会改变片段，需要重新读取新凭证。
  window.addEventListener("hashchange", () => {
    if (window.location.hash) window.location.reload();
  });
  void import("./features/meeting/RosterMeetingScreen.svelte").then(({ default: RosterMeetingScreen }) =>
    mount(RosterMeetingScreen, { target, props: invitation }), chunkFailed);
} else if (pathname === "/meeting/guest") {
  const token = window.location.hash.slice(1);
  window.history.replaceState(null, "", pathname + search);
  void import("./features/meeting/GuestMeetingScreen.svelte").then(({ default: GuestMeetingScreen }) =>
    mount(GuestMeetingScreen, { target, props: { token } }), chunkFailed);
} else {
  void mountDefaultRoute().catch(chunkFailed);
}
