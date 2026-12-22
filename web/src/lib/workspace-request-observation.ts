import { getWebRuntimeConfig } from "../runtime-config";
import {
  waitBand, WORKSPACE_END_PATH, WORKSPACE_PATHS, type RtBand, workspaceRoute, type EndPhase, type EndReason, type WorkspaceEnd, type WorkspaceRoute,
} from "@surreal-ck/shared/workspace-request-observation";

type TimingEntry = Pick<PerformanceResourceTiming, "initiatorType" | "startTime" | "connectStart" | "connectEnd" | "requestStart">;
export function resourceBands(entries: TimingEntry[], started: number, ended: number, collision = false): { cn: RtBand; rs: RtBand } {
  // 发起时隙不确定、同一路径重叠或没有完成的条目时宁可记为未知，不借用上一轮数据。
  const hits = entries.filter(e => e.initiatorType === "fetch" && e.startTime >= started && e.startTime <= Math.min(ended, started + 50));
  if (collision || hits.length > 1) return { cn: "ambiguous", rs: "ambiguous" };
  if (!hits.length) return { cn: "missing", rs: "missing" };
  const e = hits[0]!;
  const band = (a: number, b: number): RtBand => !(a > 0 && b > 0 && b >= a) ? "hidden" : a === b ? "zero" : waitBand(b - a);
  return { cn: band(e.connectStart, e.connectEnd), rs: band(e.startTime, e.requestStart) };
}
let sent = 0;
const matching = new Map<WorkspaceRoute, Set<{ overlap: boolean }>>();
// 只在异常时最多等待一个 80ms 任务，让中止后的 ResourceTiming 有机会登记；页面离开时立即上报。没有则 missing。
function report(end: WorkspaceEnd, started = 0, ended = 0, overlap = false) {
  try {
    if (typeof window === "undefined" || window.location.origin !== getWebRuntimeConfig()?.hosted?.appOrigin || sent >= 4 || navigator.doNotTrack === "1" || navigator.doNotTrack === "yes"
      || (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl) return;
    sent++;
    let done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("pagehide", flush);
      let timing: { cn: RtBand; rs: RtBand } = { cn: "missing", rs: "missing" };
      try {
        const entries = performance.getEntriesByName(window.location.origin + WORKSPACE_PATHS[end.route], "resource") as PerformanceResourceTiming[];
        timing = resourceBands(entries, started, ended, overlap);
      } catch { /* 无 API / 跨文档信息缺失，不冒充零 */ }
      try {
        void globalThis.fetch(WORKSPACE_END_PATH, {
          method: "POST", mode: "same-origin", credentials: "omit", referrerPolicy: "no-referrer",
          redirect: "error", cache: "no-store", keepalive: true,
          headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ ...end, ...timing }),
        }).catch(() => undefined);
      } catch { /* 不反噬业务 */ }
    };
    if (end.reason === "pagehide_pending") flush();
    else { window.addEventListener("pagehide", flush, { once: true }); timer = setTimeout(flush, 80); }
  } catch { /* 遥测不得改变登录结果。 */ }
}

// 这里区分“页面离开时请求还在”和“已证实取消”：前者可能进入 bfcache，绝不直接计为 499。
export function observeWorkspaceRequest(route: WorkspaceRoute, emit: (end: WorkspaceEnd) => void = report,
  page: EventTarget | undefined = typeof window !== "undefined" ? window : undefined, now = () => performance.now()) {
  const started = now();
  let phase: EndPhase = "before_headers";
  let ended = false;
  const cell = { overlap: false };
  let active: Set<typeof cell> | undefined;
  if (emit === report && typeof window !== "undefined") {
    active = matching.get(route) ?? new Set();
    if (active.size) { cell.overlap = true; for (const other of active) other.overlap = true; }
    active.add(cell); matching.set(route, active);
  }
  const onHide = () => end("pagehide_pending");
  const finish = () => {
    ended = true;
    active?.delete(cell);
    if (active && !active.size && matching.get(route) === active) matching.delete(route);
    page?.removeEventListener?.("pagehide", onHide);
  };
  function end(reason: EndReason) {
    if (ended) return;
    finish();
    const stopped = now();
    const event = { route, phase, reason, wait: waitBand(stopped - started) };
    try { if (emit === report) report(event, started, stopped, cell.overlap); else emit(event); } catch { /* 不改变请求。 */ }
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
