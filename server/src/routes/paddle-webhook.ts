import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { PaddleEnvironment } from "../billing/paddle-api";
import { requestPaddleBillingCountryBackfill } from "../billing/paddle-billing-country";
import { createPaddleEventInbox, parsePaddleEvent, type PaddleEvent } from "../billing/paddle-store";
import { createPaddleWebhookMonitor } from "../billing/paddle-webhook-monitor";
import { env } from "../env";
import type { AppBindings } from "../hono-types";

const SIGNATURE_TOLERANCE_MS = 5 * 60_000;
const STORE_TIMEOUT_MS = 4_000;
export const PADDLE_WEBHOOK_PATH = "/api/billing/paddle/webhook";

function parseSignature(header: string, now: number) {
  let timestamp: string | undefined;
  const digests: Buffer[] = [];
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "ts") {
      if (timestamp !== undefined || !/^\d+$/u.test(value)) return null;
      timestamp = value;
    }
    if (key === "h1" && /^[0-9a-f]{64}$/iu.test(value)) digests.push(Buffer.from(value, "hex"));
  }
  if (timestamp === undefined || digests.length === 0 ||
      Math.abs(now - Number(timestamp) * 1_000) > SIGNATURE_TOLERANCE_MS) return null;
  return { timestamp, digests };
}

export function createPaddleWebhookRoutes({
  environment = env.PADDLE_ENVIRONMENT,
  secret = env.PADDLE_WEBHOOK_SECRET,
  persist = createPaddleEventInbox(),
  recordOutcome = createPaddleWebhookMonitor(),
  requestBillingCountry = requestPaddleBillingCountryBackfill,
}: {
  environment?: PaddleEnvironment;
  secret?: string;
  persist?: (environment: PaddleEnvironment, paddleEvent: PaddleEvent, signal?: AbortSignal) => Promise<{ billingCountryQueued: boolean }>;
  recordOutcome?: ReturnType<typeof createPaddleWebhookMonitor>;
  requestBillingCountry?: () => void;
} = {}) {
  return new Hono<AppBindings>().post(PADDLE_WEBHOOK_PATH, async (c) => {
    if (!environment || !secret) {
      return c.json({ error: { code: "paddle-webhook-not-configured", message: "Paddle webhook 尚未配置" } }, 503);
    }
    const unauthorized = () => {
      recordOutcome("signature");
      return c.json({ error: { code: "invalid-paddle-signature", message: "Paddle 签名校验失败" } }, 401);
    };
    const signature = parseSignature(c.req.header("Paddle-Signature") ?? "", Date.now());
    if (!signature) return unauthorized();

    try {
      const rawBody = await c.req.arrayBuffer();
      const expected = createHmac("sha256", secret)
        .update(`${signature.timestamp}:`)
        .update(new Uint8Array(rawBody))
        .digest();
      let matched = false;
      for (const digest of signature.digests) matched = timingSafeEqual(expected, digest) || matched;
      if (!matched) return unauthorized();

      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
      } catch {
        payload = null;
      }
      const event = parsePaddleEvent(payload);
      if (!event) {
        return c.json({ error: { code: "invalid-paddle-event", message: "Paddle 事件格式无效" } }, 400);
      }

      const signal = AbortSignal.timeout(STORE_TIMEOUT_MS);
      const timeout = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      const { billingCountryQueued } = await Promise.race([persist(environment, event, signal), timeout]);
      recordOutcome("success");
      // 账单国家在入库之后由后台查询，不占用 Paddle 的 5 秒响应窗口。
      if (billingCountryQueued) requestBillingCountry();
      return c.body(null, 200);
    } catch {
      recordOutcome("processing");
      // 数据库错误文本可能包含通知中的个人信息。
      console.error("[paddle-webhook] 处理失败");
      return c.json({ error: { code: "paddle-webhook-failed", message: "Paddle 通知处理失败" } }, 500);
    }
  });
}
