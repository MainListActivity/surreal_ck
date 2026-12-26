/**
 * 生产外部拨测 worker：Cloudflare Cron Trigger 每 5 分钟一轮，独立于 origin 主机与 GitHub 控制面。
 *
 * 移植自 scripts/production-probe.py：可用性检查（app-health / runtime-version / 营销 en+zh /
 * app-asset / SurrealDB WSS 握手 / IdP discovery；IdP discovery 每 15 分钟）与公开契约检查（每 30 分钟一轮）。
 * 登录 HTML 每 10 分钟独立检查，漏采样的时段不会把登录 incident 误判为恢复。
 * 状态机语义与 python 版一致：连续两轮失败才告警、恢复发恢复通知、incident key 相同——
 * 公司 ops_alert 以 key 去重，本 worker 与 GitHub Actions 兜底拨测不会重复建 incident。
 *
 * D58 起状态与运行历史存 D1（强一致，顺带解决 KV 边缘缓存导致的 deliveryAttempts 低估）：
 *   - probe_state 单行 JSON 状态机——只在语义变化时写（健康轮零写入）
 *   - probe_runs 每轮一行（288 行/天，D1 免费写额度 10 万行/天，占比 0.3%），48h 截尾
 * KV 写入降为 0——KV 免费额度 1000 次/天曾被本 worker 单独打爆（2880 次/天，D58）。
 */

// 结构化最小声明，避免引入 @cloudflare/workers-types 依赖；wrangler 部署不做类型检查。
interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first(): Promise<Record<string, unknown> | null>;
  all(): Promise<{ results: Array<Record<string, unknown>> }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown>;
}

export interface Env {
  PROBE_D1: D1Database;
  // 全账户 KV 写入预算巡检（D58 要求 3）：只读 analytics token，人工 secret put；
  // 未配置时巡检跳过并在 /probe-status 标注，不影响拨测主链路。
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  OPS_ALERT_COMPANY_URL?: string;
  OPS_ALERT_COMPANY_KEY?: string;
  OPS_ALERT_COMPANY_NS?: string;
  OPS_ALERT_COMPANY_DB?: string;
  OPS_ALERT_COMPANY_ACCESS?: string;
  CLAIMS_TEMPLATE_SHA256_CREDITOR_ROSTER?: string;
  CLAIMS_TEMPLATE_SHA256_ENTERPRISE_LEDGER?: string;
  WORKERS_BUDGET_WARNING_RATIO?: string;
  WORKERS_BUDGET_CRITICAL_RATIO?: string;
}

const USER_AGENT = "sck-production-probe/2.0";
const APP_BASE = "https://l.maplayer.top";
const MARKETING_BASE = "https://www.maplayer.top";
const SURREAL_WS_URL = "wss://data.maplayer.top/rpc";
const IDP_BASE = "https://o.maplayer.top/t/ck";
const ALERT_SOURCE = "surreal-ck-host";
const INCIDENT_KEY = "production-external-probe:public-surface";
const LOGIN_INCIDENT_KEY = "production-external-probe:login-entry";
const LOGIN_ENTRY_URL = `${APP_BASE}/auth/login`;
const LOGIN_RETENTION_MS = 7 * 24 * 3600 * 1000;
const CF_RAY_PATTERN = /^[0-9a-f]{16,32}(?:-[A-Z]{3})?$/;
const CONTRACT_INCIDENT_KEY = "production-external-probe:public-contract";
const CONTRACT_INTERVAL_MS = 30 * 60 * 1000;
// GitHub Actions schedule 自身不可信：probe worker 独立存在于 Cloudflare cron，
// 每小时核对两仓 security-scan 最近 success；36 小时无成功即 incident。
const SECURITY_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const SECURITY_SCAN_STALE_MS = 36 * 60 * 60 * 1000;
const SECURITY_SCAN_REPOS = ["MainListActivity/surreal_ck", "MainListActivity/ma_hono"] as const;
const FAILURE_CONFIRMATION_DELAY_MS = 15 * 1000;
const RUN_RETENTION_MS = 48 * 3600 * 1000;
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

type LoginEntryKind = "ok" | "http_status" | "transport" | "timeout" | "invalid_document";
export interface LoginEntryCheckResult extends CheckResult {
  name: "app-login-entry";
  observedAt: number;
  kind: LoginEntryKind;
  status: number | null;
  cfRay: string | null;
}

export interface IncidentSection {
  consecutiveFailures: number;
  incidentOpen: boolean;
  incidentStartedAt: string | null;
  firstFailureAt: string | null;
  incidentAlert: AlertBody | null;
  incidentAlertDelivered: boolean;
  pendingRecoveryAlert: AlertBody | null;
  deliveryAttempts?: Record<string, number>;
}

type ScanSection = IncidentSection & { lastRunAt: string | null; lookup?: IncidentSection };
export interface SecurityScanWatchdogState {
  lastRunAt: string | null;
  repos: Record<string, ScanSection>;
}

export interface ProbeState {
  version: number;
  consecutiveFailures: number;
  incidentOpen: boolean;
  incidentStartedAt: string | null;
  firstFailureAt: string | null;
  incidentAlert: AlertBody | null;
  incidentAlertDelivered: boolean;
  pendingRecoveryAlert: AlertBody | null;
  deliveries: DeliveryRecord[];
  kvBudget?: KvBudgetState;
  d1Budget?: KvBudgetState;
  workersBudget?: WorkersBudgetState;
  loginEntry: IncidentSection;
  contract: IncidentSection & { lastRunAt: string | null };
  securityScan: SecurityScanWatchdogState;
}


