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

/** 可插拔的告警出口；渠道确定后新增实现即可，send 失败应抛错，由调用方统一记日志。 */
export type OpsAlertSender = Readonly<{
  name: string;
  send: (alert: OpsAlert, occurredAt: Date) => Promise<void>;
}>;

export const OPS_ALERT_SIGNATURE_HEADER = "X-Ops-Alert-Signature";
const WEBHOOK_TIMEOUT_MS = 5_000;
const MAX_TRACKED_KEYS = 1_000;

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
  fetcher?: (input: URL, init: RequestInit) => Promise<Response>;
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
        source: "surreal-ck-server",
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
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
  };
}

/**
 * 统一告警入口：按 key 限流，外发失败只记日志，返回的 Promise 永不 reject。
 * 未配置出口时不做任何事：调用方原有的日志即现状。
 */
export function createOpsAlerter({
  sender,
  dedupeMs,
  now = Date.now,
  logError = console.error,
}: {
  sender?: OpsAlertSender;
  dedupeMs: number;
  now?: () => number;
  logError?: (message: string, details: Record<string, unknown>) => void;
}) {
  const lastSent = new Map<string, number>();
  return async (alert: OpsAlert): Promise<void> => {
    if (!sender) return;
    const current = now();
    const previous = lastSent.get(alert.key);
    if (previous !== undefined && current - previous < dedupeMs) return;
    if (lastSent.size >= MAX_TRACKED_KEYS) {
      for (const [key, sentAt] of lastSent) if (current - sentAt >= dedupeMs) lastSent.delete(key);
    }
    lastSent.set(alert.key, current);
    try {
      await sender.send(alert, new Date(current));
    } catch (error) {
      logError("[ops-alert] 告警发送失败", {
        key: alert.key,
        sender: sender.name,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

export function createOpsAlertSenderFromEnv(config: {
  OPS_ALERT_WEBHOOK_URL?: string;
  OPS_ALERT_WEBHOOK_SECRET?: string;
}): OpsAlertSender | undefined {
  if (!config.OPS_ALERT_WEBHOOK_URL) return undefined;
  return createWebhookOpsAlertSender({ url: config.OPS_ALERT_WEBHOOK_URL, secret: config.OPS_ALERT_WEBHOOK_SECRET });
}

let defaultAlerter: ReturnType<typeof createOpsAlerter> | undefined;

export function sendOpsAlert(alert: OpsAlert): Promise<void> {
  defaultAlerter ??= createOpsAlerter({
    sender: createOpsAlertSenderFromEnv(env),
    dedupeMs: env.OPS_ALERT_DEDUPE_MINUTES * 60_000,
  });
  return defaultAlerter(alert);
}
