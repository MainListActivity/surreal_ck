import { describe, expect, test } from "bun:test";
import edge, { recordApiMetric, shouldFlushApiMetricImmediately, type Env } from "./edge-proxy";

test("双健康路径直通 origin 的 200→503→200，保留 no-store、交接身份和真实状态", async () => {
  const original = globalThis.fetch;
  const env = { ORIGIN_BASE_URL: "https://origin.invalid", EDGE_PROXY_SECRET: "fixture" } as Env;
  try {
    for (const path of ["/health", "/api/health"]) {
      for (const status of [200, 503, 200]) {
        const data = status === 200 ? { status: "ok", surrealdb: "up" } : { status: "degraded", surrealdb: "down" };
        let target = "";
        globalThis.fetch = (async (request: Request) => {
          target = new URL(request.url).pathname;
          return Response.json(data, { status, headers: {
            "x-sck-route-template": path, "cache-control": "no-store", "x-origin-pid": "15",
          } });
        }) as unknown as typeof fetch;
        const response = await edge.fetch(new Request("https://fixture.invalid" + path), env);
        expect(target).toBe("/__surreal_ck_hono" + path);
        expect(response.status).toBe(status);
        expect(response.headers.get("x-origin-pid")).toBe("15");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(data);
      }
    }
  } finally {
    globalThis.fetch = original;
  }
});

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

test("三个方法/路径只追加上游响应头秒表，不改正文、缓存、鉴权或 CORS；失败与收到响应分开", async () => {
  const original = globalThis.fetch;
  const env = { ORIGIN_BASE_URL: "https://origin.invalid", EDGE_PROXY_SECRET: "fixture" } as Env;
  try {
    for (const [verb, path, targeted] of [
      ["POST", "/api/session/startup-workspace", true], ["POST", "/api/session/switch-workspace", true],
      ["GET", "/api/session/workspaces", true], ["GET", "/api/session/startup-workspace", false],
      ["GET", "/api/workspaces/qa/creditor-announcements/progress", false],
    ] as const) {
      globalThis.fetch = (async (req: Request) => {
        expect(req.headers.get("authorization")).toEqual("Bearer test-only");
        return new Response("test content", { status: 401, headers: { "server-timing": "origin;dur=3.1", "cache-control": "private, no-store", "x-sck-route-template": path } });
      }) as unknown as typeof fetch;
      const r = await edge.fetch(new Request("https://fixture.invalid" + path, { method: verb, headers: { authorization: "Bearer test-only" } }), env);
      expect(r.status).toBe(401);
      expect(await r.text()).toBe("test content");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("timing-allow-origin")).toBeNull();
      expect(r.headers.get("access-control-expose-headers")).toBeNull();
      expect(r.headers.has("x-sck-route-template")).toBe(false);
      expect(r.headers.get("server-timing")).toMatch(targeted ? /^origin;dur=3\.1, edge_upstream;dur=\d+$/ : /^origin;dur=3\.1$/);
    }
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const error = await edge.fetch(new Request("https://fixture.invalid/api/session/workspaces"), env);
    expect(error.status).toBe(503);
    expect(error.headers.get("retry-after")).toBe("1");
    expect(await error.json()).toEqual({ error: { code: "hono-origin-unreachable" } });
    expect(error.headers.get("server-timing")).toMatch(/^edge_upstream_fail;dur=\d+$/);
  } finally { globalThis.fetch = original; }
});

