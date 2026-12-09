import {
  EDGE_IP_HEADER, MEETING_GUEST_MAX_BYTES, ROSTER_VERIFY_DENIED, ROSTER_VERIFY_MAX_BYTES,
  ROSTER_VERIFY_PATH, publicEntry, publicRateLimited,
} from "@surreal-ck/shared/public-entry";
import { applySecurityHeaders } from "@surreal-ck/shared/security-headers";
import { expandBeacon, RUM_PATH, rumBeaconSchema } from "@surreal-ck/shared/rum";
import { RUM_ERROR_PATH, rumErrorBeaconSchema } from "@surreal-ck/shared/rum-error";

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };
// 结构化最小类型：避免为单个绑定引入 @cloudflare/workers-types 依赖。
type D1PreparedStatement = {
  bind(...values: unknown[]): D1PreparedStatement;
  run(): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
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
  const result = rumBeaconSchema.safeParse(parsed);
  if (!result.success) {
    return new Response(null, { status: 422, headers });
  }
  const cf = (request as unknown as { cf?: { country?: string } }).cf;
  const country = typeof cf?.country === "string" ? cf.country.slice(0, 2) : "ZZ";
  const ts = Date.now();
  const rows = expandBeacon(result.data, country);
  try {
    const stmt = env.RUM_D1.prepare(
      "INSERT INTO rum_vital (ts, metric, value, path, lang, device, network, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    await env.RUM_D1.batch(
      rows.map((point) => stmt.bind(ts, point.metric, point.value, point.path, point.lang, point.device, point.network, point.country)),
    );
  } catch {
    // 存储失败不影响上报方——采集永远不得反噬页面
  }
  return new Response(null, { status: 204, headers });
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
      "INSERT INTO rum_error (ts, fp, kind, msg, frame, path, lang, release, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(Date.now(), fp, b.k, b.msg, b.fr ?? null, b.p, b.l, b.r ?? null, country).run();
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
      return;
    }
    try {
      const cutoff = Date.now() - RUM_RETENTION_MS;
      await env.RUM_D1.prepare("DELETE FROM rum_vital WHERE ts < ?").bind(cutoff).run();
      await env.RUM_D1.prepare("DELETE FROM rum_error WHERE ts < ?").bind(cutoff).run();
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

  async fetch(request: Request, env: Env): Promise<Response> {
    const reportEndpoint = cspReportEndpoint(request);
    if (!env.ORIGIN_BASE_URL || !env.EDGE_PROXY_SECRET) {
      return jsonError(500, "edge-proxy-not-configured", undefined, reportEndpoint);
    }

    const incoming = new URL(request.url);
    if (incoming.pathname.startsWith("/api/meeting/sfu/signal/")) {
      return jsonError(404, "meeting-signal-private-ingress", undefined, reportEndpoint);
    }

    // RUM 性能采集上报：第一方端点，隐私硬约束见 shared/src/rum.ts。
    // 校验 strict schema（多余字段即拒）；DNT/GPC 服务端二次检查；
    // 国家码仅取自 cf 对象（不落 IP/UA）；写入 Analytics Engine 后即弃请求体。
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

    try {
      // Keep Upgrade intact: Cloudflare Workers can pass the WebSocket handshake
      // through to the Bun/Hono origin using the ordinary fetch API.
      return await fetch(
        new Request(origin, {
          method: request.method,
          headers,
          body,
          redirect: "manual",
        }),
      );
    } catch {
      return rateResponse(jsonError(502, "hono-origin-unreachable", undefined, reportEndpoint));
    }
  },
};
