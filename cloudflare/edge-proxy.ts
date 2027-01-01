import { workspaceRoute, WORKSPACE_END_PATH } from "@surreal-ck/shared/workspace-request-observation";
import { sampleWorkspaceForward } from "./workspace-forward-stages";
import { handleWorkspaceEnd } from "./workspace-request-observation";
import {
  EDGE_IP_HEADER, MEETING_GUEST_MAX_BYTES, ROSTER_VERIFY_DENIED, ROSTER_VERIFY_MAX_BYTES,
  ROSTER_VERIFY_PATH, publicEntry, publicRateLimited,
} from "@surreal-ck/shared/public-entry";
import { applySecurityHeaders } from "@surreal-ck/shared/security-headers";
import { expandBeacon, RUM_PATH, rumBeaconSchema, startupBeaconSchema } from "@surreal-ck/shared/rum";
import { RUM_ERROR_PATH, rumErrorBeaconSchema } from "@surreal-ck/shared/rum-error";

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };
// 结构化最小类型：避免为单个绑定引入 @cloudflare/workers-types 依赖。
type D1PreparedStatement = {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
  first(): Promise<Record<string, unknown> | null>;
};
type D1Database = {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
};

export interface Env {
  ORIGIN_BASE_URL: string;
  EDGE_PROXY_SECRET: string;
  TRIAL_REQUEST_ORIGIN?: string;
  PUBLIC_ENTRY_LIMIT: RateLimit;
  PUBLIC_MEETING_LIMIT: RateLimit;
  RUM_D1?: D1Database;
  OPS_ALERT_COMPANY_URL?: string;
  OPS_ALERT_COMPANY_KEY?: string;
  OPS_ALERT_COMPANY_NS?: string;
  OPS_ALERT_COMPANY_DB?: string;
  OPS_ALERT_COMPANY_ACCESS?: string;
}

const UPSTREAM_RETRY_DELAY_MS = 250;
const UPSTREAM_UNAVAILABLE_CODE = "hono-origin-unreachable";
const UPSTREAM_RETRY_AFTER_SECONDS = "1";

export function canRetryUpstreamFailure(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (request.headers.get("upgrade") !== null) return false;
  if (request.body !== null) return false;
  if (request.headers.has("transfer-encoding")) return false;
  const contentLength = request.headers.get("content-length")?.trim();
  if (contentLength && contentLength !== "0") return false;
  if (request.signal?.aborted) return false;
  return true;
}

function waitBeforeRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function cspReportEndpoint(request: Request): string {
  const incoming = new URL(request.url);
  return `${incoming.origin}/api/public/csp-report`;
}

function jsonError(status: number, code: string, message?: string, reportEndpoint?: string): Response {
  const response = Response.json(
    { error: { code, message } },
    {
      status,
      headers: { "cache-control": "no-store" },
    },
  );
  applySecurityHeaders(response.headers, { reportEndpoint });
  return response;
}

async function readMeetingBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new Error("Meeting body too large");
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Meeting body too large");
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

// Only the closing intent is detached. The database still checks the participant,
// current seat, page generation and cancellation. Never forward caller-supplied SQL.
async function closeMeetingPage(request: Request, env: Env): Promise<number> {
  const authorization = request.headers.get("authorization");
  if (request.method !== "POST" || request.headers.get("origin") !== new URL(request.url).origin ||
      request.headers.get("content-type") !== "application/json" ||
      !authorization || !/^Bearer [A-Za-z0-9._-]{1,8192}$/.test(authorization)) return 400;
  const bytes = await readMeetingBody(request, 512).catch(() => null);
  if (!bytes) return 400;
  let data: unknown;
  try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { return 400; }
  if (!data || typeof data !== "object" || Object.keys(data).length !== 4) return 400;
  const { db, room, join, page } = data as Record<string, unknown>;
  const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  if (typeof db !== "string" || !/^ws_[a-z0-9_]{1,128}$/.test(db) ||
      !hex(room) || !hex(join) || !hex(page)) return 400;
  const key = "meeting-close:" + (request.headers.get("cf-connecting-ip") ?? "unknown");
  if (!(await env.PUBLIC_MEETING_LIMIT.limit({ key })).success) return 429;
  const input = { room, join_id: join, page, action: "close", previous: "" };
  const result = await fetch(new URL("/rpc", env.ORIGIN_BASE_URL), {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
    headers: { Authorization: authorization, "surreal-ns": "main", "surreal-db": db,
      "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ id: 1, method: "query", params: ["RETURN fn::meeting_call('page', $input)", { input }] }),
  });
  if (!result.ok) return 502;
  const reply: { result?: { status?: string; result?: unknown }[] } = await result.json();
  const row = reply.result?.[0];
  return row?.status === "OK" && row.result === true ? 204 : 409;
}

function meetingTarget(body: Uint8Array | null, rosterVerify: boolean, fallback: string): string {
  if (!body || body.byteLength > ROSTER_VERIFY_MAX_BYTES) return fallback;
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(body));
    if (!data || typeof data !== "object") return fallback;
    if (rosterVerify && "pass" in data && typeof data.pass === "string") return data.pass.slice(0, 160);
    if (!rosterVerify && "op" in data && data.op === "open" && "token" in data && typeof data.token === "string") return data.token.slice(0, 256);
    return fallback;
  } catch {
    return fallback;
  }
}


const RUM_ALLOWED_ORIGINS = new Set(["https://www.maplayer.top", "https://l.maplayer.top"]);

