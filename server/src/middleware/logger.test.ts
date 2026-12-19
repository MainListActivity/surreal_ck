import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { deliveryControlPaths, type DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { Hono } from "hono";
import { DeliveryOrderStore } from "../delivery/order-store";
import type { AppBindings } from "../hono-types";
import { createDeliveryOrderRoutes } from "../routes/delivery-orders";
import { handleError } from "./error";
import {
  createHttpLogAggregator,
  createRequestLogger,
  requestLogger,
} from "./logger";

function expectLastHttpLine(info: ReturnType<typeof spyOn>, expected: { method: string; path: string; status: number }) {
  const line = String(info.mock.calls.at(-1)?.[0]);
  expect(line).toMatch(/^\[http\] \{/u);
  expect(line).not.toContain("\n");
  const record = JSON.parse(line.slice("[http] ".length)) as Record<string, unknown>;
  expect(record).toMatchObject(expected);
  expect(typeof record.durationMs).toBe("number");
}

type Recorded = { method: string; path: string; status: number; durationMs: number };

function testAggregator() {
  const records: Recorded[] = [];
  return {
    records,
    aggregator: {
      record(method: string, path: string, status: number, durationMs: number) {
        records.push({ method, path, status, durationMs });
      },
    },
  };
}

test("成功请求进聚合桶、错误逐条即记、空 claim 不记", async () => {
  const store = new DeliveryOrderStore("sandbox");
  const claim = spyOn(store, "claim").mockResolvedValue(undefined);
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  const { records, aggregator } = testAggregator();
  try {
    const token = "a".repeat(64);
    const path = deliveryControlPaths.claim;
    const app = new Hono<AppBindings>().use("*", createRequestLogger({ aggregator })).onError(handleError)
      .route("/", createDeliveryOrderRoutes({
        store, uploadUrl: "https://upload.example",
        controlTokenSha256: createHash("sha256").update(token).digest("hex"),
      }))
      .post("/other", c => c.json({ lease: null }));
    const request = (credential = token) => app.request(path, {
      method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" }, body: "{}",
    });
    const empty = await request();
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ lease: null });
    // 空 claim：既不逐条也不进桶
    expect(info).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);

    const order: DeliveryLease = {
      orderId: "txn_" + "a".repeat(26), leaseId: crypto.randomUUID(), credentialId: crypto.randomUUID(),
      stage: "preflight", checkpoint: 0, cloud: { provider: "aws", region: "us-east-1", size: "S" }, resources: [],
    };
    claim.mockResolvedValueOnce(order);
    const occupied = await request();
    expect(occupied.status).toBe(200);
    expect(await occupied.json()).toEqual({ lease: order });
    // 成功：不逐条打，进聚合桶
    expect(info).not.toHaveBeenCalled();
    expect(records).toEqual([{ method: "POST", path, status: 200, durationMs: expect.any(Number) } as Recorded]);

    expect((await request("b".repeat(64))).status).toBe(401);
    expectLastHttpLine(info, { method: "POST", path, status: 401 });
    expect(records).toHaveLength(1);
    claim.mockRejectedValueOnce(new Error("fixture store failure"));
    expect((await request()).status).toBe(500);
    expectLastHttpLine(info, { method: "POST", path, status: 500 });
    expect(String(error.mock.calls.at(-1)?.[0])).toContain("[http] unhandled error");
    expect(records).toHaveLength(1);

    expect((await app.request("/other", { method: "POST" })).status).toBe(200);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ method: "POST", path: "/other", status: 200 });
    expect(info).toHaveBeenCalledTimes(2);
  } finally {
    claim.mockRestore();
    info.mockRestore();
    error.mockRestore();
  }
});

test("交付控制面将数据库连接或超时映射为可退避 503", async () => {
  const store = new DeliveryOrderStore("sandbox");
  const unavailable = () => Object.assign(new Error("SurrealDB connection is not available"), {
    name: "ConnectionUnavailableError",
  });
  const claim = spyOn(store, "claim").mockRejectedValue(unavailable());
  const upgradeClaim = spyOn(store, "claimUpgrade").mockRejectedValue(unavailable());
  const licenseRenewal = spyOn(store, "claimLicenseRenewal").mockRejectedValue(unavailable());
  const token = "c".repeat(64);
  const app = new Hono<AppBindings>().onError(handleError).route("/", createDeliveryOrderRoutes({
    store,
    uploadUrl: "https://upload.example",
    controlTokenSha256: createHash("sha256").update(token).digest("hex"),
  }));
  const request = (path: string) => app.request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  try {
    for (const path of [
      deliveryControlPaths.claim,
      deliveryControlPaths.upgradeClaim,
      deliveryControlPaths.claimLicenseRenewal,
    ]) {
      const response = await request(path);
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("5");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "delivery-database-unavailable",
          message: "交付数据库暂时不可用，请稍后重试",
        },
      });
    }
    expect(claim).toHaveBeenCalledTimes(1);
    expect(upgradeClaim).toHaveBeenCalledTimes(1);
    expect(licenseRenewal).toHaveBeenCalledTimes(1);
  } finally {
    claim.mockRestore();
    upgradeClaim.mockRestore();
    licenseRenewal.mockRestore();
  }
});

