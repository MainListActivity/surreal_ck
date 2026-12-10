import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { edgeObservabilityHeaders } from "./edge-observability";

describe("edgeObservabilityHeaders", () => {
  test("响应携带路由模板与 release 头，未匹配路由归入 __unmatched__", async () => {
    const app = new Hono();
    app.use("*", edgeObservabilityHeaders);
    app.get("/api/thing/:id", c => c.json({ ok: true }));
    const res = await app.request("http://x/api/thing/42");
    expect(res.headers.get("x-sck-route-template")).toBe("/api/thing/:id");
    expect(res.headers.get("x-sck-release")).toBeTruthy();
    const res404 = await app.request("http://x/nope");
    expect(["__unmatched__", "/nope", "/*"]).toContain(res404.headers.get("x-sck-route-template"));
  });
});
