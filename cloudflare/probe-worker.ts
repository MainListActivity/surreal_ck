/**
 * 生产外部拨测 worker：Cloudflare Cron Trigger 每分钟一轮，独立于 origin 主机与 GitHub 控制面。
 *
 * 移植自 scripts/production-probe.py：可用性检查（app-health / runtime-version / 营销 en+zh /
 * app-asset / SurrealDB WSS 握手 / IdP discovery）与公开契约检查（11 项，每 15 分钟一轮）。
 * 状态机语义与 python 版一致：连续两轮失败才告警、恢复发恢复通知、incident key 相同——
 * 公司 ops_alert 以 key 去重，本 worker 与 GitHub Actions 兜底拨测不会重复建 incident。
 *
 * 状态存 Workers KV（probe 环行缓冲另存一键，供 /probe-status 只读观测端点暴露调度证据）。
 */

// 结构化最小声明，避免引入 @cloudflare/workers-types 依赖；wrangler 部署不做类型检查。
interface KVNamespace {
  get(key: string, type?: "json"): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
}

export interface Env {
  PROBE_STATE: KVNamespace;
  OPS_ALERT_COMPANY_URL?: string;
  OPS_ALERT_COMPANY_KEY?: string;
  OPS_ALERT_COMPANY_NS?: string;
  OPS_ALERT_COMPANY_DB?: string;
  OPS_ALERT_COMPANY_ACCESS?: string;
  CLAIMS_TEMPLATE_SHA256_CREDITOR_ROSTER?: string;
  CLAIMS_TEMPLATE_SHA256_ENTERPRISE_LEDGER?: string;
}

const USER_AGENT = "sck-production-probe/2.0";
const APP_BASE = "https://l.maplayer.top";
const MARKETING_BASE = "https://www.maplayer.top";
const SURREAL_WS_URL = "wss://data.maplayer.top/rpc";
const IDP_BASE = "https://o.maplayer.top/t/ck";
const ALERT_SOURCE = "surreal-ck-host";
const INCIDENT_KEY = "production-external-probe:public-surface";
const CONTRACT_INCIDENT_KEY = "production-external-probe:public-contract";
const CONTRACT_INTERVAL_MS = 15 * 60 * 1000;
const STATE_KEY = "probe-state";
const RUNS_KEY = "probe-runs";
const RUN_BUFFER_SIZE = 400;
const MAX_BODY_BYTES = 512 * 1024;
const HTTP_TIMEOUT_MS = 8000;
const WSS_TIMEOUT_MS = 8000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const DEPLOYMENT_ID_PATTERN = /^[0-9]+-[0-9]+$/;
const ASSET_PATH_PATTERN = /["'](\/assets\/[^"'?#\s]+\.(?:js|css))["']/gi;

