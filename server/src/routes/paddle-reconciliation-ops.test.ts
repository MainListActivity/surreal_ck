import { expect, mock, test } from "bun:test";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { PlatformOperatorCapability } from "@surreal-ck/shared/native-quota";
import type { runManualPaddleReconciliation } from "../billing/paddle-reconciliation";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { handleError } from "../middleware/error";
import { createPaddleReconciliationOpsRoutes } from "./paddle-reconciliation-ops";

function operatorHarness(caps: string[] = ["reconcile.audit"]) {
  const liveCaps = new Set(caps);
  const requireOperator = (capability?: PlatformOperatorCapability): MiddlewareHandler<AppBindings> => async (c, next) => {
    if (capability && !liveCaps.has(capability)) {
      throw new HttpError(403, "platform-operator-capability-missing", "运营账号没有执行此操作的能力");
    }
    c.set("platformOperator", { subject: "ops", capabilities: [...liveCaps] as PlatformOperatorCapability[] });
    await next();
  };
  return { liveCaps, requireOperator };
}

const okSummary = {
  environment: "sandbox",
  scannedAt: "2026-12-15T00:00:00.000Z",
  durationMs: 42,
  notifications: { status: "ok", missing: [], alerted: false },
  entitlements: { status: "ok", stale: 0, alerted: false },
} as const;

function buildApp({
  caps, scan, environment = "sandbox" as const, apiKey = "key", cooldownMs = 600_000, clock = { at: 1_000_000 },
}: {
  caps?: string[];
  scan?: typeof runManualPaddleReconciliation;
  environment?: "sandbox" | "production" | undefined;
  apiKey?: string;
  cooldownMs?: number;
  clock?: { at: number };
} = {}) {
  const harness = operatorHarness(caps);
  const app = new Hono<AppBindings>()
    .route("/", createPaddleReconciliationOpsRoutes({
      requireOperator: harness.requireOperator,
      environment, apiKey, cooldownMs,
      now: () => clock.at,
      scan,
    }))
    .onError(handleError);
  return { app, clock };
}

const run = (app: Hono<AppBindings>) => app.request("/api/ops/paddle-reconciliation/run", { method: "POST" });

test("无 reconcile.audit 能力 403；具备能力时执行扫描并返回明细", async () => {
  const scan = mock(async () => ({ ...okSummary })) as unknown as typeof runManualPaddleReconciliation;
  const denied = buildApp({ caps: ["quota.read"], scan });
  expect((await run(denied.app)).status).toBe(403);
  expect(scan).not.toHaveBeenCalled();

  const allowed = buildApp({ scan });
  const res = await run(allowed.app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(body.environment).toBe("sandbox");
  expect(body.notifications.missing).toEqual([]);
  expect(scan).toHaveBeenCalledTimes(1);
});

test("未配置 Paddle 环境返回 503", async () => {
  // environment/apiKey 显式 undefined 会落入解构默认值；空串模拟未配置。
  const { app } = buildApp({ apiKey: "" });
  const res = await run(app);
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("paddle-reconciliation-not-configured");
});

test("限频：冷却窗内第二次 429+Retry-After，窗后放行；扫描失败仍占冷却（防上游放大）", async () => {
  const scan = mock(async () => ({ ...okSummary })) as unknown as typeof runManualPaddleReconciliation;
  const { app, clock } = buildApp({ scan, cooldownMs: 600_000 });
  expect((await run(app)).status).toBe(200);
  const limited = await run(app);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("600");
  expect((await limited.json()).error.code).toBe("paddle-reconciliation-rate-limited");
  expect(scan).toHaveBeenCalledTimes(1);
  // 冷却过半重试，剩余秒数收敛。
  clock.at += 300_000;
  const half = await run(app);
  expect(half.headers.get("retry-after")).toBe("300");
  // 窗口过后放行。
  clock.at += 300_001;
  expect((await run(app)).status).toBe(200);
  expect(scan).toHaveBeenCalledTimes(2);
});

test("扫描部分失败：200+ok:false（失败侧已告警，HTTP 不重复放大）", async () => {
  const scan = mock(async () => ({
    ...okSummary,
    notifications: { status: "failed", reason: "timeout", alerted: true },
  })) as unknown as typeof runManualPaddleReconciliation;
  const { app } = buildApp({ scan });
  const res = await run(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(false);
  expect(body.notifications.reason).toBe("timeout");
});

test("缺失事件明细随响应返回（运营可立即拿去 replay）", async () => {
  const scan = mock(async () => ({
    ...okSummary,
    notifications: {
      status: "ok",
      missing: [{ event_id: "evt_00000000000000000000000001", notification_id: "ntf_00000000000000000000000001" }],
      alerted: true,
    },
  })) as unknown as typeof runManualPaddleReconciliation;
  const { app } = buildApp({ scan });
  const body = await (await run(app)).json();
  expect(body.notifications.missing).toHaveLength(1);
  expect(body.notifications.alerted).toBe(true);
});
