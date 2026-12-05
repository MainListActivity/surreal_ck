import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { deliveryControlPaths, type DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { Hono } from "hono";
import { DeliveryOrderStore } from "../delivery/order-store";
import type { AppBindings } from "../hono-types";
import { createDeliveryOrderRoutes } from "../routes/delivery-orders";
import { handleError } from "./error";
import { requestLogger } from "./logger";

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
    expect(info).toHaveBeenLastCalledWith("[http]", expect.objectContaining({ path, status: 200 }));

    expect((await request("b".repeat(64))).status).toBe(401);
    expect(info).toHaveBeenLastCalledWith("[http]", expect.objectContaining({ path, status: 401 }));
    claim.mockRejectedValueOnce(new Error("fixture store failure"));
    expect((await request()).status).toBe(500);
    expect(info).toHaveBeenLastCalledWith("[http]", expect.objectContaining({ path, status: 500 }));
    expect(error).toHaveBeenCalledWith("[http] unhandled error", expect.objectContaining({ path, status: 500 }));

    expect((await app.request("/other", { method: "POST" })).status).toBe(200);
    expect(info).toHaveBeenLastCalledWith("[http]", expect.objectContaining({ path: "/other", status: 200 }));
    expect(info).toHaveBeenCalledTimes(4);
  } finally {
    claim.mockRestore();
    info.mockRestore();
    error.mockRestore();
  }
});