function rumCors(request: Request, headers: Headers): void {
  const origin = request.headers.get("origin");
  if (origin && RUM_ALLOWED_ORIGINS.has(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
}

async function handleRumBeacon(request: Request, env: Env, reportEndpoint: string): Promise<Response> {
  const headers = new Headers({ "cache-control": "no-store" });
  applySecurityHeaders(headers, { reportEndpoint });
  rumCors(request, headers);
  if (request.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "POST, OPTIONS");
    headers.set("access-control-allow-headers", "content-type");
    headers.set("access-control-max-age", "86400");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers });
  }
  // DNT/GPC 服务端二次检查（客户端已检查，此处纵深防御）
  if (request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1") {
    return new Response(null, { status: 204, headers });
  }
  if (!env.RUM_D1) {
    return new Response(null, { status: 204, headers });
  }
  let parsed: unknown;
  try {
    const text = await request.text();
    if (text.length > 2048) return new Response(null, { status: 413, headers });
    parsed = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400, headers });
  }
  if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "metric")) {
    const validated = startupBeaconSchema.safeParse(parsed);
    if (!validated.success) return new Response(null, { status: 422, headers });
    const { metric, value, path, release } = validated.data;
    try {
      await env.RUM_D1.prepare(
        "INSERT INTO rum_vital (ts, metric, value, path, release, syn, lang, device, network, country) VALUES (?, ?, ?, ?, ?, ?, '', '', '', '')",
      ).bind(Date.now(), metric, value, path, release, isSyntheticTraffic(request) ? 1 : 0).run();
    } catch { /* best effort, never retry an observation */ }
    return new Response(null, { status: 204, headers });
  }
  const result = rumBeaconSchema.safeParse(parsed);
  if (!result.success) {
    return new Response(null, { status: 422, headers });
  }
  const cf = (request as unknown as { cf?: { country?: string } }).cf;
  const country = typeof cf?.country === "string" ? cf.country.slice(0, 2) : "ZZ";
  const ts = Date.now();
  const rows = expandBeacon(result.data, country);
  try {
    const syn = isSyntheticTraffic(request) ? 1 : 0;
    const stmt = env.RUM_D1.prepare(
      "INSERT INTO rum_vital (ts, metric, value, path, lang, device, network, country, syn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    await env.RUM_D1.batch(
      rows.map((point) => stmt.bind(ts, point.metric, point.value, point.path, point.lang, point.device, point.network, point.country, syn)),
    );
  } catch {
    // 存储失败不影响上报方——采集永远不得反噬页面
  }
  return new Response(null, { status: 204, headers });
}

// 合成监控流量识别：Playwright 合成拨测用固定 UA 标记（SckSynth/<n>）。
// rum_vital / rum_error 行带 syn=1，读出默认排除；API 分钟聚合直接不收录
//（合成流量不应进入延迟/错误率 SLO 信号）。
const SYNTH_UA_PATTERN = /SckSynth\/\d/;
function isSyntheticTraffic(request: Request): boolean {
  return SYNTH_UA_PATTERN.test(request.headers.get("user-agent") ?? "");
}

// ---- 浏览器错误上报：端点 + 指纹聚合 + 突增告警 ----
// 隐私硬约束见 shared/src/rum-error.ts：消息/帧已在客户端脱敏，服务端 strict 校验，
// 指纹 fp = sha256(kind|msg|frame) 截断——聚合键，不含任何可还原信息。

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleRumError(request: Request, env: Env, reportEndpoint: string): Promise<Response> {
  const headers = new Headers({ "cache-control": "no-store" });
  applySecurityHeaders(headers, { reportEndpoint });
  rumCors(request, headers);
  if (request.method === "OPTIONS") {
    headers.set("access-control-allow-methods", "POST, OPTIONS");
    headers.set("access-control-allow-headers", "content-type");
    headers.set("access-control-max-age", "86400");
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers });
  }
  if (request.headers.get("dnt") === "1" || request.headers.get("sec-gpc") === "1") {
    return new Response(null, { status: 204, headers });
  }
  if (!env.RUM_D1) {
    return new Response(null, { status: 204, headers });
  }
  let parsed: unknown;
  try {
    const text = await request.text();
    if (text.length > 2048) return new Response(null, { status: 413, headers });
    parsed = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400, headers });
  }
  const result = rumErrorBeaconSchema.safeParse(parsed);
  if (!result.success) {
    return new Response(null, { status: 422, headers });
  }
  const cf = (request as unknown as { cf?: { country?: string } }).cf;
  const country = typeof cf?.country === "string" ? cf.country.slice(0, 2) : "ZZ";
  const b = result.data;
  try {
    const fp = (await sha256Hex(`${b.k}|${b.msg}|${b.fr ?? ""}`)).slice(0, 24);
    await env.RUM_D1.prepare(
      "INSERT INTO rum_error (ts, fp, kind, msg, frame, path, lang, release, country, syn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(Date.now(), fp, b.k, b.msg, b.fr ?? null, b.p, b.l, b.r ?? null, country, isSyntheticTraffic(request) ? 1 : 0).run();
  } catch {
    // 存储失败不影响上报方
  }
  return new Response(null, { status: 204, headers });
}

const REPORT_QUERY = "fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)";

