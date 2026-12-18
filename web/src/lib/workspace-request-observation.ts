import {
  waitBand, WORKSPACE_END_PATH, workspaceRoute, type EndPhase, type EndReason, type WorkspaceEnd, type WorkspaceRoute,
} from "@surreal-ck/shared/workspace-request-observation";

let sent = 0;
// 失败/页面离开时至多 4 次/文档。不传凭据、Referer 或 URL，不重发，不从服务器取响应正文。
function report(end: WorkspaceEnd) {
  try {
    if (typeof window === "undefined" || window.location.origin !== "https://l.maplayer.top" || sent >= 4 || navigator.doNotTrack === "1" || navigator.doNotTrack === "yes"
      || (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl) return;
    sent++;
    void globalThis.fetch(WORKSPACE_END_PATH, {
      method: "POST", mode: "same-origin", credentials: "omit", referrerPolicy: "no-referrer",
      redirect: "error", cache: "no-store", keepalive: true,
      headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify(end),
    }).catch(() => undefined);
  } catch { /* 遥测不得改变登录结果。 */ }
}

// 这里区分“页面离开时请求还在”和“已证实取消”：前者可能进入 bfcache，绝不直接计为 499。
export function observeWorkspaceRequest(route: WorkspaceRoute, emit: (end: WorkspaceEnd) => void = report,
  page: EventTarget | undefined = typeof window !== "undefined" ? window : undefined, now = () => performance.now()) {
  const started = now();
  let phase: EndPhase = "before_headers";
  let ended = false;
  const onHide = () => end("pagehide_pending");
  const finish = () => {
    ended = true;
    page?.removeEventListener?.("pagehide", onHide);
  };
  function end(reason: EndReason) {
    if (ended) return;
    finish();
    try { emit({ route, phase, reason, wait: waitBand(now() - started) }); } catch { /* 不改变请求。 */ }
  }
  page?.addEventListener?.("pagehide", onHide, { once: true });
  return { headers() { phase = "after_headers"; }, end, finish };
}

// Hono 客户端的列表 / 旧式切换：不新增截止、重试或中止。记录间隔只到响应头。
export function observeListOrSwitch(input: RequestInfo | URL, init: RequestInit) {
  if (typeof window === "undefined") return;
  const raw = input instanceof Request ? input.url : String(input);
  if (!raw.endsWith("/api/session/workspaces") && !raw.endsWith("/api/session/switch-workspace")) return;
  let url: URL;
  try { url = new URL(raw, window.location.origin); } catch { return; }
  if (url.origin !== window.location.origin) return;
  const route = workspaceRoute(url.pathname, (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase());
  return route && route !== "startup" ? observeWorkspaceRequest(route) : undefined;
}