export interface CheckResult {
  name: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

interface AlertSection {
  consecutiveFailures: number;
  incidentOpen: boolean;
  incidentStartedAt: string | null;
  firstFailureAt: string | null;
  /** incident 告警对象与送达标记：未送达每轮重发（key 稳定，公司侧去重幂等）——
   * 正确性不依赖 KV 队列的读改写一致性，告警不会因边缘缓存竞态丢失。 */
  incidentAlert: AlertBody | null;
  incidentAlertDelivered: boolean;
  pendingRecoveryAlert: AlertBody | null;
}

interface ProbeState {
  version: number;
  consecutiveFailures: number;
  incidentOpen: boolean;
  incidentStartedAt: string | null;
  firstFailureAt: string | null;
  incidentAlert: AlertBody | null;
  incidentAlertDelivered: boolean;
  pendingRecoveryAlert: AlertBody | null;
  lastProbeAt: string | null;
  deliveries: DeliveryRecord[];
  contract: {
    consecutiveFailures: number;
    incidentOpen: boolean;
    incidentStartedAt: string | null;
    firstFailureAt: string | null;
    lastRunAt: string | null;
    incidentAlert: AlertBody | null;
    incidentAlertDelivered: boolean;
    pendingRecoveryAlert: AlertBody | null;
  };
}

interface RunRecord {
  at: string;
  availabilityOk: boolean;
  failures: number;
  contractRun: boolean;
  alertsSent: string[];
}

function truncate(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function initialState(): ProbeState {
  return {
    version: 1,
    consecutiveFailures: 0,
    incidentOpen: false,
    incidentStartedAt: null,
    firstFailureAt: null,
    incidentAlert: null,
    incidentAlertDelivered: false,
    pendingRecoveryAlert: null,
    lastProbeAt: null,
    deliveries: [],
    contract: {
      consecutiveFailures: 0, incidentOpen: false, incidentStartedAt: null, firstFailureAt: null, lastRunAt: null,
      incidentAlert: null, incidentAlertDelivered: false, pendingRecoveryAlert: null,
    },
  };
}

function sanitizeState(raw: unknown): ProbeState {
  const state = initialState();
  if (!raw || typeof raw !== "object") return state;
  const input = raw as Record<string, unknown>;
  if (input.version !== 1) return state;
  if (typeof input.consecutiveFailures === "number" && input.consecutiveFailures >= 0) {
    state.consecutiveFailures = Math.floor(input.consecutiveFailures);
  }
  if (input.incidentOpen === true) state.incidentOpen = true;
  if (typeof input.incidentStartedAt === "string" && input.incidentStartedAt) {
    state.incidentStartedAt = input.incidentStartedAt;
  }
  if (typeof input.firstFailureAt === "string" && input.firstFailureAt) {
    state.firstFailureAt = input.firstFailureAt;
  }
  if (input.incidentAlert && typeof input.incidentAlert === "object") state.incidentAlert = input.incidentAlert as AlertBody;
  if (input.incidentAlertDelivered === true) state.incidentAlertDelivered = true;
  if (input.pendingRecoveryAlert && typeof input.pendingRecoveryAlert === "object") {
    state.pendingRecoveryAlert = input.pendingRecoveryAlert as AlertBody;
  }
  if (Array.isArray(input.deliveries)) state.deliveries = input.deliveries as DeliveryRecord[];
  if (typeof input.lastProbeAt === "string" && input.lastProbeAt) state.lastProbeAt = input.lastProbeAt;
  const contract = input.contract as Record<string, unknown> | undefined;
  if (contract && typeof contract === "object") {
    if (typeof contract.consecutiveFailures === "number" && contract.consecutiveFailures >= 0) {
      state.contract.consecutiveFailures = Math.floor(contract.consecutiveFailures);
    }
    if (contract.incidentOpen === true) state.contract.incidentOpen = true;
    if (typeof contract.incidentStartedAt === "string" && contract.incidentStartedAt) {
      state.contract.incidentStartedAt = contract.incidentStartedAt;
    }
    if (typeof contract.firstFailureAt === "string" && contract.firstFailureAt) {
      state.contract.firstFailureAt = contract.firstFailureAt;
    }
    if (contract.incidentAlert && typeof contract.incidentAlert === "object") state.contract.incidentAlert = contract.incidentAlert as AlertBody;
    if (contract.incidentAlertDelivered === true) state.contract.incidentAlertDelivered = true;
    if (contract.pendingRecoveryAlert && typeof contract.pendingRecoveryAlert === "object") {
      state.contract.pendingRecoveryAlert = contract.pendingRecoveryAlert as AlertBody;
    }
    if (typeof contract.lastRunAt === "string" && contract.lastRunAt) state.contract.lastRunAt = contract.lastRunAt;
  }
  return state;
}

async function fetchNoRedirect(url: string, accept = "*/*"): Promise<{ status: number; headers: Headers; body: ArrayBuffer }> {
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: accept },
    redirect: "manual",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) throw new Error(`响应超过 ${MAX_BODY_BYTES} 字节`);
  return { status: response.status, headers: response.headers, body };
}