async function opsRpc(endpoint: string, headers: Record<string, string>, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify({ id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
  const payload = await response.json() as { error?: unknown; result?: unknown };
  if (payload.error) throw new Error(`${method} 被拒绝`);
  return payload.result;
}

/** 公司 ops_alert 直发：与 sck-production-probe 同一模式（凭证 wrangler secret 配置，不进仓库）。 */
async function sendOpsAlert(env: Env, alert: { key: string; severity: string; title: string; detail: Record<string, unknown>; occurred_at?: string }): Promise<void> {
  const url = (env.OPS_ALERT_COMPANY_URL ?? "").trim();
  const key = (env.OPS_ALERT_COMPANY_KEY ?? "").trim();
  if (!url || !key) throw new Error("missing-company-config");
  const ns = (env.OPS_ALERT_COMPANY_NS ?? "").trim() || "company";
  const db = (env.OPS_ALERT_COMPANY_DB ?? "").trim() || "main";
  const access = (env.OPS_ALERT_COMPANY_ACCESS ?? "").trim() || "ops_alert_writer";
  const endpoint = `${url.replace(/\/+$/, "")}/rpc`;
  const signinResult = await opsRpc(endpoint, {}, "signin", [{ NS: ns, DB: db, AC: access, key }]) as
    string | { access?: string; token?: string };
  let token: string | undefined;
  if (typeof signinResult === "string") token = signinResult;
  else if (signinResult && typeof signinResult === "object") token = signinResult.access ?? signinResult.token;
  if (!token) throw new Error("signin 未返回令牌");
  const variables = {
    source: "surreal-ck-host", key: alert.key, severity: alert.severity,
    title: alert.title, detail: alert.detail,
    occurred_at: alert.occurred_at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  const results = await opsRpc(endpoint, {
    Authorization: `Bearer ${token}`, "surreal-ns": ns, "surreal-db": db,
  }, "query", [REPORT_QUERY, variables]) as Array<{ status?: string }>;
  if (!Array.isArray(results) || results.length !== 1 || results[0]?.status !== "OK") {
    throw new Error("ops_alert 写入失败");
  }
}

/** 错误突增告警：30 分钟窗口内指纹聚合计数超阈值（总量 ≥10 或 chunkload ≥3），
 * 每指纹只告警一次（rum_error_alerted 去重，不重复建 incident）。 */
const SPIKE_WINDOW_MS = 30 * 60 * 1000;
const SPIKE_TOTAL_THRESHOLD = 10;
const SPIKE_CHUNKLOAD_THRESHOLD = 3;


// ---- 按路由 API 延迟/错误率采集（发布回归监控）----
// 隐私与成本约束：只记路由模板（hono 注册模式，非具体 URL）、方法、状态码、TTFB 延迟、release sha；
// 不记 query/body/用户/工作区标识/IP。当前写分钟直方图，旧逐请求表只作历史对照。
const API_METRICS_RETENTION_MS = 7 * 24 * 3600 * 1000;
const API_PERF_REGRESSION_RATIO = 2;
const API_PERF_REGRESSION_FLOOR_MS = 500;
const API_PERF_5XX_RATE_THRESHOLD = 0.05;
const API_PERF_MIN_SAMPLES = 5;
const API_PERF_5XX_MIN_SAMPLES = 10;
// 回归判定用非重叠短窗 + 连续两轮确认：12 分钟窗小于 15 分钟 cron 间隔，
// 相邻两次评估的数据严格不重叠——分钟级的维护毛刺（TiKV 重启、切换抖动）
// 最多污染一轮即被滤掉，真回归持续存在必然两轮都中。
// 代价：真回归告警延迟升到 ~30-45 分钟；评估窗口相应从 30 延到 45 分钟，
// 保证发布后第三轮 cron 仍能完成确认。
const API_PERF_CURRENT_WINDOW_MS = 12 * 60 * 1000;
const API_PERF_EVAL_WINDOW_MS = 45 * 60 * 1000;

interface ApiMetricSample {
  route: string;
  method: string;
  status: number;
  latencyMs: number;
  release: string;
}

function stripObservabilityHeaders(response: Response, forcePrivate = false, upstreamMs?: number): { route: string | null; release: string | null; clean: Response } {
  const route = response.headers.get("x-sck-route-template");
  const release = response.headers.get("x-sck-release");
  if (!route && !release && !forcePrivate && upstreamMs === undefined) return { route: null, release: null, clean: response };
  const headers = new Headers(response.headers);
  headers.delete("x-sck-route-template");
  headers.delete("x-sck-release");
  if (upstreamMs !== undefined) headers.append("Server-Timing", `edge_upstream;dur=${upstreamMs}`);
  if (forcePrivate) headers.set("Cache-Control", "private, no-store");
  return {
    route,
    release,
    clean: new Response(response.body, { status: response.status, statusText: response.statusText, headers }),
  };
}

// ---- isolate 内存分钟聚合（D58 少写改造）----
// 写入与流量解耦：每 isolate 每分钟×路由×release 至多一行 upsert；
// 上限 ≈ 活跃路由数 × 1440 行/天（与请求量无关）。尾部分钟在下一次请求或
// buffer 超阈时 flush；isolate 被逐出时未 flush 的尾分钟丢失——指标非账单，可接受，
// 丢失只让计数偏低、不会让延迟分布失真（分桶比例仍代表已观测流量）。
const LATENCY_BOUNDS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const METRIC_BUFFER_FLUSH_KEYS = 40;

interface MinuteAgg {
  minuteTs: number;
  route: string;
  release: string;
  count: number;
  err4xx: number;
  err5xx: number;
  buckets: number[];
}

// module 级：同一 isolate 内跨请求存活。
const metricBuffer = new Map<string, MinuteAgg>();

function bucketIndex(latencyMs: number): number {
  for (let i = 0; i < LATENCY_BOUNDS_MS.length; i++) {
    if (latencyMs <= (LATENCY_BOUNDS_MS[i] as number)) return i;
  }
  return LATENCY_BOUNDS_MS.length;
}

function flushUpsertStatements(env: Env, rows: MinuteAgg[]) {
  return rows.map((row) => {
    const vals: unknown[] = [row.minuteTs, row.route, row.release, row.count, row.err4xx, row.err5xx, ...row.buckets];
    return env.RUM_D1!.prepare(
      `INSERT INTO api_metrics_minute (minute_ts, route, release, count, err4xx, err5xx, b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (minute_ts, route, release) DO UPDATE SET
         count = count + excluded.count, err4xx = err4xx + excluded.err4xx, err5xx = err5xx + excluded.err5xx,
         b0 = b0 + excluded.b0, b1 = b1 + excluded.b1, b2 = b2 + excluded.b2, b3 = b3 + excluded.b3,
         b4 = b4 + excluded.b4, b5 = b5 + excluded.b5, b6 = b6 + excluded.b6, b7 = b7 + excluded.b7,
         b8 = b8 + excluded.b8, b9 = b9 + excluded.b9, b10 = b10 + excluded.b10`,
    ).bind(...vals);
  });
}

const SPARSE_PROBE_ROUTES = new Set([
  "/health",
  "/api/health",
  "/api/ops/mcp",
  "/api/ops/.well-known/oauth-protected-resource",
  "/api/ops/runtime-version",
  "/api/content/contract",
  "/api/claims-portal/:slug/:token/status",
  "/api/meeting/roster/session",
]);

export function shouldFlushApiMetricImmediately(route: string): boolean {
  return SPARSE_PROBE_ROUTES.has(route) || route.startsWith("/internal/delivery/");
}

export function recordApiMetric(env: Env, ctx: { waitUntil(promise: Promise<unknown>): void } | undefined, sample: ApiMetricSample): void {
  if (!env.RUM_D1 || !ctx) return;
  const nowMinute = Math.floor(Date.now() / 60000) * 60000;
  const key = `${nowMinute}|${sample.route}|${sample.release}`;
  let agg = metricBuffer.get(key);
  if (!agg) {
    agg = {
      minuteTs: nowMinute, route: sample.route, release: sample.release,
      count: 0, err4xx: 0, err5xx: 0, buckets: Array.from({ length: LATENCY_BOUNDS_MS.length + 1 }, () => 0),
    };
    metricBuffer.set(key, agg);
  }
  agg.count += 1;
  if (sample.status >= 400 && sample.status < 500) agg.err4xx += 1;
  if (sample.status >= 500 && sample.status < 600) agg.err5xx += 1;
  agg.buckets[bucketIndex(sample.latencyMs)] = (agg.buckets[bucketIndex(sample.latencyMs)] ?? 0) + 1;

  // flush：已结束的分钟 + buffer 压力阈值；拨测类稀疏路由立即 flush。
  // 稀疏请求常落在冷 isolate，若等下一分钟才 flush，下一次请求往往在另一个 isolate，
  // 尾分钟会被逐出丢失，导致空闲归因恰好漏掉最主要的低频拨测流量。此类路由量小，
  // 逐次 upsert 的 D1 写成本远低于错误归因的代价；高频路由仍按分钟聚合。
  const completed = [...metricBuffer.entries()].filter(([, row]) => row.minuteTs < nowMinute);
  const overPressure = metricBuffer.size > METRIC_BUFFER_FLUSH_KEYS ? [...metricBuffer.entries()] : [];
  const immediate = shouldFlushApiMetricImmediately(sample.route) ? [[key, agg] as const] : [];
  const toFlush = new Map<string, MinuteAgg>([...completed, ...overPressure, ...immediate]);
  if (!toFlush.size) return;
  const rows = [...toFlush.values()];
  for (const [k] of toFlush) metricBuffer.delete(k);
  ctx.waitUntil(
    env.RUM_D1.batch(flushUpsertStatements(env, rows)).catch(() => {
      // flush 失败：行已出 buffer，丢失可接受（计数偏低的既有取舍，与逐出一致）。
    }),
  );
}

interface AggRow {
  route: string;
  release: string;
  count: number;
  err4xx: number;
  err5xx: number;
  buckets: number[];
}

interface RouteStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  rate5xx: number;
}

// 直方图分位估计：累计计数首个达到 p% 的桶，取桶上界（保守高估，误差不超过桶宽）。
export function histogramPercentile(buckets: number[], total: number, p: number): number {
  if (!total) return 0;
  const target = Math.ceil((p / 100) * total);
  let cum = 0;
  for (let i = 0; i < buckets.length; i++) {
    cum += buckets[i] ?? 0;
    if (cum >= target) {
      return i < LATENCY_BOUNDS_MS.length ? (LATENCY_BOUNDS_MS[i] as number) : (LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1] as number) * 2;
    }
  }
  return (LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1] as number) * 2;
}

