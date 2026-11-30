import "./app.css";
import { mount } from "svelte";
import { parseRosterInvitation } from "./lib/meeting/roster";

const target = document.getElementById("app");
if (!target) throw new Error("#app not found");

if (window.location.pathname === "/meeting/roster") {
  const invitation = parseRosterInvitation(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  // 在同一标签页重新打开邀请只会改变片段，需要重新读取新凭证。
  window.addEventListener("hashchange", () => {
    if (window.location.hash) window.location.reload();
  });
  void import("./features/meeting/RosterMeetingScreen.svelte").then(({ default: RosterMeetingScreen }) =>
    mount(RosterMeetingScreen, { target, props: invitation }));
} else if (window.location.pathname === "/meeting/guest") {
  const token = window.location.hash.slice(1);
  window.history.replaceState(null, "", "/meeting/guest");
  void import("./features/meeting/GuestMeetingScreen.svelte").then(({ default: GuestMeetingScreen }) =>
    mount(GuestMeetingScreen, { target, props: { token } }));
} else {
  void import("./App.svelte").then(({ default: App }) => mount(App, { target }));
}
