import { Hono } from "hono";
import type { PlatformOperatorCapability } from "@surreal-ck/shared/native-quota";
import type { MiddlewareHandler } from "hono";
import { runManualPaddleReconciliation } from "../billing/paddle-reconciliation";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requirePlatformOperator } from "../ops/operator-auth";

const RUN_PATH = "/api/ops/paddle-reconciliation/run";
const DEFAULT_COOLDOWN_MS = 10 * 60_000;

/**
 * 运维手动对账入口（「对账无按需触发端点」修复）：只读扫描，结果写 ops_alert。
 * 鉴权 reconcile.audit（对账审计能力）；限频默认每 10 分钟一次——扫描要分页拉
 * Paddle 通知日志，频繁触发只会放大上游负载，对漂移发现没有额外价值。
 */
export function createPaddleReconciliationOpsRoutes({
  requireOperator = requirePlatformOperator,
  environment = env.PADDLE_ENVIRONMENT,
  apiKey = env.PADDLE_API_KEY,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = () => Date.now(),
  scan = runManualPaddleReconciliation,
  lastRunAt = new Map<string, number>(),
}: {
  requireOperator?: (capability?: PlatformOperatorCapability) => MiddlewareHandler<AppBindings>;
  environment?: "sandbox" | "production";
  apiKey?: string;
  cooldownMs?: number;
  now?: () => number;
  scan?: typeof runManualPaddleReconciliation;
  lastRunAt?: Map<string, number>;
} = {}) {
  return new Hono<AppBindings>().post(RUN_PATH, requireOperator("reconcile.audit"), async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!environment || !apiKey) {
      throw new HttpError(503, "paddle-reconciliation-not-configured", "此部署未配置 Paddle 对账（PADDLE_ENVIRONMENT/PADDLE_API_KEY）");
    }
    const at = now();
    const last = lastRunAt.get(environment);
    if (last !== undefined && at - last < cooldownMs) {
      const retryAfterSec = Math.ceil((cooldownMs - (at - last)) / 1000);
      c.header("Retry-After", String(retryAfterSec));
      throw new HttpError(429, "paddle-reconciliation-rate-limited", `对账扫描限频：${retryAfterSec} 秒后可重试`);
    }
    // 在开始处即占位：并发第二个请求直接落入限频，不会并行放大上游分页。
    lastRunAt.set(environment, at);
    try {
      const summary = await scan(
        { environment, apiKey },
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(130_000)]),
      );
      const failed = summary.notifications.status === "failed" || summary.entitlements.status === "failed";
      // 扫描本身已执行且失败侧已告警，HTTP 层统一 200，结果在 ok 字段。
      return c.json({ ...summary, ok: !failed });
    } catch (error) {
      // 调用方中止（客户端断开）不记账失败——允许立即重试。
      if (error instanceof DOMException && error.name === "AbortError") {
        lastRunAt.delete(environment);
      }
      throw error;
    }
  });
}