function summarizeAggRows(rows: AggRow[]): RouteStats {
  const total = rows.reduce((n, r) => n + r.count, 0);
  const fives = rows.reduce((n, r) => n + r.err5xx, 0);
  const merged = Array.from({ length: LATENCY_BOUNDS_MS.length + 1 }, () => 0);
  for (const r of rows) r.buckets.forEach((n, i) => { merged[i] = (merged[i] ?? 0) + n; });
  return {
    count: total,
    p50: histogramPercentile(merged, total, 50),
    p95: histogramPercentile(merged, total, 95),
    p99: histogramPercentile(merged, total, 99),
    rate5xx: total ? fives / total : 0,
  };
}

interface PerfRegression {
  route: string;
  kind: "p95" | "5xx";
  release: string;
  baseline: RouteStats;
  current: RouteStats;
}

// 纯函数便于单测：newest release 的近窗口聚合行 vs 同路由基线聚合行，判定 p95/5xx 回归。
/** 长请求路由判定（MCP 工具调用/流式）：p95 回归豁免、5xx 回归保留。 */
export function longRequestRoute(route: string): boolean {
  return route === "/api/ops/mcp" || route.startsWith("/api/ops/mcp/");
}

export function detectApiPerfRegression(
  rows: AggRow[],
  baselineRows: AggRow[],
  newestRelease: string,
): PerfRegression[] {
  const out: PerfRegression[] = [];
  const byRoute = new Map<string, AggRow[]>();
  for (const r of rows) {
    if (r.release !== newestRelease) continue;
    const list = byRoute.get(r.route) ?? [];
    list.push(r);
    byRoute.set(r.route, list);
  }
  const baseByRoute = new Map<string, AggRow[]>();
  for (const r of baselineRows) {
    if (r.release === newestRelease) continue;
    const list = baseByRoute.get(r.route) ?? [];
    list.push(r);
    baseByRoute.set(r.route, list);
  }
  for (const [route, cur] of byRoute) {
    const current = summarizeAggRows(cur);
    const base = summarizeAggRows(baseByRoute.get(route) ?? []);
    if (current.count >= API_PERF_MIN_SAMPLES && base.count >= API_PERF_MIN_SAMPLES
      && current.p95 > API_PERF_REGRESSION_FLOOR_MS && current.p95 > API_PERF_REGRESSION_RATIO * Math.max(1, base.p95)) {
      out.push({ route, kind: "p95", release: newestRelease, baseline: base, current });
    }
    if (current.count >= API_PERF_5XX_MIN_SAMPLES && current.rate5xx > API_PERF_5XX_RATE_THRESHOLD
      && current.rate5xx > Math.max(base.rate5xx * 2, 0.02)) {
      out.push({ route, kind: "5xx", release: newestRelease, baseline: base, current });
    }
  }
  return out;
}