test("探活路由成功不记日志、失败照记", async () => {
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  const { records, aggregator } = testAggregator();
  try {
    const app = new Hono<AppBindings>().use("*", createRequestLogger({ aggregator }))
      .get("/health", c => c.text("ok"))
      .get("/api/health", c => c.text("ok"))
      .get("/api/ops/runtime-version", c => c.json({ sha: "x" }))
      .get("/health-fail", c => c.text("bad", 503));
    // 探活成功：不记（既不进桶也不逐条）
    await app.request("/health");
    await app.request("/api/health");
    await app.request("/api/ops/runtime-version");
    expect(info).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
    // 探活失败：照记（用独立路径模拟 503 落到 /health 的变体——直接测状态判定）
    const app2 = new Hono<AppBindings>().use("*", createRequestLogger({ aggregator }))
      .get("/health", c => c.text("bad", 503))
      .get("/api/health", c => c.text("bad", 503));
    await app2.request("/health");
    expect(info).toHaveBeenCalledTimes(1);
    expectLastHttpLine(info, { method: "GET", path: "/health", status: 503 });
    await app2.request("/api/health");
    expectLastHttpLine(info, { method: "GET", path: "/api/health", status: 503 });
  } finally {
    info.mockRestore();
  }
});

test("聚合器：同键合并计数与耗时、flush 单行输出并清空、空桶不产出", () => {
  const lines: string[] = [];
  const timers: { handler: () => void; ms: number }[] = [];
  const aggregator = createHttpLogAggregator({
    flushIntervalMs: 60_000,
    sink: (line) => lines.push(line),
    setIntervalFn: (handler, ms) => {
      timers.push({ handler, ms });
      return { unref: () => undefined };
    },
    clearIntervalFn: () => undefined,
  });
  aggregator.record("POST", "/api/ops/mcp", 200, 10);
  aggregator.record("POST", "/api/ops/mcp", 200, 30);
  aggregator.record("POST", "/api/ops/mcp", 202, 5);
  aggregator.record("GET", "/api/session/workspaces", 200, 100);
  expect(lines).toHaveLength(0);
  aggregator.flush();
  expect(lines).toHaveLength(1);
  const line = lines[0]!;
  expect(line).toMatch(/^\[http\] \{/u);
  expect(line).not.toContain("\n");
  const parsed = JSON.parse(line.slice("[http] ".length)) as {
    windowSec: number;
    total: number;
    routes: Record<string, { count: number; avgMs: number; maxMs: number }>;
  };
  expect(parsed.windowSec).toBe(60);
  expect(parsed.total).toBe(4);
  expect(parsed.routes["POST /api/ops/mcp 200"]).toEqual({ count: 2, avgMs: 20, maxMs: 30 });
  expect(parsed.routes["POST /api/ops/mcp 202"]).toEqual({ count: 1, avgMs: 5, maxMs: 5 });
  expect(parsed.routes["GET /api/session/workspaces 200"]).toEqual({ count: 1, avgMs: 100, maxMs: 100 });
  // flush 后桶清空：空 flush 不产出
  aggregator.flush();
  expect(lines).toHaveLength(1);
  // 定时器注册语义：间隔正确且 stop 后 flush 残留
  expect(timers[0]?.ms).toBe(60_000);
  aggregator.record("GET", "/x", 200, 1);
  aggregator.stop();
  expect(lines).toHaveLength(2);
});

test("共享 requestLogger 中间件本身可用（懒聚合、不抛错）", async () => {
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  try {
    const app = new Hono<AppBindings>().use("*", requestLogger)
      .get("/ping-shared", c => c.text("ok"));
    expect((await app.request("/ping-shared")).status).toBe(200);
  } finally {
    info.mockRestore();
  }
});