function truncate(text: string, limit = 300): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function initialIncidentSection(): IncidentSection {
  return {
    consecutiveFailures: 0,
    incidentOpen: false,
    incidentStartedAt: null,
    firstFailureAt: null,
    incidentAlert: null,
    incidentAlertDelivered: false,
    pendingRecoveryAlert: null,
  };
}

function securityScanSlug(repo: string): string {
  return repo.split("/").pop() ?? repo;
}

function initialSecurityScanState(): SecurityScanWatchdogState {
  return {
    lastRunAt: null,
    repos: Object.fromEntries(SECURITY_SCAN_REPOS.map(repo => [
      securityScanSlug(repo), { ...initialIncidentSection(), lastRunAt: null },
    ])),
  };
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
    deliveries: [],
    loginEntry: initialIncidentSection(),
    contract: { ...initialIncidentSection(), lastRunAt: null },
    securityScan: initialSecurityScanState(),
  };
}

function sanitizeIncidentSection(raw: unknown): IncidentSection {
  const section = initialIncidentSection();
  if (!raw || typeof raw !== "object") return section;
  const input = raw as Record<string, unknown>;
  if (typeof input.consecutiveFailures === "number" && input.consecutiveFailures >= 0) {
    section.consecutiveFailures = Math.floor(input.consecutiveFailures);
  }
  if (input.incidentOpen === true) section.incidentOpen = true;
  if (typeof input.incidentStartedAt === "string" && input.incidentStartedAt) section.incidentStartedAt = input.incidentStartedAt;
  if (typeof input.firstFailureAt === "string" && input.firstFailureAt) section.firstFailureAt = input.firstFailureAt;
  if (input.incidentAlert && typeof input.incidentAlert === "object") section.incidentAlert = input.incidentAlert as AlertBody;
  if (input.incidentAlertDelivered === true) section.incidentAlertDelivered = true;
  if (input.pendingRecoveryAlert && typeof input.pendingRecoveryAlert === "object") section.pendingRecoveryAlert = input.pendingRecoveryAlert as AlertBody;
  if (input.deliveryAttempts && typeof input.deliveryAttempts === "object") {
    section.deliveryAttempts = input.deliveryAttempts as Record<string, number>;
  }
  return section;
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
  if (input.kvBudget && typeof input.kvBudget === "object") state.kvBudget = input.kvBudget as KvBudgetState;
  if (input.d1Budget && typeof input.d1Budget === "object") state.d1Budget = input.d1Budget as KvBudgetState;
  if (input.workersBudget && typeof input.workersBudget === "object") state.workersBudget = input.workersBudget as WorkersBudgetState;
  state.loginEntry = sanitizeIncidentSection(input.loginEntry);
  const contract = input.contract as Record<string, unknown> | undefined;
  if (contract && typeof contract === "object") {
    state.contract = { ...sanitizeIncidentSection(contract), lastRunAt: null };
    if (typeof contract.lastRunAt === "string" && contract.lastRunAt) state.contract.lastRunAt = contract.lastRunAt;
  }
  const securityScan = input.securityScan as Record<string, unknown> | undefined;
  if (securityScan && typeof securityScan === "object") {
    if (typeof securityScan.lastRunAt === "string" && securityScan.lastRunAt) state.securityScan.lastRunAt = securityScan.lastRunAt;
    const repos = securityScan.repos as Record<string, unknown> | undefined;
    if (repos && typeof repos === "object") {
      for (const repo of SECURITY_SCAN_REPOS) {
        const slug = securityScanSlug(repo);
        const rawSection = repos[slug] as Record<string, unknown> | undefined;
        if (!rawSection || typeof rawSection !== "object") continue;
        state.securityScan.repos[slug] = { ...sanitizeIncidentSection(rawSection), lastRunAt: null };
        if (rawSection.lookup && typeof rawSection.lookup === "object") {
          state.securityScan.repos[slug]!.lookup = sanitizeIncidentSection(rawSection.lookup as Record<string, unknown>);
        }
        if (typeof rawSection.lastRunAt === "string" && rawSection.lastRunAt) {
          state.securityScan.repos[slug]!.lastRunAt = rawSection.lastRunAt;
        }
      }
    }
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

export function shouldRunLoginEntryCheck(scheduledAt: Date): boolean {
  // Every other scheduled 5-minute tick; use the scheduled timestamp, not a delayed execution's wall clock.
  return scheduledAt.getUTCMinutes() % 10 === 5;
}

export async function checkLoginEntry(fetcher: typeof fetch = fetch): Promise<LoginEntryCheckResult> {
  const observedAt = Date.now();
  const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  let status: number | null = null;
  let cfRay: string | null = null;
  const result = (kind: LoginEntryKind): LoginEntryCheckResult => ({
    name: "app-login-entry",
    ok: kind === "ok",
    observedAt,
    kind,
    status,
    cfRay,
    latencyMs: Math.max(0, Date.now() - observedAt),
  });
  try {
    const response = await fetcher(LOGIN_ENTRY_URL, {
      method: "GET",
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      credentials: "omit",
      redirect: "manual",
      signal,
    });
    status = response.status >= 100 && response.status <= 599 ? response.status : null;
    const ray = response.headers.get("cf-ray") ?? "";
    if (CF_RAY_PATTERN.test(ray)) cfRay = ray;
    if (status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return result("http_status");
    }
    if (!response.headers.get("content-type")?.toLowerCase().includes("text/html")) {
      void response.body?.cancel().catch(() => undefined);
      return result("invalid_document");
    }
    const reader = response.body?.getReader();
    if (!reader) return result("invalid_document");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let html = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (!done) size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return result("invalid_document");
      }
      try {
        html += decoder.decode(value, { stream: !done });
      } catch {
        void reader.cancel().catch(() => undefined);
        return result("invalid_document");
      }
      if (done) break;
    }
    // A stylesheet or a data-id in a fallback error page is not a bootable entry.
    const mount = /<div\b[^>]*\sid=["']app["']/i.test(html);
    const entry = /<script\b[^>]*\ssrc=["']\/assets\/[^"'?#\s]+\.js["']/i.test(html);
    return result(mount && entry ? "ok" : "invalid_document");
  } catch (error) {
    return result(signal.aborted || (error instanceof Error && error.name === "TimeoutError") ? "timeout" : "transport");
  }
}

export function applyLoginEntryOutcome(state: ProbeState, results: LoginEntryCheckResult[]): AlertBody[] {
  return results.flatMap((result) => {
    const now = new Date(result.observedAt);
    const section = state.loginEntry;
    // One durable incident key for this episode, not one task per failed request or a key reused after recovery.
    const key = section.incidentAlert?.key && section.incidentOpen
      ? section.incidentAlert.key
      : `${LOGIN_INCIDENT_KEY}:${Date.parse(section.firstFailureAt ?? now.toISOString())}`;
    return applySectionOutcome(
      section,
      [result],
      now,
      key,
      "生产登录页外部拨测复核失败",
      "生产登录页外部拨测已恢复",
    );
  });
}

async function recordLoginEntryChecks(env: Env, results: LoginEntryCheckResult[], now: Date): Promise<void> {
  if (!results.length) return;
  for (const { observedAt, ok, kind, status, cfRay, latencyMs } of results) {
    if (!ok) console.warn("[login-entry-probe]", { at: new Date(observedAt).toISOString(), kind, status, cfRay, latencyMs });
  }
  try {
    const statements = results.map((r) => env.PROBE_D1.prepare(
      "INSERT OR IGNORE INTO probe_login_checks (ts, kind, status, cf_ray, latency_ms) VALUES (?, ?, ?, ?, ?)",
    ).bind(r.observedAt, r.kind, r.status, r.cfRay, r.latencyMs));
    // Retain one week. No extra database call for pruning.
    statements.push(env.PROBE_D1.prepare("DELETE FROM probe_login_checks WHERE ts < ?").bind(now.getTime() - LOGIN_RETENTION_MS));
    await env.PROBE_D1.batch(statements);
  } catch {
    // A diagnostic failure must not block the existing probe or delivery state.
    console.warn("[login-entry-probe]", { kind: "history_write_failed" });
  }
}

export function checkWss(url: string): Promise<CheckResult> {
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
        // 必须带子协议：fork 服务端对无 sec-websocket-protocol 的升级连打三条
        // deprecation warn（本拨测每 5 分钟一轮即 864 行/天噪声）；拨测只验证握手，
        // 声明 cbor 与真实客户端一致，不改变探测语义。
        const ws = new WebSocket(url, "cbor");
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

export function shouldRunIdpAvailabilityCheck(now: Date): boolean {
  // Cloudflare cron 每 5 分钟一轮；IdP discovery 是公开缓存元数据，降低到每 15 分钟
  // 可省下 Cloudflare Workers 入站请求（cache hit 也计费），故障发现上限从 5 分钟变为 15 分钟。
  return now.getUTCMinutes() % 15 === 0;
}

export function runAvailabilityChecks(now = new Date()): Promise<CheckResult[]> {
  const checks = [
    checkJsonEndpoint("app-health", `${APP_BASE}/health`, validateHealthPayload),
    checkJsonEndpoint("runtime-version", `${APP_BASE}/runtime-version.json`, validateRuntimePayload),
    checkMarketingPage("marketing-home-en", "/", "/"),
    checkMarketingPage("marketing-home-zh", "/zh/", "/zh/"),
    checkAppAsset(),
    checkWss(SURREAL_WS_URL),
  ];
  // IdP discovery 提升为可用性检查：登录链断裂与站点宕机同属用户不可达。
  if (shouldRunIdpAvailabilityCheck(now)) {
    checks.push(checkJsonEndpoint("idp-discovery", `${IDP_BASE}/.well-known/oauth-authorization-server`, (payload) => {
      const data = payload as Record<string, unknown>;
      if (data.issuer !== IDP_BASE) throw new Error(`IdP issuer 不匹配：${String(data.issuer)}`);
      const methods = data.code_challenge_methods_supported;
      if (!Array.isArray(methods) || !methods.includes("S256")) throw new Error("IdP 未声明 PKCE S256");
    }));
  }
  return Promise.all(checks);
}

/**
 * 低频 cron 下仍保留“连续两轮失败才告警”：失败首轮后同一次 invocation 内短延迟复核。
 * 复核只发生在故障/抖动时；健康轮不付出额外请求。返回每一轮结果供状态机逐轮推进。
 */
export async function runChecksWithConfirmation<T extends CheckResult>(
  runChecks: () => Promise<T[]>,
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  confirmationDelayMs = FAILURE_CONFIRMATION_DELAY_MS,
): Promise<T[][]> {
  const first = await runChecks();
  if (first.every(result => result.ok)) return [first];
  await wait(confirmationDelayMs);
  return [first, await runChecks()];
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

/** 只读公共 GitHub API。故意不带 token：probe worker 不保存 GitHub secret；
 * 每仓每小时 1 次，远低于未认证 60/h 限额。 */
export async function checkSecurityScanFreshness(repo: string, now = new Date(),
  fetcher: typeof fetch = fetch): Promise<CheckResult> {
  const slug = securityScanSlug(repo);
  const name = `security-scan-freshness-${slug}`;
  const started = Date.now();
  try {
    const path = `/repos/${repo}/actions/workflows/security-scan.yml/runs?status=success&per_page=1`;
    const response = await fetcher(`https://api.github.com${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
    const payload = await response.json() as { workflow_runs?: Array<{ updated_at?: string; created_at?: string }> };
    const run = payload.workflow_runs?.[0];
    if (!Array.isArray(payload.workflow_runs)) throw new Error("security-scan response invalid");
    if (!run) throw new Error("no successful security-scan run");
    const finishedAt = Date.parse(run.updated_at ?? run.created_at ?? "");
    if (!Number.isFinite(finishedAt)) throw new Error("security-scan timestamp invalid");
    const ageMs = now.getTime() - finishedAt;
    if (ageMs > SECURITY_SCAN_STALE_MS) throw new Error("security-scan success stale");
    return { name, ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    return {
      name,
      ok: false,
      latencyMs: Date.now() - started,
      error: truncate(error instanceof Error ? error.message : String(error), 120),
    };
  }
}

export function runSecurityScanFreshnessChecks(now = new Date(), fetcher?: typeof fetch): Promise<CheckResult[]> {
  return Promise.all(SECURITY_SCAN_REPOS.map(repo => checkSecurityScanFreshness(repo, now, fetcher ?? fetch)));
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
  key = INCIDENT_KEY, title = "生产公开面外部拨测连续失败（可用性）", firstFailureAt: string | null = null,
  threshold = 2): AlertBody {
  return {
    key,
    severity: "critical",
    title,
    detail: {
      environment: "production",
      consecutiveFailures,
      failures: results.filter((result) => !result.ok).length,
      threshold,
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
export function applySectionOutcome(target: IncidentSection, results: CheckResult[], now: Date,
  key = INCIDENT_KEY, incidentTitle = "生产公开面外部拨测连续失败（可用性）",
  recoveryTitle = "生产公开面外部拨测已恢复（可用性）", threshold = 2): AlertBody[] {
  const alerts: AlertBody[] = [];
  const allOk = results.every((result) => result.ok);
  if (!allOk) {
    if (target.consecutiveFailures === 0) target.firstFailureAt = now.toISOString();
    target.consecutiveFailures += 1;
    if (target.consecutiveFailures >= threshold && !target.incidentOpen) {
      target.incidentOpen = true;
      target.incidentStartedAt = now.toISOString();
      target.incidentAlert = buildIncidentAlert(results, target.consecutiveFailures, now, key, incidentTitle, target.firstFailureAt, threshold);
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
  return alerts;
}

// GitHub 不可达、限流或响应缺字段不代表扫描已过期，也不能据此宣布恢复。
export function applyScanObservation(section: ScanSection, result: CheckResult, now: Date, slug: string): AlertBody[] {
  const stale = result.error === "security-scan success stale" || result.error === "no successful security-scan run";
  const observed = result.ok || stale;
  const lookup = section.lookup ??= initialIncidentSection();
  const alerts = applySectionOutcome(lookup, [observed ? { name: result.name, ok: true, latencyMs: result.latencyMs } : result],
    now, `security-scan-lookup:${slug}`, `无法核实安全扫描状态：${slug}`, `安全扫描状态查询已恢复：${slug}`);
  if (observed) {
    section.lastRunAt = now.toISOString();
    alerts.push(...applySectionOutcome(section, [result], now, `security-scan-freshness:${slug}`,
      `security-scan 36小时无成功：${slug}`, `security-scan 新鲜度已恢复：${slug}`));
  }
  return alerts;
}

export function applyOutcome(state: ProbeState, results: CheckResult[], now: Date,
  key = INCIDENT_KEY, incidentTitle = "生产公开面外部拨测连续失败（可用性）",
  recoveryTitle = "生产公开面外部拨测已恢复（可用性）",
  section: "availability" | "contract" = "availability"): TransitionResult {
  const target = section === "availability" ? state : state.contract;
  return { state, alerts: applySectionOutcome(target, results, now, key, incidentTitle, recoveryTitle) };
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
export async function deliverPending(env: Env, section: {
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

interface KvBudgetState {
  lastCheckDate: string;
  lastAttemptAt?: number;
  writes: number;
  byNamespace?: Record<string, number>;
  ok: boolean;
  error?: string;
  alerted?: boolean;
}

/** 单行状态读写：D1 强一致，读改写无竞态；只在语义变化时写（健康轮零状态写）。 */
async function readState(env: Env): Promise<{ state: ProbeState; storedJson: string | null }> {
  const row = await env.PROBE_D1.prepare("SELECT json FROM probe_state WHERE id = 1").first();
  const storedJson = typeof row?.json === "string" ? row.json : null;
  let parsed: unknown = null;
  if (storedJson) {
    try { parsed = JSON.parse(storedJson); } catch { parsed = null; }
  }
  return { state: sanitizeState(parsed), storedJson };
}

const KV_BUDGET_DAILY_LIMIT = 1000;
const KV_BUDGET_ALERT_RATIO = 0.5;
const KV_BUDGET_KEY = "production-external-probe:kv-write-budget";

/** 全账户 KV 写入预算巡检（D58 要求 3）：每日一次（UTC 04 点后首轮）经 Cloudflare GraphQL
 * Analytics 拉取当日累计 KV 写入，超过日额度 50% 经公司 ops_alert 告警。
 * 送达失败时每轮重发直到成功（key 稳定幂等，与 incident 告警同语义）。
 * token 未配置时跳过并在 /probe-status 标注——预算巡检不阻塞拨测主链路。 */
async function checkKvWriteBudget(env: Env, state: ProbeState, now: Date): Promise<void> {
  const today = now.toISOString().slice(0, 10);
if (now.getUTCHours() >= 4 && (state.kvBudget?.lastCheckDate !== today || state.kvBudget?.ok === false)) {
    // 失败重试：只在成功时记 lastCheckDate；失败时每小时最多重试一次，
    // 避免一次 schema/网络故障让预算巡检整天失明（实证：graphql schema 猜错曾静默一天）。
    const lastAttempt = state.kvBudget?.lastAttemptAt ?? 0;
    if (now.getTime() - lastAttempt >= 3600 * 1000) {
      const budget = await queryKvWrites(env, today, now);
      budget.lastAttemptAt = now.getTime();
      if (!budget.ok) budget.lastCheckDate = state.kvBudget?.lastCheckDate ?? "";
      state.kvBudget = budget;
    }
  }
  const current = state.kvBudget;
  if (!current?.ok || current.alerted) return;
  if (current.writes <= KV_BUDGET_DAILY_LIMIT * KV_BUDGET_ALERT_RATIO) return;
  const alert: AlertBody = {
    key: KV_BUDGET_KEY,
    severity: "critical",
    title: `Cloudflare 账户 KV 写入达日额度 ${Math.round(current.writes / KV_BUDGET_DAILY_LIMIT * 100)}%（D58 预算线 50%）`,
    detail: {
      environment: "production",
      date: current.lastCheckDate,
      writes: current.writes,
      dailyLimit: KV_BUDGET_DAILY_LIMIT,
      byNamespace: current.byNamespace,
    },
    source: ALERT_SOURCE,
    occurred_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  try {
    await sendCompanyAlert(env, alert);
    state.kvBudget = { ...current, alerted: true };
  } catch {
    // 出口失败：alerted 保持 false，下一轮 cron 原样重发（key 稳定、公司侧幂等去重）
  }
}

async function queryKvWrites(env: Env, today: string, now: Date): Promise<KvBudgetState> {
  const budget: KvBudgetState = { lastCheckDate: today, writes: -1, ok: false };
  const token = (env.CF_ANALYTICS_TOKEN ?? "").trim();
  const account = (env.CF_ACCOUNT_ID ?? "").trim();
  if (!token || !account) {
    budget.error = "CF_ANALYTICS_TOKEN/CF_ACCOUNT_ID 未配置";
    return budget;
  }
  try {
    const since = `${today}T00:00:00Z`;
    const until = now.toISOString().replace(/\.\d{3}Z$/, "Z");
    const query = `query ($tag: String!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $tag }) {
          kvOperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
            count
            dimensions { actionType namespaceId }
          }
        }
      }
    }`;
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables: { tag: account, since, until } }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json() as {
      data?: { viewer?: { accounts?: Array<{ kvOperationsAdaptiveGroups?: Array<{ count?: number; dimensions?: { actionType?: string; namespaceId?: string } }> }> } };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) throw new Error(`graphql: ${payload.errors[0]?.message ?? "error"}`);
    const groups = payload.data?.viewer?.accounts?.[0]?.kvOperationsAdaptiveGroups ?? [];
    let writes = 0;
    const byNamespace: Record<string, number> = {};
    for (const group of groups) {
      if (group.dimensions?.actionType !== "write") continue;
      const n = typeof group.count === "number" ? group.count : 0;
      writes += n;
      const ns = group.dimensions?.namespaceId ?? "unknown";
      byNamespace[ns] = (byNamespace[ns] ?? 0) + n;
    }
    budget.writes = writes;
    budget.byNamespace = byNamespace;
    budget.ok = true;
  } catch (error) {
    budget.error = truncate(error instanceof Error ? error.message : String(error), 120);
  }
  return budget;
}

const D1_BUDGET_DAILY_LIMIT = 100_000;
const D1_BUDGET_KEY = "production-external-probe:d1-write-budget";

/** 全账户 D1 日写入量巡检（聚合改造要求）：每日 UTC 04 点后首轮拉取当日 rowsWritten
 * 总和（跨全部数据库），超过免费额度 10 万行/天 的 50% 经公司 ops_alert 告警。
 * 与 KV 巡检同 token、同重试与重发语义；token 未配置时跳过并标注。 */
async function checkD1WriteBudget(env: Env, state: ProbeState, now: Date): Promise<void> {
  const today = now.toISOString().slice(0, 10);
  if (now.getUTCHours() >= 4 && (state.d1Budget?.lastCheckDate !== today || state.d1Budget?.ok === false)) {
    const lastAttempt = state.d1Budget?.lastAttemptAt ?? 0;
    if (now.getTime() - lastAttempt >= 3600 * 1000) {
      const budget = await queryD1Writes(env, today, now);
      budget.lastAttemptAt = now.getTime();
      if (!budget.ok) budget.lastCheckDate = state.d1Budget?.lastCheckDate ?? "";
      state.d1Budget = budget;
    }
  }
  const current = state.d1Budget;
  if (!current?.ok || current.alerted) return;
  if (current.writes <= D1_BUDGET_DAILY_LIMIT * KV_BUDGET_ALERT_RATIO) return;
  const alert: AlertBody = {
    key: D1_BUDGET_KEY,
    severity: "critical",
    title: `Cloudflare 账户 D1 写入达日额度 ${Math.round(current.writes / D1_BUDGET_DAILY_LIMIT * 100)}%（免费额度 10 万行/天 的 50% 预算线）`,
    detail: {
      environment: "production",
      date: current.lastCheckDate,
      rowsWritten: current.writes,
      dailyLimit: D1_BUDGET_DAILY_LIMIT,
      byDatabase: current.byNamespace,
    },
    source: ALERT_SOURCE,
    occurred_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  try {
    await sendCompanyAlert(env, alert);
    state.d1Budget = { ...current, alerted: true };
  } catch {
    // 出口失败：alerted 保持 false，下一轮 cron 原样重发（key 稳定、公司侧幂等去重）
  }
}

async function queryD1Writes(env: Env, today: string, now: Date): Promise<KvBudgetState> {
  const budget: KvBudgetState = { lastCheckDate: today, writes: -1, ok: false };
  const token = (env.CF_ANALYTICS_TOKEN ?? "").trim();
  const account = (env.CF_ACCOUNT_ID ?? "").trim();
  if (!token || !account) {
    budget.error = "CF_ANALYTICS_TOKEN/CF_ACCOUNT_ID 未配置";
    return budget;
  }
  try {
    const since = `${today}T00:00:00Z`;
    const until = now.toISOString().replace(/\.\d{3}Z$/, "Z");
    const query = `query ($tag: String!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $tag }) {
          d1AnalyticsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
            dimensions { databaseId }
            sum { writeQueries rowsWritten }
          }
        }
      }
    }`;
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables: { tag: account, since, until } }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json() as {
      data?: { viewer?: { accounts?: Array<{ d1AnalyticsAdaptiveGroups?: Array<{ dimensions?: { databaseId?: string }; sum?: { rowsWritten?: number; writeQueries?: number } }> }> } };
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors?.length) throw new Error(`graphql: ${payload.errors[0]?.message ?? "error"}`);
    const groups = payload.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
    let writes = 0;
    const byDatabase: Record<string, number> = {};
    for (const group of groups) {
      const n = typeof group.sum?.rowsWritten === "number" ? group.sum.rowsWritten : 0;
      writes += n;
      const db = group.dimensions?.databaseId ?? "unknown";
      byDatabase[db] = (byDatabase[db] ?? 0) + n;
    }
    budget.writes = writes;
    budget.byNamespace = byDatabase;
    budget.ok = true;
  } catch (error) {
    budget.error = truncate(error instanceof Error ? error.message : String(error), 120);
  }
  return budget;
}

const WORKERS_BUDGET_DAILY_LIMIT = 100_000;
const WORKERS_BUDGET_DEFAULT_WARNING_RATIO = 0.5;
const WORKERS_BUDGET_DEFAULT_CRITICAL_RATIO = 0.85;
const WORKERS_BUDGET_KEY = "production-external-probe:workers-requests-budget";

type WorkersBudgetLevel = "warning" | "critical";

export interface WorkersBudgetUsage {
  date: string;
  requests: number;
  byScript?: Record<string, number>;
  ok: boolean;
  error?: string;
}

interface WorkersBudgetAlertSlot {
  date: string;
  alert: AlertBody;
  delivered: boolean;
}

interface WorkersBudgetState {
  warning?: WorkersBudgetAlertSlot;
  critical?: WorkersBudgetAlertSlot;
  queryFailure?: WorkersBudgetAlertSlot;
}

function ratioEnv(env: Env, key: "WORKERS_BUDGET_WARNING_RATIO" | "WORKERS_BUDGET_CRITICAL_RATIO", fallback: number): number {
  const raw = (env[key] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback;
}

function occurredAt(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function workersBudgetAlert(today: string, level: WorkersBudgetLevel, usage: WorkersBudgetUsage, warningRatio: number, criticalRatio: number, now: Date): AlertBody {
  const percent = Math.round(usage.requests / WORKERS_BUDGET_DAILY_LIMIT * 1000) / 10;
  const thresholdPercent = Math.round((level === "critical" ? criticalRatio : warningRatio) * 1000) / 10;
  const drillSuffix = warningRatio === WORKERS_BUDGET_DEFAULT_WARNING_RATIO && criticalRatio === WORKERS_BUDGET_DEFAULT_CRITICAL_RATIO
    ? ""
    : `:${thresholdPercent}`;
  return {
    key: `${WORKERS_BUDGET_KEY}:${today}:${level}${drillSuffix}`,
    severity: level,
    title: `Cloudflare 账户 Workers 请求达日额度 ${percent}%（${level === "critical" ? "critical" : "warning"} 阈值 ${thresholdPercent}%）`,
    detail: {
      environment: "production",
      date: today,
      requests: usage.requests,
      dailyLimit: WORKERS_BUDGET_DAILY_LIMIT,
      percent,
      warningPercent: Math.round(warningRatio * 1000) / 10,
      criticalPercent: Math.round(criticalRatio * 1000) / 10,
      topScripts: usage.byScript ?? {},
    },
    source: ALERT_SOURCE,
    occurred_at: occurredAt(now),
  };
}

function workersBudgetQueryFailureAlert(today: string, error: string, now: Date): AlertBody {
  return {
    key: `${WORKERS_BUDGET_KEY}:query-failure:${today}`,
    severity: "warning",
    title: "Cloudflare 账户 Workers 请求日用量巡检查询失败",
    detail: {
      environment: "production",
      date: today,
      error: truncate(error, 120),
    },
    source: ALERT_SOURCE,
    occurred_at: occurredAt(now),
  };
}

function slotForDate(slot: WorkersBudgetAlertSlot | undefined, today: string, build: () => AlertBody): WorkersBudgetAlertSlot {
  const alert = slot?.date === today ? slot.alert : undefined;
  if (slot && alert) {
    // 阈值演练会临时改变 key 中的阈值后缀；配置恢复后不能用旧 slot 抑制正式告警。
    const next = build();
    if (alert.key === next.key) return slot;
    return { date: today, alert: next, delivered: false };
  }
  return { date: today, alert: build(), delivered: false };
}

async function deliverWorkersBudgetSlot(env: Env, slot: WorkersBudgetAlertSlot, send: typeof sendCompanyAlert): Promise<void> {
  if (slot.delivered) return;
  try {
    await send(env, slot.alert);
    slot.delivered = true;
  } catch {
    // 出口失败：slot 留在 state，下一轮 cron 用同一个幂等 key 重发。
  }
}

/** Workers 入站请求日预算巡检。每个既有 cron tick 查询一次（GraphQL 是子请求，不增加 Workers inbound）；
 * 状态只在告警/查询失败语义变化时写入，健康轮不额外增加 D1 状态写。 */
export async function checkWorkersRequestBudget(
  env: Env,
  state: ProbeState,
  now: Date,
  deps: {
    query?: typeof queryWorkersRequests;
    send?: typeof sendCompanyAlert;
  } = {},
): Promise<void> {
  const query = deps.query ?? queryWorkersRequests;
  const send = deps.send ?? sendCompanyAlert;
  const today = now.toISOString().slice(0, 10);
  state.workersBudget ??= {};
  const budgetState = state.workersBudget;
  const usage = await query(env, today, now);
  if (!usage.ok) {
    budgetState.queryFailure = slotForDate(
      budgetState.queryFailure,
      today,
      () => workersBudgetQueryFailureAlert(today, usage.error ?? "unknown", now),
    );
    await deliverWorkersBudgetSlot(env, budgetState.queryFailure, send);
    return;
  }

  const warningRatio = ratioEnv(env, "WORKERS_BUDGET_WARNING_RATIO", WORKERS_BUDGET_DEFAULT_WARNING_RATIO);
  const criticalRatio = ratioEnv(env, "WORKERS_BUDGET_CRITICAL_RATIO", WORKERS_BUDGET_DEFAULT_CRITICAL_RATIO);
  const ratio = usage.requests / WORKERS_BUDGET_DAILY_LIMIT;
  const level: WorkersBudgetLevel | null = ratio >= criticalRatio ? "critical" : ratio >= warningRatio ? "warning" : null;
  if (level) {
    budgetState[level] = slotForDate(
      budgetState[level],
      today,
      () => workersBudgetAlert(today, level, usage, warningRatio, criticalRatio, now),
    );
  }
  for (const slot of [budgetState.warning, budgetState.critical, budgetState.queryFailure]) {
    if (slot) await deliverWorkersBudgetSlot(env, slot, send);
  }
}

export async function queryWorkersRequests(env: Env, today: string, now: Date): Promise<WorkersBudgetUsage> {
  const usage: WorkersBudgetUsage = { date: today, requests: -1, ok: false };
  const token = (env.CF_ANALYTICS_TOKEN ?? "").trim();
  const account = (env.CF_ACCOUNT_ID ?? "").trim();
  if (!token || !account) {
    usage.error = "CF_ANALYTICS_TOKEN/CF_ACCOUNT_ID 未配置";
    return usage;
  }
  try {
    const since = `${today}T00:00:00Z`;
    const until = now.toISOString().replace(/\.\d{3}Z$/, "Z");
    const query = `query ($tag: String!, $since: Time!, $until: Time!) {
      viewer {
        accounts(filter: { accountTag: $tag }) {
          workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }) {
            dimensions { scriptName datetimeHour }
            sum { requests }
          }
        }
      }
    }`;
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables: { tag: account, since, until } }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = await response.json() as {
      data?: { viewer?: { accounts?: Array<{ workersInvocationsAdaptive?: Array<{ dimensions?: { scriptName?: string }; sum?: { requests?: number } }> }> } };
      errors?: Array<{ message?: string }>;
    };
    if (!response.ok) throw new Error(`graphql HTTP ${response.status}`);
    if (payload.errors?.length) throw new Error(`graphql: ${payload.errors[0]?.message ?? "error"}`);
    const groups = payload.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
    const totals = new Map<string, number>();
    let requests = 0;
    for (const group of groups) {
      const n = typeof group.sum?.requests === "number" ? group.sum.requests : 0;
      requests += n;
      const script = group.dimensions?.scriptName || "unknown";
      totals.set(script, (totals.get(script) ?? 0) + n);
    }
    usage.requests = requests;
    usage.byScript = Object.fromEntries([...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5));
    usage.ok = true;
  } catch (error) {
    usage.error = truncate(error instanceof Error ? error.message : String(error), 120);
  }
  return usage;
}

async function runProbe(env: Env, scheduledAt: Date): Promise<void> {
  const now = new Date();
  const { state, storedJson } = await readState(env);

  const [availabilityRounds, loginRounds] = await Promise.all([
    runChecksWithConfirmation(() => runAvailabilityChecks(scheduledAt)),
    shouldRunLoginEntryCheck(scheduledAt)
      ? runChecksWithConfirmation(async () => [await checkLoginEntry()])
      : Promise.resolve([]),
  ]);
  const login = loginRounds.flat();
  applyLoginEntryOutcome(state, login);
  const availability = availabilityRounds[availabilityRounds.length - 1]!;
  const alerts: AlertBody[] = [];
  for (const [roundIndex, round] of availabilityRounds.entries()) {
    const result = applyOutcome(state, round, new Date(now.getTime() + roundIndex * FAILURE_CONFIRMATION_DELAY_MS));
    alerts.push(...result.alerts);
  }

  // 契约检查每 30 分钟一轮；失败同样在本次 invocation 内短延迟复核。
  const lastContract = state.contract.lastRunAt ? Date.parse(state.contract.lastRunAt) : 0;
  let contractRun = false;
  if (now.getTime() - lastContract >= CONTRACT_INTERVAL_MS) {
    contractRun = true;
    const contractRounds = await runChecksWithConfirmation(() => runContractChecks(env));
    for (const [roundIndex, round] of contractRounds.entries()) {
      const contractResult = applyOutcome(state, round, new Date(now.getTime() + roundIndex * FAILURE_CONFIRMATION_DELAY_MS), CONTRACT_INCIDENT_KEY,
        "生产公开面外部拨测连续失败（公开契约）", "生产公开面外部拨测已恢复（公开契约）", "contract");
      alerts.push(...contractResult.alerts);
    }
    state.contract.lastRunAt = now.toISOString();
  }

  // security-scan schedule 新鲜度：每小时一轮。GitHub schedule 停止或扫描持续失败时，
  // 不依赖 GitHub 自身发现；连续两个 hourly tick 失败才告警，兼顾 GitHub API 抖动和首次启用引导窗口。
  const lastSecurityScan = state.securityScan.lastRunAt ? Date.parse(state.securityScan.lastRunAt) : 0;
  if (now.getTime() - lastSecurityScan >= SECURITY_SCAN_INTERVAL_MS) {
    const round = await runSecurityScanFreshnessChecks(now);
    for (const [index, repo] of SECURITY_SCAN_REPOS.entries()) {
      const slug = securityScanSlug(repo);
      const sectionState = state.securityScan.repos[slug]
        ?? (state.securityScan.repos[slug] = { ...initialIncidentSection(), lastRunAt: null });
      const result = round[index];
      if (!result) continue;
      alerts.push(...applyScanObservation(sectionState, result, now, slug));
    }
    state.securityScan.lastRunAt = now.toISOString();
  }

  // 出口不可达（备份窗口停 caddy、origin 宕机）时送达失败，告警对象留在 state 里
  // 每轮重发直到成功——D1 强一致保证 deliveryAttempts 计数准确。
  const alertsSent: string[] = [
    ...await deliverPending(env, state, state.deliveries),
    ...await deliverPending(env, state.contract, state.deliveries),
  ];
  for (const sectionState of Object.values(state.securityScan.repos)) {
    alertsSent.push(...await deliverPending(env, sectionState, state.deliveries));
    if (sectionState.lookup) alertsSent.push(...await deliverPending(env, sectionState.lookup, state.deliveries));
  }
  const loginAlertsSent = await deliverPending(env, state.loginEntry, state.deliveries);
  alertsSent.push(...loginAlertsSent);
  // The bounded delivery log already saved the attempt count. Retain counters only for pending events.
  for (const key of loginAlertsSent) delete state.loginEntry.deliveryAttempts?.[key];
  void alerts;

  await checkKvWriteBudget(env, state, now);
  await checkD1WriteBudget(env, state, now);
  await checkWorkersRequestBudget(env, state, now);

  // 批量写入：运行行（每轮一条）+ 状态（仅变化时）+ 48h 截尾——单 round trip。
  const statements = [
    env.PROBE_D1.prepare(
      "INSERT INTO probe_runs (ts, ok, failures, contract_run, alerts_sent) VALUES (?, ?, ?, ?, ?)",
    ).bind(
      now.getTime(),
      availability.every((result) => result.ok) ? 1 : 0,
      availability.filter((result) => !result.ok).length,
      contractRun ? 1 : 0,
      JSON.stringify(alertsSent),
    ),
    env.PROBE_D1.prepare("DELETE FROM probe_runs WHERE ts < ?").bind(now.getTime() - RUN_RETENTION_MS),
  ];
  const newJson = JSON.stringify(state);
  if (newJson !== storedJson) {
    statements.push(env.PROBE_D1.prepare(
      "INSERT INTO probe_state (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
    ).bind(newJson, now.getTime()));
  }
  await env.PROBE_D1.batch(statements);
  await recordLoginEntryChecks(env, login, now);
}

export default {
  async scheduled(event: { scheduledTime: number }, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(runProbe(env, new Date(event.scheduledTime)).catch(() => {
      console.warn("[production-probe]", { kind: "probe_run_failed" });
    }));
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/probe-status") {
      const { state } = await readState(env);
      const runsRows = await env.PROBE_D1.prepare(
        "SELECT ts, ok, failures, contract_run, alerts_sent FROM probe_runs ORDER BY ts DESC LIMIT 120",
      ).all();
      const recentRuns = runsRows.results.map((row) => ({
        at: new Date(Number(row.ts)).toISOString(),
        ok: row.ok === 1,
        failures: row.failures,
        alerts: (JSON.parse(String(row.alerts_sent ?? "[]")) as unknown[]).length,
      })).reverse();
      return Response.json({
        backend: "d1",
        lastProbeAt: recentRuns.length ? recentRuns[recentRuns.length - 1].at : null,
        consecutiveFailures: state.consecutiveFailures,
        incidentOpen: state.incidentOpen,
        loginEntry: {
          consecutiveFailures: state.loginEntry.consecutiveFailures,
          incidentOpen: state.loginEntry.incidentOpen,
          alertPending: Boolean((state.loginEntry.incidentAlert && !state.loginEntry.incidentAlertDelivered) || state.loginEntry.pendingRecoveryAlert),
        },
        contract: {
          consecutiveFailures: state.contract.consecutiveFailures,
          incidentOpen: state.contract.incidentOpen,
          lastRunAt: state.contract.lastRunAt,
        },
        incidentAlertPending: Boolean(state.incidentAlert && !state.incidentAlertDelivered),
        recoveryAlertPending: Boolean(state.pendingRecoveryAlert),
        contractAlertPending: Boolean((state.contract.incidentAlert && !state.contract.incidentAlertDelivered) || state.contract.pendingRecoveryAlert),
        securityScan: {
          lastRunAt: state.securityScan.lastRunAt,
          repos: Object.fromEntries(Object.entries(state.securityScan.repos).map(([slug, section]) => [slug, {
            consecutiveFailures: section.consecutiveFailures,
            incidentOpen: section.incidentOpen,
            alertPending: Boolean((section.incidentAlert && !section.incidentAlertDelivered) || section.pendingRecoveryAlert),
          }])),
        },
        kvBudget: state.kvBudget ?? null,
        d1Budget: state.d1Budget ?? null,
        workersBudget: state.workersBudget ?? null,
        recentDeliveries: state.deliveries.slice(-30),
        recentRuns,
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
