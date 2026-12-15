import { expect, test } from "bun:test";
import { apiUnavailable, monitorApi, pendingRecovery } from "./api-outage";

test("恢复只查 /api/health，旧版 200/down、缺 DB 标志和 503 都不撤提示，不重放原写入", async () => {
  const previous = ["document", "window"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const health = new URL("https://fixture.invalid/api/health");
  const calls: string[] = [];
  const events: boolean[] = [];
  const release = apiUnavailable.subscribe(value => events.push(value));
  const results = [
    Response.json({ status: "degraded", surrealdb: "down" }, { status: 503 }),
    Response.json({ status: "degraded", surrealdb: "down" }),
    Response.json({ status: "ok" }),
    Response.json({ status: "ok", surrealdb: "up" }, { status: 503 }),
    Response.json({ status: "ok", surrealdb: "up" }),
  ];
  const fetcher = (async (input: URL, options: RequestInit) => {
    calls.push((options.method ?? "GET") + " " + input.pathname);
    if (options.method === "POST") return new Response(null, { status: 503 });
    return results.shift() ?? Response.json({ status: "ok", surrealdb: "up" });
  }) as unknown as typeof fetch;
  try {
    Object.defineProperty(globalThis, "document", { configurable: true, value: { baseURI: health.origin } });
    Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout: queueMicrotask } });
    const request = monitorApi(fetcher, health);
    expect((await request(new URL("/api/write", health), { method: "POST" })).status).toBe(503);
    await pendingRecovery();
    expect(events).toEqual([false, true, false]);
    expect(calls).toEqual(["POST /api/write", ...Array(5).fill("GET /api/health")]);
  } finally {
    release();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
