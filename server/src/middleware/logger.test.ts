import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { deliveryControlPaths, type DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { Hono } from "hono";
import { DeliveryOrderStore } from "../delivery/order-store";
import type { AppBindings } from "../hono-types";
import { createDeliveryOrderRoutes } from "../routes/delivery-orders";
import { handleError } from "./error";
import { requestLogger } from "./logger";

function expectLastHttpLine(info: ReturnType<typeof spyOn>, expected: { method: string; path: string; status: number }) {
  const line = String(info.mock.calls.at(-1)?.[0]);
  expect(line).toMatch(/^\[http\] \{/u);
  expect(line).not.toContain("\n");
  const record = JSON.parse(line.slice("[http] ".length)) as Record<string, unknown>;
  expect(record).toMatchObject(expected);
  expect(typeof record.durationMs).toBe("number");
}

test("仅跳过成功且没有订单的内部 claim 请求日志", async () => {
  const store = new DeliveryOrderStore("sandbox");
  const claim = spyOn(store, "claim").mockResolvedValue(undefined);
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const token = "a".repeat(64);
    const path = deliveryControlPaths.claim;
    const app = new Hono<AppBindings>().use("*", requestLogger).onError(handleError)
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
    expect(info).not.toHaveBeenCalled();

    const order: DeliveryLease = {
      orderId: "txn_" + "a".repeat(26), leaseId: crypto.randomUUID(), credentialId: crypto.randomUUID(),
      stage: "preflight", checkpoint: 0, cloud: { provider: "aws", region: "us-east-1", size: "S" }, resources: [],
    };
    claim.mockResolvedValueOnce(order);
    const occupied = await request();
    expect(occupied.status).toBe(200);
    expect(await occupied.json()).toEqual({ lease: order });
    expectLastHttpLine(info, { method: "POST", path, status: 200 });

    expect((await request("b".repeat(64))).status).toBe(401);
    expectLastHttpLine(info, { method: "POST", path, status: 401 });
    claim.mockRejectedValueOnce(new Error("fixture store failure"));
    expect((await request()).status).toBe(500);
    expectLastHttpLine(info, { method: "POST", path, status: 500 });
    expect(String(error.mock.calls.at(-1)?.[0])).toContain("[http] unhandled error");

    expect((await app.request("/other", { method: "POST" })).status).toBe(200);
    expectLastHttpLine(info, { method: "POST", path: "/other", status: 200 });
    expect(info).toHaveBeenCalledTimes(4);
  } finally {
    claim.mockRestore();
    info.mockRestore();
    error.mockRestore();
  }
});

test("探活路由成功不记日志、失败照记", async () => {
  const info = spyOn(console, "info").mockImplementation(() => undefined);
  try {
    const app = new Hono<AppBindings>().use("*", requestLogger)
      .get("/health", c => c.text("ok"))
      .get("/api/ops/runtime-version", c => c.json({ sha: "x" }))
      .get("/health-fail", c => c.text("bad", 503));
    // 探活成功：不记
    await app.request("/health");
    await app.request("/api/ops/runtime-version");
    expect(info).not.toHaveBeenCalled();
    // 探活失败：照记（用独立路径模拟 503 落到 /health 的变体——直接测状态判定）
    const app2 = new Hono<AppBindings>().use("*", requestLogger)
      .get("/health", c => c.text("bad", 503));
    await app2.request("/health");
    expect(info).toHaveBeenCalledTimes(1);
    expectLastHttpLine(info, { method: "GET", path: "/health", status: 503 });
  } finally {
    info.mockRestore();
  }
});