export interface PerfAlertDecision {
  fire: string[];
  upsert: Array<{ fp: string; windowEnd: number }>;
  reset: string[];
}

/** 纯函数便于单测：本轮命中指纹 × 待确认状态 → 发哪些/登记哪些/清除哪些。
 * windowStart 是本轮评估窗口起点；pending.window_end <= windowStart 即两轮数据严格不重叠，
 * 连续命中才进 fire。本轮未命中的 pending 一律 reset——回归消失即重新计轮。 */
export function decidePerfAlertActions(
  hits: string[],
  pendings: Map<string, number>,
  windowStart: number,
  now: number,
): PerfAlertDecision {
  const fire: string[] = [];
  const upsert: Array<{ fp: string; windowEnd: number }> = [];
  const hitSet = new Set(hits);
  for (const fp of hits) {
    const pendingEnd = pendings.get(fp);
    if (pendingEnd !== undefined && pendingEnd <= windowStart) {
      fire.push(fp);
    } else {
      upsert.push({ fp, windowEnd: now });
    }
  }
  const reset = [...pendings.keys()].filter((fp) => !hitSet.has(fp) || fire.includes(fp));
  return { fire, upsert, reset };
}

function decodeAggRows(results: Array<Record<string, unknown>>): AggRow[] {
  return results.map((r) => ({
    route: String(r.route),
    release: String(r.release),
    count: Number(r.count ?? 0),
    err4xx: Number(r.err4xx ?? 0),
    err5xx: Number(r.err5xx ?? 0),
    buckets: Array.from({ length: 11 }, (_, i) => Number(r[`b${i}`] ?? 0)),
  }));
}

async function checkApiPerfRegression(env: Env): Promise<void> {
  if (!env.RUM_D1) return;
  if (!(env.OPS_ALERT_COMPANY_URL ?? "").trim() || !(env.OPS_ALERT_COMPANY_KEY ?? "").trim()) return;
  const now = Date.now();
  // 最新 release 的首次出现必须落在评估窗口内——否则本次 cron 不评估
  // （发布已超过窗口期，回归监控让位于 spike 告警）。
  const relRows = await env.RUM_D1.prepare(
    "SELECT release, MIN(minute_ts) AS first_ts FROM api_metrics_minute GROUP BY release ORDER BY first_ts DESC LIMIT 1",
  ).all() as { results: Array<{ release: string; first_ts: number }> };
  const newest = relRows.results[0];
  if (!newest || Number(newest.first_ts) < now - API_PERF_EVAL_WINDOW_MS) return;
  const cols = "route, release, count, err4xx, err5xx, b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10";
  const windowStart = now - API_PERF_CURRENT_WINDOW_MS;
  const recent = await env.RUM_D1.prepare(
    `SELECT ${cols} FROM api_metrics_minute WHERE minute_ts > ?`,
  ).bind(windowStart).all() as { results: Array<Record<string, unknown>> };
  const baseline = await env.RUM_D1.prepare(
    `SELECT ${cols} FROM api_metrics_minute WHERE minute_ts > ? AND minute_ts < ?`,
  ).bind(Number(newest.first_ts) - 7 * 24 * 3600 * 1000, Number(newest.first_ts)).all() as { results: Array<Record<string, unknown>> };
  // 探活/轮询路由（c5a6 访问日志抑制的同一集合）不纳入回归监控——流量以拨测为主，
  // 既不是真实用户负载也会让告警噪声化；采集行保留供读出。
  const probeRoute = (r: string) => r === "/health" || r === "/api/health" || r === "/api/ops/runtime-version" || r.startsWith("/internal/delivery/");
  // 长请求路由（工具调用/流式）：延迟尾部天然双峰——中位数 100-250ms 但每分钟
  // 都有笔数超 2.5s 的慢调用（生产 7 天实测），p95 落点随负载混合波动，
  // 稀疏基线下 2× 比较没有统计意义，每次发布必误报。p95 回归豁免，5xx 保留——
  // 流式断裂/错误率抬升仍是该路由最该知道的回归。
  const regressions = detectApiPerfRegression(
    decodeAggRows(recent.results).filter(r => !probeRoute(r.route)),
    decodeAggRows(baseline.results).filter(r => !probeRoute(r.route)),
    newest.release,
  ).filter((reg) => !(reg.kind === "p95" && longRequestRoute(reg.route)));

  // 二次确认：首轮命中只登记 api_perf_alert_pending，次轮（窗口与首轮严格不重叠）
  // 再命中才发送。分钟级维护毛刺（TiKV 重启、蓝绿切换抖动）最多污染一轮即被滤掉。
  const byFp = new Map(regressions.map((reg) => [`api-perf:${reg.kind}:${reg.route}:${reg.release}`, reg]));
  const pendingRows = await env.RUM_D1.prepare(
    "SELECT fp, window_end FROM api_perf_alert_pending WHERE release = ?",
  ).bind(newest.release).all() as { results: Array<{ fp: string; window_end: number }> };
  const pendings = new Map(pendingRows.results.map((r) => [String(r.fp), Number(r.window_end)]));
  const decision = decidePerfAlertActions([...byFp.keys()], pendings, windowStart, now);
  for (const fp of decision.reset) {
    await env.RUM_D1.prepare("DELETE FROM api_perf_alert_pending WHERE fp = ?").bind(fp).run();
  }
  for (const u of decision.upsert) {
    await env.RUM_D1.prepare(
      "INSERT INTO api_perf_alert_pending (fp, release, first_seen_at, window_end) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(fp) DO UPDATE SET window_end = excluded.window_end",
    ).bind(u.fp, newest.release, now, u.windowEnd).run();
  }
  // 评估窗口过后遗留的 pending（回归只出现一轮便消失/发布老去）无意义，顺手清扫。
  await env.RUM_D1.prepare(
    "DELETE FROM api_perf_alert_pending WHERE first_seen_at < ?",
  ).bind(now - 2 * 3600 * 1000).run();

  for (const fp of decision.fire) {
    const reg = byFp.get(fp);
    if (!reg) continue;
    // 重发语义与 spike 告警一致：first_attempt 登记后 delivered_at 为 NULL 即每轮原样重发，key 稳定幂等。
    try {
      await env.RUM_D1.prepare(
        "INSERT OR IGNORE INTO api_perf_alert_delivery (fp, first_attempt_at) VALUES (?, ?)",
      ).bind(fp, Date.now()).run();
      const state = await env.RUM_D1.prepare(
        "SELECT first_attempt_at, delivered_at FROM api_perf_alert_delivery WHERE fp = ?",
      ).bind(fp).first();
      if (state?.delivered_at != null) continue;
      // 演练标题约定（与 spike/拨测一致）：release 含 drill/演练 标记时以 [演练] 开头，
      // 避免公司侧建出形似真事故的 P0 任务。
      const drill = /演练|drill/i.test(reg.release);
      await sendOpsAlert(env, {
        key: `api-perf-regression:${reg.kind}:${reg.route}`,
        severity: "critical",
        title: `${drill ? "[演练] " : ""}API 发布后回归（${reg.kind === "p95" ? "p95 延迟" : "5xx 率"}）：${reg.route} release ${reg.release.slice(0, 8)}`,
        occurred_at: new Date(Number(state?.first_attempt_at ?? Date.now())).toISOString().replace(/\.\d{3}Z$/, "Z"),
        detail: {
          environment: "production",
          release: reg.release,
          route: reg.route,
          kind: reg.kind,
          baseline: reg.baseline,
          current: reg.current,
          thresholds: { ratio: API_PERF_REGRESSION_RATIO, floorMs: API_PERF_REGRESSION_FLOOR_MS, rate5xx: API_PERF_5XX_RATE_THRESHOLD },
        },
      });
      await env.RUM_D1.prepare(
        "UPDATE api_perf_alert_delivery SET delivered_at = ? WHERE fp = ?",
      ).bind(Date.now(), fp).run();
    } catch {
      // 单路由失败不影响其余；delivered_at 未落则下轮重发
    }
  }
}

