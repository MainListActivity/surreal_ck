import { createHmac } from "node:crypto";
import { env } from "../env";

export type OpsAlertSeverity = "info" | "warning" | "critical";

export type OpsAlert = Readonly<{
  /** 去重键：同 key 在限流窗口内只外发一次。 */
  key: string;
  severity: OpsAlertSeverity;
  title: string;
  detail?: Readonly<Record<string, unknown>>;
}>;

export type OpsAlertSender = Readonly<{
  name: string;
  send: (alert: OpsAlert, occurredAt: Date) => Promise<void>;
}>;

export const OPS_ALERT_SIGNATURE_HEADER = "X-Ops-Alert-Signature";
export const OPS_ALERT_SOURCE = "surreal-ck-server";
const SEND_TIMEOUT_MS = 5_000;
const MAX_TRACKED_KEYS = 1_000;
const MAX_TEXT_LENGTH = 200;
const MAX_DETAIL_BYTES = 4_096;
const MAX_DETAIL_STRING = 500;
const SENSITIVE_FIELD = /secret|token|password|passwd|authorization|cookie|api[-_]?key|signature|credential/iu;

type Fetcher = (input: URL, init: RequestInit) => Promise<Response>;

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function redact(value: unknown, depth: number): unknown {
  if (typeof value === "string") return truncate(value, MAX_DETAIL_STRING);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[省略]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([name, item]) =>
    [name, SENSITIVE_FIELD.test(name) ? "[已脱敏]" : redact(item, depth + 1)]));
}

/** 出口前统一脱敏限长：敏感字段名的值替换，key/title ≤200 字符，detail JSON ≤4KB。 */
export function sanitizeOpsAlert(alert: OpsAlert): Required<OpsAlert> {
  let detail = redact(alert.detail ?? {}, 0) as Record<string, unknown>;
  const json = JSON.stringify(detail);
  if (new TextEncoder().encode(json).length > MAX_DETAIL_BYTES) {
    detail = { truncated: true, preview: truncate(json, MAX_DETAIL_BYTES / 4) };
  }
  return {
    key: truncate(alert.key, MAX_TEXT_LENGTH),
    severity: alert.severity,
    title: truncate(alert.title, MAX_TEXT_LENGTH),
    detail,
  };
}

/** 签名头格式 `t=<unix 秒>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`，主机脚本使用同一格式。 */
export function signOpsAlertBody(secret: string, timestamp: number, body: string) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

