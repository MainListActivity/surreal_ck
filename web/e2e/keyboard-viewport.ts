import { mount } from "svelte";
import "../src/app.css";

const surface = new URLSearchParams(location.search).get("surface");
const fetchLocal = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.origin === location.origin && url.pathname === "/api/meeting/roster/pass-status") {
    return Promise.resolve(Response.json({ status: "open", title: "本地测试会议" }));
  }
  if (url.origin !== location.origin || url.pathname.startsWith("/api/")) {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  return fetchLocal(input, init);
};
const { default: Harness } = await import("./keyboard-viewport.svelte");
mount(Harness, { target: document.getElementById("app")!, props: { surface } });