async function checkErrorSpikes(env: Env): Promise<void> {
  if (!env.RUM_D1) return;
  if (!(env.OPS_ALERT_COMPANY_URL ?? "").trim() || !(env.OPS_ALERT_COMPANY_KEY ?? "").trim()) return;
  const since = Date.now() - SPIKE_WINDOW_MS;
  const rows = await env.RUM_D1.prepare(
    `SELECT fp, kind, msg, COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts,
            GROUP_CONCAT(DISTINCT release) AS releases, GROUP_CONCAT(DISTINCT path) AS paths
     FROM rum_error WHERE ts > ? GROUP BY fp
     HAVING n >= ? OR (kind = 'chunkload' AND n >= ?)`,
  ).bind(since, SPIKE_TOTAL_THRESHOLD, SPIKE_CHUNKLOAD_THRESHOLD).all();
  for (const row of rows.results as Array<Record<string, unknown>>) {
    try {
      const fp = String(row.fp);
      // 未送达重发语义（与拨测 worker 一致）：先登记首试，delivered_at 为 NULL 即每轮原样重发，
      // key 稳定、公司 ops_alert 按 key 去重——spike 最容易在发布事故时触发，彼时出口也可能不可用。
      await env.RUM_D1.prepare(
        "INSERT OR IGNORE INTO rum_error_alert_delivery (fp, first_attempt_at) VALUES (?, ?)",
      ).bind(fp, Date.now()).run();
      const state = await env.RUM_D1.prepare(
        "SELECT first_attempt_at, delivered_at FROM rum_error_alert_delivery WHERE fp = ?",
      ).bind(fp).first();
      if (state?.delivered_at != null) continue;
      const rawMsg = String(row.msg);
      // 演练标题约定（与拨测 worker 一致）：含演练/DRILL 标记的指纹以 [演练] 开头，
      // 避免公司侧建出形似真事故的 P0 任务。
      const drill = /演练|DRILL/i.test(rawMsg);
      await sendOpsAlert(env, {
        key: `rum-error-spike:${fp}`,
        severity: "critical",
        title: `${drill ? "[演练] " : ""}浏览器错误突增（${String(row.kind)}）：${rawMsg.slice(0, 120)}`,
        occurred_at: new Date(Number(state?.first_attempt_at ?? Date.now())).toISOString().replace(/\.\d{3}Z$/, "Z"),
        detail: {
          environment: "production",
          fingerprint: fp,
          kind: row.kind,
          count30min: row.n,
          firstSeenAt: new Date(Number(row.first_ts)).toISOString(),
          lastSeenAt: new Date(Number(row.last_ts)).toISOString(),
          releases: row.releases,
          pageTemplates: row.paths,
          thresholds: { total: SPIKE_TOTAL_THRESHOLD, chunkload: SPIKE_CHUNKLOAD_THRESHOLD },
        },
      });
      await env.RUM_D1.prepare(
        "UPDATE rum_error_alert_delivery SET delivered_at = ? WHERE fp = ?",
      ).bind(Date.now(), fp).run();
    } catch {
      // 单指纹失败不影响其余；delivered_at 未落则下轮 cron 原样重发
    }
  }
}