export function createWebhookOpsAlertSender({
  url,
  secret,
  fetcher = fetch,
}: {
  url: string;
  secret?: string;
  fetcher?: Fetcher;
}): OpsAlertSender {
  const target = new URL(url);
  return {
    name: "webhook",
    async send(alert, occurredAt) {
      const body = JSON.stringify({
        key: alert.key,
        severity: alert.severity,
        title: alert.title,
        detail: alert.detail ?? {},
        source: OPS_ALERT_SOURCE,
        occurred_at: occurredAt.toISOString(),
      });
      const headers = new Headers({ "Content-Type": "application/json" });
      if (secret) {
        headers.set(OPS_ALERT_SIGNATURE_HEADER, signOpsAlertBody(secret, Math.floor(occurredAt.getTime() / 1_000), body));
      }
      const response = await fetcher(new URL(target), {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
  };
}

export const OPS_ALERT_REPORT_QUERY =
  "fn::ops_alert_report($source, $key, $severity, $title, $detail, <datetime>$occurred_at)";

async function rpc(
  fetcher: Fetcher,
  endpoint: URL,
  headers: Record<string, string>,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const response = await fetcher(new URL(endpoint), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: JSON.stringify({ id: 1, method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
  const payload = await response.json() as { result?: unknown; error?: { message?: unknown } };
  if (payload.error) throw new Error(`${method} 被拒绝`);
  return payload.result;
}

function signinToken(result: unknown) {
  if (typeof result === "string" && result) return result;
  if (result && typeof result === "object") {
    const { access, token } = result as { access?: unknown; token?: unknown };
    if (typeof access === "string" && access) return access;
    if (typeof token === "string" && token) return token;
  }
  throw new Error("signin 未返回令牌");
}

/**
 * 公司系统出口：以最小权限 RECORD access 登录公司库（company/main），调用 fn::ops_alert_report 写 ops_alert；
 * 去重与转 incident 任务由公司库与执行端负责。每次发送单独登录，凭证与令牌不写日志。
 */
export function createCompanyOpsAlertSender({
  url,
  namespace,
  database,
  access,
  key,
  fetcher = fetch,
}: {
  url: string;
  namespace: string;
  database: string;
  access: string;
  key: string;
  fetcher?: Fetcher;
}): OpsAlertSender {
  const endpoint = new URL("rpc", url.endsWith("/") ? url : `${url}/`);
  return {
    name: "company",
    async send(alert, occurredAt) {
      const token = signinToken(await rpc(fetcher, endpoint, {}, "signin", [{ NS: namespace, DB: database, AC: access, key }]));
      const results = await rpc(fetcher, endpoint, {
        Authorization: `Bearer ${token}`,
        "surreal-ns": namespace,
        "surreal-db": database,
      }, "query", [OPS_ALERT_REPORT_QUERY, {
        source: OPS_ALERT_SOURCE,
        key: alert.key,
        severity: alert.severity,
        title: alert.title,
        detail: alert.detail ?? {},
        occurred_at: occurredAt.toISOString(),
      }]);
      if (!Array.isArray(results) || !results.length || results.some(item => item?.status !== "OK")) {
        throw new Error("ops_alert 写入失败");
      }
    },
  };
}

/**
 * 统一告警入口：按 key 限流，脱敏限长后发往全部已配置出口；各出口互不影响，失败记录日志并独立补投，返回的 Promise 永不 reject。
 * 未配置出口时不做任何事：调用方原有的日志即现状。
 */
export function createOpsAlerter({
  senders,
  dedupeMs,
  now = Date.now,
  logError = console.error,
  retry = (task, delay) => { setTimeout(() => void task(), delay).unref(); },
}: {
  senders: readonly OpsAlertSender[];
  retry?: (task: () => Promise<void>, delay: number) => void;
  dedupeMs: number;
  now?: () => number;
  logError?: (message: string, details: Record<string, unknown>) => void;
}) {
  const outlets = senders.map(sender => {
    const lastSent = new Map<string, number>();
    const sending = new Set<string>();
    const pending = new Map<string, OpsAlert>();
    async function deliver(alert: OpsAlert, attempt = 0) {
      const { key } = alert;
      const current = now();
      const previous = lastSent.get(key);
      if (sending.has(key) || (previous !== undefined && current - previous < dedupeMs)) return;
      sending.add(key);
      try {
        await sender.send(alert, new Date(current));
        pending.delete(key);
        if (lastSent.size >= MAX_TRACKED_KEYS) {
          for (const [id, at] of lastSent) if (current - at >= dedupeMs) lastSent.delete(id);
        }
        lastSent.set(key, now());
      } catch (error) {
        logError("[ops-alert] 告警发送失败", {
          key, sender: sender.name, reason: error instanceof Error ? error.message : String(error),
        });
        if (!pending.has(key) && pending.size < MAX_TRACKED_KEYS) {
          pending.set(key, alert);
          retry(async () => {
            if (pending.get(key) !== alert) return;
            pending.delete(key);
            await deliver(alert, attempt + 1);
          }, Math.min(300_000, 15_000 * 2 ** attempt));
        }
      } finally {
        sending.delete(key);
      }
    }
    return deliver;
  });
  return async (alert: OpsAlert): Promise<void> => {
    if (!outlets.length) return;
    const sanitized = sanitizeOpsAlert(alert);
    await Promise.all(outlets.map(deliver => deliver(sanitized)));
  };
}

export function createOpsAlertSendersFromEnv(config: {
  OPS_ALERT_COMPANY_URL?: string;
  OPS_ALERT_COMPANY_NS?: string;
  OPS_ALERT_COMPANY_DB?: string;
  OPS_ALERT_COMPANY_ACCESS?: string;
  OPS_ALERT_COMPANY_KEY?: string;
  OPS_ALERT_WEBHOOK_URL?: string;
  OPS_ALERT_WEBHOOK_SECRET?: string;
}, { companyOnly = false } = {}): OpsAlertSender[] {
  const senders: OpsAlertSender[] = [];
  if (config.OPS_ALERT_COMPANY_URL && config.OPS_ALERT_COMPANY_KEY) {
    senders.push(createCompanyOpsAlertSender({
      url: config.OPS_ALERT_COMPANY_URL,
      namespace: config.OPS_ALERT_COMPANY_NS ?? "company",
      database: config.OPS_ALERT_COMPANY_DB ?? "main",
      access: config.OPS_ALERT_COMPANY_ACCESS ?? "ops_alert_writer",
      key: config.OPS_ALERT_COMPANY_KEY,
    }));
  }
  if (!companyOnly && config.OPS_ALERT_WEBHOOK_URL) {
    senders.push(createWebhookOpsAlertSender({ url: config.OPS_ALERT_WEBHOOK_URL, secret: config.OPS_ALERT_WEBHOOK_SECRET }));
  }
  return senders;
}

let defaultAlerter: ReturnType<typeof createOpsAlerter> | undefined;
let companyAlerter: ReturnType<typeof createOpsAlerter> | undefined;

export function sendOpsAlert(alert: OpsAlert): Promise<void> {
  defaultAlerter ??= createOpsAlerter({
    senders: createOpsAlertSendersFromEnv(env),
    dedupeMs: env.OPS_ALERT_DEDUPE_MINUTES * 60_000,
  });
  return defaultAlerter(alert);
}

export function sendCompanyOpsAlert(alert: OpsAlert): Promise<void> {
  companyAlerter ??= createOpsAlerter({
    senders: createOpsAlertSendersFromEnv(env, { companyOnly: true }),
    dedupeMs: env.OPS_ALERT_DEDUPE_MINUTES * 60_000,
  });
  return companyAlerter(alert);
}

export async function deliverCompanyOpsAlert(alert: OpsAlert): Promise<void> {
  const [sender] = createOpsAlertSendersFromEnv(env, { companyOnly: true });
  if (!sender) throw new Error("公司告警出口未配置");
  await sender.send(sanitizeOpsAlert(alert), new Date());
}