function validateHealthPayload(payload: unknown): void {
  if (!payload || typeof payload !== "object") throw new Error("/health 不是 JSON object");
  const data = payload as Record<string, unknown>;
  const config = data.config as Record<string, unknown> | undefined;
  const legacyAiDecisionOnly = data.status === "degraded"
    && config !== undefined && config !== null
    && config.ok === false
    && JSON.stringify(config.featuresMisconfigured) === JSON.stringify(["ai-decision-model"])
    && !("featuresOff" in config);
  if (data.status !== "ok" && !legacyAiDecisionOnly) throw new Error(`/health status=${String(data.status)}`);
  if (data.surrealdb !== "up") throw new Error(`/health surrealdb=${String(data.surrealdb)}`);
  const quota = data.quotaWorker as Record<string, unknown> | undefined;
  if (!quota || quota.ok !== true) throw new Error("/health quotaWorker 不健康");
  if (config !== undefined && config !== null) {
    const featuresOff = config.featuresOff ?? [];
    if (typeof config.ok !== "boolean" || !Array.isArray(config.featuresMisconfigured) || !Array.isArray(featuresOff)) {
      throw new Error("/health config 结构无效");
    }
  }
}

function validateRuntimePayload(payload: unknown): void {
  if (!payload || typeof payload !== "object") throw new Error("runtime-version 不是 JSON object");
  const data = payload as Record<string, unknown>;
  if (typeof data.sha !== "string" || !SHA_PATTERN.test(data.sha)) throw new Error("runtime-version sha 无效");
  if (typeof data.deploymentId !== "string" || !DEPLOYMENT_ID_PATTERN.test(data.deploymentId)) {
    throw new Error("runtime-version deploymentId 无效");
  }
}

function validateMarketingHtml(body: string, canonicalUrl: string): void {
  if (!body.slice(0, 2000).toLowerCase().includes("<html")) throw new Error("营销页不是 HTML");
  const escaped = canonicalUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const canonicalPattern = new RegExp(`<link\\b(?=[^>]*\\brel=["']canonical["'])(?=[^>]*\\bhref=["']${escaped}["'])[^>]*>`, "i");
  if (!canonicalPattern.test(body)) throw new Error("营销页 canonical 缺失或不匹配");
  if (!/<title(?:\s[^>]*)?>/i.test(body)) throw new Error("营销页 title 缺失");
}

function extractAssetPath(html: string): string {
  const matches = [...html.matchAll(ASSET_PATH_PATTERN)].map((match) => match[1]);
  if (!matches.length) throw new Error("应用 HTML 未引用 /assets 资源");
  return matches.find((path) => path.endsWith(".js")) ?? matches[0];
}

async function timed(name: string, verify: () => Promise<void>): Promise<CheckResult> {
  const started = Date.now();
  try {
    await verify();
    return { name, ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name, ok: false, latencyMs: Date.now() - started, error: truncate(message) };
  }
}

