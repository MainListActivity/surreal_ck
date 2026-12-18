// 本地双地点人工复测。只投影固定阶段字段；不启用 HAR、trace、调试日志或 storageState。
import { pathToFileURL } from "node:url";
const SITE = "https://l.maplayer.top";
const ROUTES = new Map([
  ["GET /api/session/workspaces", "list"],
  ["POST /api/session/switch-workspace", "switch"],
  ["POST /api/session/startup-workspace", "startup"],
]);
const ms = n => Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : null;
const delta = (a, b) => Number.isFinite(a) && a >= 0 && Number.isFinite(b) && b >= a ? ms(b - a) : null;
const seconds = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? ms((b - a) * 1000) : null;

export function watchHops(cdp, write) {
  const pending = new Map();
  let completed = 0;
  cdp.on("Network.requestWillBeSent", e => {
    const u = new URL(e.request.url);
    const route = u.origin === SITE && !u.search && ROUTES.get(e.request.method + " " + u.pathname);
    if (!route || pending.size >= 12 || completed >= 12) return;
    pending.set(e.requestId, {
      r: { route, utc: new Date(e.wallTime * 1000).toISOString(), status: null, edgeColo: null, browserToHeadersMs: null,
        sendToFirstByteMs: null, dnsMs: null, connectIncludingTlsMs: null, tlsMs: null,
        edgeUpstreamHeadersMs: null, originHandlerMs: null },
      t: e.timestamp,
    });
  });
  cdp.on("Network.responseReceived", e => {
    const row = pending.get(e.requestId);
    if (!row) return;
    const r = row.r, timing = e.response.timing ?? {};
    r.status = Number.isInteger(e.response.status) ? e.response.status : null;
    r.browserToHeadersMs = seconds(row.t, e.timestamp);
    r.sendToFirstByteMs = delta(timing.sendEnd, timing.receiveHeadersStart);
    r.dnsMs = delta(timing.dnsStart, timing.dnsEnd);
    r.connectIncludingTlsMs = delta(timing.connectStart, timing.connectEnd);
    r.tlsMs = delta(timing.sslStart, timing.sslEnd);
    for (const [key, val] of Object.entries(e.response.headers ?? {})) {
      if (typeof val !== "string") continue;
      if (key.toLowerCase() === "cf-ray") r.edgeColo = /-([A-Z]{3})$/u.exec(val)?.[1] ?? null;
      if (key.toLowerCase() !== "server-timing") continue;
      for (const part of val.split(",")) {
        const m = /^\s*(origin|edge_upstream);\s*dur=(\d+(?:\.\d+)?)\s*$/u.exec(part);
        if (m) r[m[1] === "origin" ? "originHandlerMs" : "edgeUpstreamHeadersMs"] = ms(Number(m[2]));
      }
    }
  });
  function finish(e, observation) {
    const row = pending.get(e.requestId);
    if (!row) return;
    pending.delete(e.requestId); completed++;
    write({ ...row.r, observation, elapsedMs: seconds(row.t, e.timestamp) });
  }
  cdp.on("Network.loadingFailed", e => finish(e, e.canceled ? "browser_cancelled" : "transport_unknown"));
  cdp.on("Network.loadingFinished", e => finish(e, "response_finished"));
  return { pending: () => pending.size, completed: () => completed };
}

// 同源 PerformanceResourceTiming。未完成/已跨页/被遮蔽时没有可用条目；连接零时长不能当作证明复用。
export async function browserResourceHops(page, row) {
  const paths = { list:"/api/session/workspaces", switch:"/api/session/switch-workspace", startup:"/api/session/startup-workspace" };
  const missing = { resourceMatch: "missing", resourceConnectMs: null, requestStartAfterResourceMs: null, connectionEvidence: "unknown" };
  if (!Object.hasOwn(paths, row.route)) return missing;
  return page.evaluate(({ site, path, utc }) => {
    const no = { resourceMatch:"missing", resourceConnectMs:null, requestStartAfterResourceMs:null, connectionEvidence:"unknown" };
    if (location.origin !== site || !Number.isFinite(performance.timeOrigin)) return no;
    const es = performance.getEntriesByName(site + path, "resource").filter(e => e.initiatorType === "fetch" && Math.abs(performance.timeOrigin + e.startTime - Date.parse(utc)) <= 50);
    if (es.length !== 1) return { ...no, resourceMatch: es.length ? "ambiguous" : "missing" };
    const e = es[0], delta = (a,b) => a > 0 && b > 0 && b >= a ? Math.round((b-a)*10)/10 : null;
    const cn = delta(e.connectStart, e.connectEnd), rs = delta(e.startTime, e.requestStart);
    return { resourceMatch:"single", resourceConnectMs:cn, requestStartAfterResourceMs:rs, connectionEvidence:cn===null?"hidden_or_unavailable":cn===0?"zero_or_reused":"positive_interval" };
  }, { site:SITE, path:paths[row.route], utc:row.utc }).catch(() => missing);
}

async function main() {
  const mode = process.argv[2];
  if (!["--public", "--guided-test-kit"].includes(mode) || process.argv.length !== 3
    || ["DEBUG", "PWDEBUG", "NODE_DEBUG", "NODE_DEBUG_NATIVE"].some(k => process.env[k])
    || (mode !== "--public" && process.env.CI)) throw new Error();
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: mode === "--public" });
  try {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const page = await context.newPage(), cdp = await context.newCDPSession(page);
    const rows = []; const tracker = watchHops(cdp, r => rows.push(r));
    await cdp.send("Network.enable", { maxPostDataSize: 0 });
    if (mode === "--public") {
      // 同源静态文档，不触发登录；401 只是链路对照，不是已认证选库验收。
      await page.goto(SITE + "/runtime-version.json", { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.evaluate(async () => {
        const r = await fetch("/api/session/workspaces", { credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
        if (r.status !== 401) throw new Error();
        await r.arrayBuffer(); // browser finishes the small 401 response; never exported
      });
    } else {
      console.error("请只用本次 test-kit 身份在新浏览器中正常登录、选库一次。不要在终端输入凭据；无自动重试。");
      await page.goto(SITE, { waitUntil: "commit", timeout: 30_000 });
      const limit = Date.now() + 180_000;
      while ((!tracker.completed() || tracker.pending()) && Date.now() < limit) await new Promise(done => setTimeout(done, 250));
    }
    // CDP 事件和 Resource Timing 的发布可能稍晚于正文完成；这是采样收尾，不延长应用请求。
    await new Promise(done => setTimeout(done, 120));
    for (const r of rows) console.log(JSON.stringify({ mode: mode === "--public" ? "anonymous-control" : "synthetic-ui", ...r, ...await browserResourceHops(page, r) }));
    if (tracker.pending() || !tracker.completed()) { console.log('{"observation":"harness_ended_without_complete_sample"}'); process.exitCode = 1; }
    await cdp.detach(); // 关闭仪表本身产生的取消绝不计入用户样本。
  } finally { await browser.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(() => {
  console.log('{"observation":"probe_incomplete"}'); process.exitCode = 1;
});