test("中止统计只写已登记枚举及 UTC 日；同源、隐私、大小、限频与 7 日边界", async () => {
  const { Database } = await import("bun:sqlite");
  const sql = new Database(":memory:");
  sql.exec(await Bun.file("cloudflare/rum-schema.sql").text());
  let allowed = true;
  const env = {
    ORIGIN_BASE_URL: "https://origin.invalid", EDGE_PROXY_SECRET: "fixture",
    PUBLIC_ENTRY_LIMIT: { limit: async ({ key }: { key: string }) => ({ success: allowed && key === "rum:workspace_end" }) },
    RUM_D1: { prepare: (s: string) => ({ bind: (...v: (number | string)[]) => ({ run: async () => sql.prepare(s).run(...v) }) }) },
  } as unknown as Env;
  const endpoint = "https://l.maplayer.top/api/rum/workspace-end";
  const event = { route: "startup", reason: "deadline", phase: "before_headers", wait: "ge14" };
  const send = (body: unknown = event, headers: Record<string, string> = {}, raw?: string) => edge.fetch(new Request(endpoint, {
    method: "POST", headers: { "content-type": "text/plain", origin: "https://l.maplayer.top", ...headers }, body: raw ?? JSON.stringify(body),
  }), env);
  try {
    expect((await send()).status).toBe(204);
    expect((await send(event, { origin: "null", "sec-fetch-site": "same-origin" })).status).toBe(204);
    expect((await send(event, { origin: "null" })).status).toBe(403);
    expect((await send(event, { origin: "https://elsewhere.invalid" })).status).toBe(403);
    expect((await send(event, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await send(event, { authorization: "Bearer fake" })).status).toBe(403);
    expect((await send(event, { cookie: "synthetic" })).status).toBe(403);
    expect((await send(event, { "sec-gpc": "1" })).status).toBe(204);
    expect((await send(event, { dnt: "1" })).status).toBe(204);
    expect((await send({ ...event, url: "unused" })).status).toBe(422);
    expect((await send({ ...event, reason: "unregistered" })).status).toBe(422);
    expect((await send(event, {}, "x".repeat(161))).status).toBe(413);
    allowed = false;
    expect((await send()).status).toBe(429);
    const n = sql.query("SELECT route,reason,phase,wait_band,n FROM workspace_request_ends").all();
    expect(n).toEqual([{ route: "startup", reason: "deadline", phase: "before_headers", wait_band: "ge14", n: 2 }]);
    const day = Math.floor(Date.now() / 86400000);
    sql.prepare("INSERT INTO workspace_request_ends VALUES(?, 'list','unknown','before_headers','lt1','missing','missing',1)").run(day - 7);
    sql.prepare("DELETE FROM workspace_request_ends WHERE day < ?").run(day - 6);
    expect(sql.query("SELECT sum(n) AS n FROM workspace_request_ends").get()).toEqual({ n: 2 });
  } finally { sql.close(); }
});

test("上下游未完成/上游慢也留 entered/forward；共享采样、非阻塞 waitUntil、限频隐私和截止", async () => {
  const { sampleWorkspaceForward, FORWARD_SAMPLE_START: t, FORWARD_SAMPLE_END: cutoff } = await import("./workspace-forward-stages");
  const { Database } = await import("bun:sqlite"); const db = new Database(":memory:");
  db.exec(await Bun.file("cloudflare/rum-schema.sql").text());
  let admit!: (x: {success:boolean}) => void, limitCalls=0;
  const env = { RUM_D1: { prepare: (s:string) => ({ bind: (...v:(number|string)[]) => ({ run: async()=>db.prepare(s).run(...v) }) }) },
    PUBLIC_ENTRY_LIMIT: { limit: ({key}:{key:string}) => { if(key!=="rum:workspace_forward_stage") throw Error(); limitCalls++; return new Promise(resolve=>{admit=resolve;}); } } } as unknown as Env;
  const tasks:Promise<unknown>[]=[]; const ctx={waitUntil(p:Promise<unknown>){tasks.push(p);}};
  const read=()=>db.query("SELECT stage,band,n FROM workspace_forward_stages ORDER BY stage").all();
  try {
    expect(sampleWorkspaceForward("startup",env,ctx,t-1,()=>0)).toBeUndefined();
    expect(sampleWorkspaceForward("startup",env,ctx,cutoff,()=>0)).toBeUndefined();
    expect(sampleWorkspaceForward("startup",env,ctx,t,()=>.25)).toBeUndefined();
    const s=sampleWorkspaceForward("startup",env,ctx,t,()=>0)!;
    s.forward(t+350); s.forward(t+457); // 模拟浏览器/上游断开，没有响应头。限频未返回时转发也不被阻塞。
    expect(tasks.length).toBe(2); expect(read()).toEqual([]); await Promise.resolve(); expect(limitCalls).toBe(1);
    admit({success:true}); await Promise.all(tasks); expect(read()).toEqual([{stage:"entered",band:"point",n:1},{stage:"upstream_fetch_called",band:"le500ms",n:1}]);
    s.finish("upstream_headers",t+16350); s.finish("upstream_failed",t+18000); await Promise.all(tasks);
    expect(read().at(-1)).toEqual({stage:"upstream_headers",band:"gt15s",n:1});
    const denied=sampleWorkspaceForward("switch",env,ctx,t,()=>0)!; denied.forward(t); denied.finish("upstream_failed",t+32); await Promise.resolve();admit({success:false}); await Promise.all(tasks);
    expect(read().length).toBe(3); expect(sampleWorkspaceForward("list",env,ctx,t,()=>0)).toBeUndefined();
  } finally { db.close(); }
});
