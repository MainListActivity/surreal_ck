import { describe, expect, test } from "bun:test";
import { recordApiMetric, shouldFlushApiMetricImmediately, type Env } from "./edge-proxy";

function fixture() {
  const batches: unknown[][] = [];
  const statements: string[] = [];
  const db = {
    prepare(sql: string) {
      statements.push(sql);
      return {
        bind(...values: unknown[]) {
          return {
            bind() { throw new Error("unexpected rebind"); },
            run: async () => ({}),
            all: async () => ({ results: [] }),
            first: async () => null,
            values,
          };
        },
        run: async () => ({}),
        all: async () => ({ results: [] }),
        first: async () => null,
      };
    },
    batch: async (items: Array<{ values?: unknown[] }>) => {
      batches.push(items.map(item => item.values ?? []));
      return {};
    },
  };
  const waits: Promise<unknown>[] = [];
  return {
    batches,
    env: { RUM_D1: db } as unknown as Env,
    ctx: { waitUntil(promise: Promise<unknown>) { waits.push(promise); } },
    waits,
  };
}

describe("API 分钟聚合稀疏路由 flush", () => {
  test("拨测稀疏路由立即 upsert，避免冷 isolate 尾分钟丢失", async () => {
    const f = fixture();
    recordApiMetric(f.env, f.ctx, { route: "/health", method: "GET", status: 200, latencyMs: 12, release: "metrics-test-a" });
    expect(f.waits.length).toBe(1);
    await Promise.all(f.waits);
    expect(f.batches.length).toBe(1);
    expect(f.batches[0]?.length).toBe(1);
    expect(f.batches[0]?.[0]?.slice(1, 4)).toEqual(["/health", "metrics-test-a", 1]);
  });

  test("普通高频路由仍留在分钟 buffer，不逐请求写 D1", () => {
    const f = fixture();
    recordApiMetric(f.env, f.ctx, { route: "/api/session/workspaces", method: "GET", status: 200, latencyMs: 12, release: "metrics-test-b" });
    expect(f.waits.length).toBe(0);
  });

  test("稀疏路由白名单覆盖拨测契约与 delivery 内部路由", () => {
    for (const route of [
      "/health", "/api/ops/mcp", "/api/ops/.well-known/oauth-protected-resource",
      "/api/content/contract", "/api/claims-portal/:slug/:token/status", "/api/meeting/roster/session",
      "/internal/delivery/license-renewals/claim",
    ]) expect(shouldFlushApiMetricImmediately(route)).toBe(true);
    expect(shouldFlushApiMetricImmediately("/api/meeting/v2/member")).toBe(false);
  });
});