/** 90 天保留 + 行数上限（超出上限按最旧先删）。每日 cron 触发。 */
const RUM_RETENTION_MS = 90 * 24 * 3600 * 1000;
const RUM_MAX_ROWS = 2_000_000;

export default {
  async scheduled(event: unknown, env: Env): Promise<void> {
    if (!env.RUM_D1) return;
    const cron = (event as { cron?: string })?.cron ?? "";
    if (cron.startsWith("*/15")) {
      try {
        await checkErrorSpikes(env);
      } catch {
        // 告警失败留待下轮——不得影响线上代理
      }
      try {
        await checkApiPerfRegression(env);
      } catch {
        // 同上：回归检测失败下轮重试
      }
      return;
    }
    try {
      const cutoff = Date.now() - RUM_RETENTION_MS;
      await env.RUM_D1.prepare("DELETE FROM rum_vital WHERE ts < ?").bind(cutoff).run();
      await env.RUM_D1.prepare("DELETE FROM rum_error WHERE ts < ?").bind(cutoff).run();
      await env.RUM_D1.prepare("DELETE FROM api_metrics WHERE ts < ?").bind(Date.now() - API_METRICS_RETENTION_MS).run();
      await env.RUM_D1.prepare("DELETE FROM api_metrics_minute WHERE minute_ts < ?").bind(Date.now() - API_METRICS_RETENTION_MS).run();
      await env.RUM_D1.prepare("DELETE FROM workspace_request_ends WHERE day < ?").bind(Math.floor(Date.now() / 86400000) - 6).run();
      await env.RUM_D1.prepare("DELETE FROM workspace_forward_stages WHERE minute_ts < ?").bind((Math.floor(Date.now() / 86400000) - 6) * 86400000).run();
      const countRows = await env.RUM_D1.prepare("SELECT COUNT(*) AS n FROM rum_vital").all();
      const n = Number((countRows.results[0] as { n?: number } | undefined)?.n ?? 0);
      if (n > RUM_MAX_ROWS) {
        await env.RUM_D1.prepare(
          "DELETE FROM rum_vital WHERE id IN (SELECT id FROM rum_vital ORDER BY ts ASC LIMIT ?)",
        ).bind(n - RUM_MAX_ROWS).run();
      }
      const errRows = await env.RUM_D1.prepare("SELECT COUNT(*) AS n FROM rum_error").all();
      const en = Number((errRows.results[0] as { n?: number } | undefined)?.n ?? 0);
      if (en > RUM_MAX_ROWS) {
        await env.RUM_D1.prepare(
          "DELETE FROM rum_error WHERE id IN (SELECT id FROM rum_error ORDER BY ts ASC LIMIT ?)",
        ).bind(en - RUM_MAX_ROWS).run();
      }
    } catch {
      // 清理失败留待下次 cron——不得影响线上代理
    }
  },

  async fetch(request: Request, env: Env, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    const incoming = new URL(request.url);
    const timingRoute = workspaceRoute(incoming.pathname, request.method);
    const entered = timingRoute ? Date.now() : 0;
    const sample = timingRoute && incoming.origin === "https://l.maplayer.top" && !incoming.search
      && request.headers.get("dnt") !== "1" && request.headers.get("sec-gpc") !== "1" && !isSyntheticTraffic(request)
      ? sampleWorkspaceForward(timingRoute, env, ctx, entered) : undefined;
    const reportEndpoint = cspReportEndpoint(request);
    if (!env.ORIGIN_BASE_URL || !env.EDGE_PROXY_SECRET) {
      return jsonError(500, "edge-proxy-not-configured", undefined, reportEndpoint);
    }

    if (incoming.pathname === "/api/meeting/page-close") {
      if (!ctx) return new Response(null, { status: 503 });
      // Register before the first await. Neither the subrequest nor its timeout
      // inherits the closing browser's cancellation signal.
      const completion = closeMeetingPage(request, env).catch(() => 502);
      ctx.waitUntil(completion);
      return new Response(null, { status: await completion });
    }

    const privateStartup = incoming.pathname === "/api/session/startup-workspace";
    if (incoming.pathname.startsWith("/api/meeting/sfu/signal/")) {
      return jsonError(404, "meeting-signal-private-ingress", undefined, reportEndpoint);
    }

    // RUM 性能采集上报：第一方端点，隐私硬约束见 shared/src/rum.ts。
    // 校验 strict schema（多余字段即拒）；DNT/GPC 服务端二次检查；
    // 国家码仅取自 cf 对象（不落 IP/UA）；写入 Analytics Engine 后即弃请求体。
    if (incoming.pathname === WORKSPACE_END_PATH) return handleWorkspaceEnd(request, env);
    if (incoming.pathname === RUM_PATH) {
      return handleRumBeacon(request, env, reportEndpoint);
    }
    if (incoming.pathname === RUM_ERROR_PATH) {
      return handleRumError(request, env, reportEndpoint);
    }
    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    const entry = publicEntry(incoming.pathname);
    const rosterVerify = incoming.pathname === ROSTER_VERIFY_PATH;
    const readBody = request.method === "POST" && (rosterVerify || incoming.pathname === "/api/meeting/v2/guest");
    let meetingBody: Uint8Array<ArrayBuffer> | null = null;
    const rateResponse = (response: Response) => {
      applySecurityHeaders(response.headers, { reportEndpoint });
      if (privateStartup) response.headers.set("Cache-Control", "private, no-store");
      const origin = request.headers.get("origin");
      if (entry?.area === "trial" && origin && origin === env.TRIAL_REQUEST_ORIGIN) {
        response.headers.set("access-control-allow-origin", origin);
        response.headers.set("access-control-expose-headers", "Retry-After");
        response.headers.set("vary", "Origin");
      }
      return response;
    };
    if (entry && request.method !== "OPTIONS") {
      try {
        const source = `${entry.area}:${clientIp}`;
        const limiter = entry.area === "guest" || entry.area === "roster" ? env.PUBLIC_MEETING_LIMIT : env.PUBLIC_ENTRY_LIMIT;
        if (!(await limiter.limit({ key: source })).success) return rateResponse(publicRateLimited());
        if (readBody) {
          try {
            // 用同一份有上限的原始字节解析目标并转发，避免复制或重写请求流。
            meetingBody = await readMeetingBody(request, rosterVerify ? ROSTER_VERIFY_MAX_BYTES : MEETING_GUEST_MAX_BYTES);
          } catch {
            return rosterVerify
              ? jsonError(401, ROSTER_VERIFY_DENIED.code, ROSTER_VERIFY_DENIED.message, reportEndpoint)
              : jsonError(403, "meeting-denied", "会议请求被拒绝", reportEndpoint);
          }
        }
        const key = readBody ? meetingTarget(meetingBody, rosterVerify, entry.target) : entry.target;
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
        const target = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
        if (!(await limiter.limit({ key: `${source}:${target}` })).success) return rateResponse(publicRateLimited());
      } catch {
        return rateResponse(jsonError(503, "public-rate-limit-unavailable", undefined, reportEndpoint));
      }
    }
    const origin = new URL(env.ORIGIN_BASE_URL);
    origin.pathname = `/__surreal_ck_hono${incoming.pathname}`;
    origin.search = incoming.search;

    const headers = new Headers(request.headers);
    headers.set("x-edge-proxy-secret", env.EDGE_PROXY_SECRET);
    headers.set(EDGE_IP_HEADER, clientIp);
    headers.set("x-forwarded-host", incoming.host);
    headers.set("x-forwarded-proto", incoming.protocol.slice(0, -1));
    // Caddy may overwrite the standard forwarded headers while proxying to
    // Bun. Keep a dedicated public-origin pair for OAuth discovery URLs.
    headers.set("x-surreal-ck-public-host", incoming.host);
    headers.set("x-surreal-ck-public-proto", incoming.protocol.slice(0, -1));
    headers.delete("host");

    if (readBody) {
      headers.delete("content-length");
      headers.delete("transfer-encoding");
    }
    const body = readBody ? meetingBody : request.method === "GET" || request.method === "HEAD" ? undefined : request.body;

    const startedAt = Date.now();
    // Keep Upgrade intact: Cloudflare Workers can pass the WebSocket handshake
    // through to the Bun/Hono origin using the ordinary fetch API.
    const buildUpstreamRequest = () => new Request(origin, {
      method: request.method,
      headers: new Headers(headers),
      body,
      redirect: "manual",
      // This POST never comes from an edge cache or enters one.
      ...(privateStartup && { cache: "no-store" as const }),
    });
    const maxAttempts = canRetryUpstreamFailure(request) ? 2 : 1;
    let attempts = 0;
    let lastError: unknown;
    let proxied: Response | undefined;
    sample?.forward(Date.now()); // 紧邻首次 fetch；流式体在调用后仍可在上传中
    for (attempts = 1; attempts <= maxAttempts; attempts++) {
      try {
        proxied = await fetch(buildUpstreamRequest());
        break;
      } catch (error) {
        lastError = error;
        if (attempts < maxAttempts && canRetryUpstreamFailure(request)) {
          const shouldRetry = await waitBeforeRetry(UPSTREAM_RETRY_DELAY_MS, request.signal);
          if (shouldRetry) continue;
        }
        break;
      }
    }
    if (!proxied) {
      const elapsed = Math.max(0, Date.now() - startedAt);
      sample?.finish("upstream_failed", Date.now());
      // origin 连接级失败（拒绝/重置/超时）：无响应头可用，路由模板拿不到归
      // /*unreachable——宕机时 5xx 率与延迟在回归监控中可见（否则发布把 origin
      // 打挂时监控恰好失明）。
      if (!isSyntheticTraffic(request)) recordApiMetric(env, ctx, {
        route: "/*unreachable",
        method: request.method,
        status: 503,
        latencyMs: elapsed,
        release: "unknown",
      });
      const incomingRequestId = request.headers.get("x-request-id")?.trim() || null;
      const traceId = incomingRequestId ?? request.headers.get("cf-ray")?.trim() ?? null;
      const safePath = incoming.pathname.replace(/^\/api\/claims-portal\/([^/]+)\/[^/]+/u, "/api/claims-portal/$1/[redacted]");
      console.warn("[edge-proxy] upstream_unreachable", JSON.stringify({
        method: request.method,
        path: safePath,
        status: 503,
        code: UPSTREAM_UNAVAILABLE_CODE,
        attempts,
        retried: attempts > 1,
        retryAfter: Number(UPSTREAM_RETRY_AFTER_SECONDS),
        elapsedMs: elapsed,
        ...(traceId ? { requestId: traceId } : {}),
        errorName: lastError instanceof Error ? lastError.name : typeof lastError,
      }));
      const response = rateResponse(jsonError(503, UPSTREAM_UNAVAILABLE_CODE, undefined, reportEndpoint));
      response.headers.set("Retry-After", UPSTREAM_RETRY_AFTER_SECONDS);
      if (incomingRequestId) response.headers.set("x-request-id", incomingRequestId);
      if (timingRoute) response.headers.append("Server-Timing", `edge_upstream_fail;dur=${elapsed}`);
      return response;
    }
    sample?.finish("upstream_headers", Date.now());
    // WebSocket 升级响应不属于 API 延迟语义，跳过采集也绝不重构其响应体。
    if (proxied.status !== 101) {
      const elapsed = Math.max(0, Date.now() - startedAt);
      const targeted = timingRoute !== undefined;
      const { route, release, clean } = stripObservabilityHeaders(proxied, privateStartup, targeted ? elapsed : undefined);
      if (!isSyntheticTraffic(request)) recordApiMetric(env, ctx, {
        route: route ?? "unknown",
        method: request.method,
        status: proxied.status,
        latencyMs: elapsed,
        release: release ?? "unknown",
      });
      return clean;
    }
    return proxied;
  },
};