function decodeText(body: ArrayBuffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

async function checkJsonEndpoint(name: string, url: string, validate: (payload: unknown) => void): Promise<CheckResult> {
  return timed(name, async () => {
    const response = await fetchNoRedirect(url, "application/json");
    if (response.status !== 200) throw new Error(`${name} HTTP ${response.status}`);
    validate(JSON.parse(decodeText(response.body)));
  });
}

async function checkMarketingPage(name: string, path: string, canonicalPath: string): Promise<CheckResult> {
  return timed(name, async () => {
    const response = await fetchNoRedirect(`${MARKETING_BASE}${path}`, "text/html");
    if (response.status !== 200) throw new Error(`${name} HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) throw new Error(`${name} Content-Type 不是 text/html`);
    validateMarketingHtml(decodeText(response.body), `${MARKETING_BASE}${canonicalPath}`);
  });
}

async function checkAppAsset(): Promise<CheckResult> {
  return timed("app-asset", async () => {
    const htmlResponse = await fetchNoRedirect(`${APP_BASE}/`, "text/html");
    if (htmlResponse.status !== 200) throw new Error(`应用 HTML HTTP ${htmlResponse.status}`);
    const assetPath = extractAssetPath(decodeText(htmlResponse.body));
    const assetResponse = await fetchNoRedirect(new URL(assetPath, `${APP_BASE}/`).toString());
    if (assetResponse.status !== 200) throw new Error(`应用 /assets HTTP ${assetResponse.status}`);
    if (!assetResponse.body.byteLength) throw new Error("应用 /assets 资源为空");
  });
}

function checkWss(url: string): Promise<CheckResult> {
  return timed("surreal-wss", async () => {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("WSS 握手超时"));
        }
      }, WSS_TIMEOUT_MS);
      try {
        const ws = new WebSocket(url);
        try {
          // Cloudflare Workers 出站 WebSocket 需要显式 accept。
          (ws as unknown as { accept?: () => void }).accept?.();
        } catch {
          // 非 workers 运行时（测试）没有 accept；忽略。
        }
        ws.addEventListener("open", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { ws.close(); } catch { /* 忽略 */ }
            resolve();
          }
        });
        ws.addEventListener("error", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error("WSS 握手失败"));
          }
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export function runAvailabilityChecks(): Promise<CheckResult[]> {
  return Promise.all([
    checkJsonEndpoint("app-health", `${APP_BASE}/health`, validateHealthPayload),
    checkJsonEndpoint("runtime-version", `${APP_BASE}/runtime-version.json`, validateRuntimePayload),
    checkMarketingPage("marketing-home-en", "/", "/"),
    checkMarketingPage("marketing-home-zh", "/zh/", "/zh/"),
    checkAppAsset(),
    checkWss(SURREAL_WS_URL),
    // IdP discovery 提升为可用性检查：登录链断裂与站点宕机同属用户不可达。
    checkJsonEndpoint("idp-discovery", `${IDP_BASE}/.well-known/oauth-authorization-server`, (payload) => {
      const data = payload as Record<string, unknown>;
      if (data.issuer !== IDP_BASE) throw new Error(`IdP issuer 不匹配：${String(data.issuer)}`);
      const methods = data.code_challenge_methods_supported;
      if (!Array.isArray(methods) || !methods.includes("S256")) throw new Error("IdP 未声明 PKCE S256");
    }),
  ]);
}

function contractCheck(name: string, verify: () => Promise<void>): Promise<CheckResult> {
  return timed(name, verify);
}

async function expectStatus(url: string, expected: number[], label: string): Promise<{ status: number; headers: Headers; body: ArrayBuffer }> {
  const response = await fetchNoRedirect(url, "application/json");
  if (!expected.includes(response.status)) {
    throw new Error(`${label} HTTP ${response.status}，期望 ${expected.join("/")}`);
  }
  return response;
}

export function runContractChecks(env: Env): Promise<CheckResult[]> {
  const appBase = APP_BASE;
  const checks: Promise<CheckResult>[] = [
    contractCheck("contract-ops-mcp-auth", async () => {
      const response = await expectStatus(`${appBase}/api/ops/mcp`, [401], "/api/ops/mcp 无 token");
      const challenge = response.headers.get("www-authenticate") ?? "";
      const metadataUrl = `${appBase}/api/ops/.well-known/oauth-protected-resource`;
      if (!challenge.includes(`resource_metadata="${metadataUrl}"`)) {
        throw new Error("/api/ops/mcp WWW-Authenticate 缺少 resource_metadata");
      }
    }),
    contractCheck("contract-ops-protected-resource", async () => {
      const response = await fetchNoRedirect(`${appBase}/api/ops/.well-known/oauth-protected-resource`, "application/json");
      if (response.status !== 200) throw new Error(`oauth-protected-resource HTTP ${response.status}`);
      const payload = JSON.parse(decodeText(response.body)) as Record<string, unknown>;
      if (payload.resource !== `${appBase}/api/ops/mcp`) throw new Error("oauth-protected-resource resource 不匹配");
      const servers = payload.authorization_servers;
      if (!Array.isArray(servers) || !servers.includes(IDP_BASE)) {
        throw new Error("oauth-protected-resource authorization_servers 缺少 IdP issuer");
      }
      if (!Array.isArray(payload.scopes_supported) || !payload.scopes_supported.length) {
        throw new Error("oauth-protected-resource scopes_supported 为空");
      }
    }),
    contractCheck("contract-idp-metadata", async () => {
      const response = await fetchNoRedirect(`${IDP_BASE}/.well-known/oauth-authorization-server`, "application/json");
      if (response.status !== 200) throw new Error(`oauth-authorization-server HTTP ${response.status}`);
      const payload = JSON.parse(decodeText(response.body)) as Record<string, unknown>;
      if (payload.issuer !== IDP_BASE) throw new Error(`IdP issuer 不匹配：${String(payload.issuer)}`);
      const methods = payload.code_challenge_methods_supported;
      if (!Array.isArray(methods) || !methods.includes("S256")) throw new Error("IdP 未声明 PKCE S256");
    }),
    contractCheck("contract-content-contract-auth", async () => {
      await expectStatus(`${appBase}/api/content/contract`, [401], "/api/content/contract 无 token");
    }),
    contractCheck("contract-claims-portal-oracle", async () => {
      const slug = `probe-nonexistent-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const response = await fetchNoRedirect(`${appBase}/api/claims-portal/${slug}/probe-invalid-token/status`, "application/json");
      if (response.status !== 200) throw new Error(`claims-portal status HTTP ${response.status}，期望 200（反枚举）`);
      const payload = JSON.parse(decodeText(response.body)) as Record<string, unknown>;
      if (payload.ok !== true) throw new Error("claims-portal status 响应结构异常");
      if (payload.tokenStatus !== "invalid") throw new Error(`claims-portal tokenStatus=${String(payload.tokenStatus)}，期望 invalid`);
    }),
    contractCheck("contract-meeting-guest-auth", async () => {
      await expectStatus(`${appBase}/api/meeting/roster/session`, [401, 403], "/api/meeting/roster/session 未授权");
    }),
    contractCheck("contract-security-headers", async () => {
      const response = await fetchNoRedirect(`${appBase}/health`, "application/json");
      if (response.status !== 200) throw new Error(`安全头基线 HTTP ${response.status}`);
      const hsts = response.headers.get("strict-transport-security") ?? "";
      const match = /max-age=(\d+)/i.exec(hsts);
      if (!match || Number(match[1]) < 15_552_000) throw new Error("HSTS 缺失或 max-age 不足 180 天");
      if (!response.headers.get("content-security-policy") && !response.headers.get("content-security-policy-report-only")) {
        throw new Error("CSP 头缺失（含 report-only 变体）");
      }
      if ((response.headers.get("access-control-allow-origin") ?? "").trim() === "*") {
        throw new Error("默认响应带 Access-Control-Allow-Origin: *");
      }
    }),
    contractCheck("contract-marketing-en", async () => {
      const response = await fetchNoRedirect(`${MARKETING_BASE}/`, "text/html");
      if (response.status !== 200) throw new Error(`contract-marketing-en HTTP ${response.status}`);
    }),
    contractCheck("contract-marketing-zh", async () => {
      const response = await fetchNoRedirect(`${MARKETING_BASE}/zh/`, "text/html");
      if (response.status !== 200) throw new Error(`contract-marketing-zh HTTP ${response.status}`);
    }),
  ];
  const templates: Array<[string, string | undefined]> = [
    ["creditor-roster.xlsx", env.CLAIMS_TEMPLATE_SHA256_CREDITOR_ROSTER],
    ["enterprise-ledger.xlsx", env.CLAIMS_TEMPLATE_SHA256_ENTERPRISE_LEDGER],
  ];
  for (const [templateName, expectedHash] of templates) {
    checks.push(contractCheck(`contract-claims-template-${templateName.replace(/\.xlsx$/, "")}`, async () => {
      if (!expectedHash) throw new Error(`模板 ${templateName} 期望 sha256 未注入（构建变量缺失）`);
      const response = await fetchNoRedirect(`${appBase}/claims-reconciliation/${templateName}`, "application/octet-stream");
      if (response.status !== 200) throw new Error(`claims 模板 ${templateName} HTTP ${response.status}`);
      const digest = await crypto.subtle.digest("SHA-256", response.body);
      const actual = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      if (actual !== expectedHash) throw new Error(`${templateName} sha256 与仓库文件不一致`);
    }));
  }
  return Promise.all(checks);
}

interface AlertBody {
  key: string;
  severity: string;
  title: string;
  detail: Record<string, unknown>;
  source: string;
  occurred_at: string;
}

function buildIncidentAlert(results: CheckResult[], consecutiveFailures: number, now: Date,
  key = INCIDENT_KEY, title = "生产公开面外部拨测连续失败（可用性）", firstFailureAt: string | null = null): AlertBody {
  return {
    key,
    severity: "critical",
    title,
    detail: {
      environment: "production",
      consecutiveFailures,
      failures: results.filter((result) => !result.ok).length,
      threshold: 2,
      // 告警可能因出口不可达排队延迟送达；首次失败时间让时间线在延迟送达后仍然为真。
      firstFailureAt: firstFailureAt ?? now.toISOString(),
    },
    source: ALERT_SOURCE,
    occurred_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

function buildRecoveryAlert(startedAt: string, now: Date, key = INCIDENT_KEY,
  title = "生产公开面外部拨测已恢复（可用性）"): AlertBody {
  const compact = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return {
    key: `${key}:recovery:${compact}`,
    severity: "warning",
    title,
    detail: {
      environment: "production",
      incidentStartedAt: startedAt,
      recoveredAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    },
    source: ALERT_SOURCE,
    occurred_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

const REPORT_QUERY = "fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)";

async function rpc(endpoint: string, headers: Record<string, string>, method: string, params: unknown[]): Promise<unknown> {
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

export async function sendCompanyAlert(env: Env, alert: AlertBody): Promise<void> {
  const url = (env.OPS_ALERT_COMPANY_URL ?? "").trim();
  const key = (env.OPS_ALERT_COMPANY_KEY ?? "").trim();
  if (!url || !key) throw new Error("missing-company-config");
  const ns = (env.OPS_ALERT_COMPANY_NS ?? "").trim() || "company";
  const db = (env.OPS_ALERT_COMPANY_DB ?? "").trim() || "main";
  const access = (env.OPS_ALERT_COMPANY_ACCESS ?? "").trim() || "ops_alert_writer";
  const endpoint = `${url.replace(/\/+$/, "")}/rpc`;
  const signinResult = await rpc(endpoint, {}, "signin", [{ NS: ns, DB: db, AC: access, key }]) as
    string | { access?: string; token?: string };
  let token: string | undefined;
  if (typeof signinResult === "string") token = signinResult;
  else if (signinResult && typeof signinResult === "object") token = signinResult.access ?? signinResult.token;
  if (!token) throw new Error("signin 未返回令牌");
  const variables = {
    source: alert.source, key: alert.key, severity: alert.severity,
    title: alert.title, detail: alert.detail, occurred_at: alert.occurred_at,
  };
  const results = await rpc(endpoint, {
    Authorization: `Bearer ${token}`, "surreal-ns": ns, "surreal-db": db,
  }, "query", [REPORT_QUERY, variables]) as Array<{ status?: string }>;
  if (!Array.isArray(results) || results.length !== 1 || results[0]?.status !== "OK") {
    throw new Error("ops_alert 写入失败");
  }
}

export interface TransitionResult {
  state: ProbeState;
  alerts: AlertBody[];
}

/** 纯状态机：与 python 版 apply_check_outcome 同语义，可单测。 */
export function applyOutcome(state: ProbeState, results: CheckResult[], now: Date,
  key = INCIDENT_KEY, incidentTitle = "生产公开面外部拨测连续失败（可用性）",
  recoveryTitle = "生产公开面外部拨测已恢复（可用性）",
  section: "availability" | "contract" = "availability"): TransitionResult {
  const alerts: AlertBody[] = [];
  const allOk = results.every((result) => result.ok);
  const target = section === "availability" ? state : state.contract;
  if (!allOk) {
    if (target.consecutiveFailures === 0) target.firstFailureAt = now.toISOString();
    target.consecutiveFailures += 1;
    if (target.consecutiveFailures >= 2 && !target.incidentOpen) {
      target.incidentOpen = true;
      target.incidentStartedAt = now.toISOString();
      target.incidentAlert = buildIncidentAlert(results, target.consecutiveFailures, now, key, incidentTitle, target.firstFailureAt);
      target.incidentAlertDelivered = false;
      alerts.push(target.incidentAlert);
    }
  } else {
    target.consecutiveFailures = 0;
    target.firstFailureAt = null;
    if (target.incidentOpen) {
      target.incidentOpen = false;
      target.pendingRecoveryAlert = buildRecoveryAlert(target.incidentStartedAt ?? now.toISOString(), now, key, recoveryTitle);
      alerts.push(target.pendingRecoveryAlert);
      target.incidentStartedAt = null;
    }
  }
  return { state, alerts };
}

async function readRuns(kv: KVNamespace): Promise<RunRecord[]> {
  const raw = await kv.get(RUNS_KEY, "json");
  return Array.isArray(raw) ? raw as RunRecord[] : [];
}

interface DeliveryRecord {
  key: string;
  firstAttemptAt: string;
  deliveredAt: string;
  attempts: number;
}

const DELIVERY_BUFFER_SIZE = 100;

/** 状态机内建重传：incident/恢复告警对象存在 state 里，未送达每轮重发。
 * key 稳定、公司 ops_alert 按 key 去重——重复投递不重复建 incident。
 * 正确性不依赖多键读改写一致性（KV 边缘缓存可致竞态丢条目，12-09 演练实证）。 */
async function deliverPending(env: Env, section: {
  incidentAlert: AlertBody | null;
  incidentAlertDelivered: boolean;
  pendingRecoveryAlert: AlertBody | null;
  deliveryAttempts?: Record<string, number>;
}, deliveries: DeliveryRecord[]): Promise<string[]> {
  const sent: string[] = [];
  section.deliveryAttempts = section.deliveryAttempts ?? {};
  const attempt = async (alert: AlertBody): Promise<boolean> => {
    section.deliveryAttempts![alert.key] = (section.deliveryAttempts![alert.key] ?? 0) + 1;
    try {
      await sendCompanyAlert(env, alert);
      deliveries.push({
        key: alert.key,
        firstAttemptAt: alert.occurred_at,
        deliveredAt: new Date().toISOString(),
        attempts: section.deliveryAttempts![alert.key],
      });
      while (deliveries.length > DELIVERY_BUFFER_SIZE) deliveries.shift();
      sent.push(alert.key);
      return true;
    } catch {
      return false;
    }
  };
  if (section.incidentAlert && !section.incidentAlertDelivered) {
    if (await attempt(section.incidentAlert)) section.incidentAlertDelivered = true;
  }
  if (section.pendingRecoveryAlert) {
    if (await attempt(section.pendingRecoveryAlert)) section.pendingRecoveryAlert = null;
  }
  return sent;
}

async function runProbe(env: Env): Promise<void> {
  const kv = env.PROBE_STATE;
  const now = new Date();
  const stored = await kv.get(STATE_KEY, "json");
  const state = sanitizeState(stored);

  const availability = await runAvailabilityChecks();

  const availabilityResult = applyOutcome(state, availability, now);
  const alerts: AlertBody[] = [...availabilityResult.alerts];

  // 契约检查每 15 分钟一轮。
  const lastContract = state.contract.lastRunAt ? Date.parse(state.contract.lastRunAt) : 0;
  let contractRun = false;
  if (now.getTime() - lastContract >= CONTRACT_INTERVAL_MS) {
    contractRun = true;
    const contract = await runContractChecks(env);
    const contractResult = applyOutcome(state, contract, now, CONTRACT_INCIDENT_KEY,
      "生产公开面外部拨测连续失败（公开契约）", "生产公开面外部拨测已恢复（公开契约）", "contract");
    alerts.push(...contractResult.alerts);
    state.contract.lastRunAt = now.toISOString();
  }

  // 出口不可达（备份窗口停 caddy、origin 宕机）时送达失败，告警对象留在 state 里
  // 每轮重发直到成功——不以 KV 多键队列为正确性依赖。
  const alertsSent: string[] = [
    ...await deliverPending(env, state, state.deliveries),
    ...await deliverPending(env, state.contract, state.deliveries),
  ];
  void alerts;

  state.lastProbeAt = now.toISOString();
  await kv.put(STATE_KEY, JSON.stringify(state));

  const runs = await readRuns(kv);
  runs.push({
    at: now.toISOString(),
    availabilityOk: availability.every((result) => result.ok),
    failures: availability.filter((result) => !result.ok).length,
    contractRun,
    alertsSent,
  });
  while (runs.length > RUN_BUFFER_SIZE) runs.shift();
  await kv.put(RUNS_KEY, JSON.stringify(runs));
}

export default {
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(runProbe(env).catch(() => undefined));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/probe-status") {
      const state = sanitizeState(await env.PROBE_STATE.get(STATE_KEY, "json"));
      const runs = await readRuns(env.PROBE_STATE);
      return Response.json({
        lastProbeAt: state.lastProbeAt,
        consecutiveFailures: state.consecutiveFailures,
        incidentOpen: state.incidentOpen,
        contract: {
          consecutiveFailures: state.contract.consecutiveFailures,
          incidentOpen: state.contract.incidentOpen,
          lastRunAt: state.contract.lastRunAt,
        },
        incidentAlertPending: Boolean(state.incidentAlert && !state.incidentAlertDelivered),
        recoveryAlertPending: Boolean(state.pendingRecoveryAlert),
        contractAlertPending: Boolean((state.contract.incidentAlert && !state.contract.incidentAlertDelivered) || state.contract.pendingRecoveryAlert),
        recentDeliveries: state.deliveries.slice(-30),
        recentRuns: runs.slice(-120).map((run) => ({
          at: run.at, ok: run.availabilityOk, failures: run.failures, alerts: run.alertsSent.length,
        })),
      }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/probe-drill" && request.method === "POST") {
      // 演练路径：直接发一条演练 incident + 恢复（key 独立，不触碰真实状态机）。
      // 以 OPS_ALERT_COMPANY_KEY 本身做鉴权——知道该密钥的人本就可以写告警，不扩大攻击面。
      const configuredKey = (env.OPS_ALERT_COMPANY_KEY ?? "").trim();
      if (!configuredKey || request.headers.get("authorization") !== `Bearer ${configuredKey}`) {
        return new Response("forbidden", { status: 403 });
      }
      const now = new Date();
      const compact = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
      const results: CheckResult[] = [{ name: "drill", ok: false, latencyMs: 0, error: "演练" }];
      const drillKey = `production-external-probe:alert-path-test:${compact}`;
      const incident = buildIncidentAlert(results, 2, now, drillKey, "[演练] 生产外部拨测告警链路演练");
      const recovery = buildRecoveryAlert(now.toISOString(), now, drillKey, "[演练] 生产外部拨测告警链路演练恢复");
      // 演练是同步人工链路验证：直接发送报告成败，不走状态机重传（避免污染真实 incident 状态）。
      const sent: string[] = [];
      for (const alert of [incident, recovery]) {
        try {
          await sendCompanyAlert(env, alert);
          sent.push(alert.key);
        } catch (error) {
          return Response.json({ ok: false, sent, error: error instanceof Error ? error.message : String(error) }, { status: 502 });
        }
      }
      return Response.json({ ok: true, sent });
    }
    return new Response("not found", { status: 404 });
  },
};
