import "./app.css";
import { mount } from "svelte";
import { browserChunkRecoveryEnv, recoverFromStaleChunks } from "./lib/chunk-recovery";
import { parseRosterInvitation } from "./lib/meeting/roster";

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

if (window.location.pathname === "/meeting/roster") {
  const invitation = parseRosterInvitation(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  // 在同一标签页重新打开邀请只会改变片段，需要重新读取新凭证。
  window.addEventListener("hashchange", () => {
    if (window.location.hash) window.location.reload();
  });
  void import("./features/meeting/RosterMeetingScreen.svelte").then(({ default: RosterMeetingScreen }) =>
    mount(RosterMeetingScreen, { target, props: invitation }), chunkFailed);
} else if (window.location.pathname === "/meeting/guest") {
  const token = window.location.hash.slice(1);
  window.history.replaceState(null, "", "/meeting/guest");
  void import("./features/meeting/GuestMeetingScreen.svelte").then(({ default: GuestMeetingScreen }) =>
    mount(GuestMeetingScreen, { target, props: { token } }), chunkFailed);
} else {
  void import("./App.svelte").then(({ default: App }) => mount(App, { target }), chunkFailed);
}
