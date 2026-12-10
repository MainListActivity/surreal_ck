import { describe, expect, test } from "bun:test";
import worker from "./edge-proxy";

// 假 D1：捕获写入，验证端点端到端行为（strict 校验、指纹、隐私字段）。
function fakeD1() {
  const inserts: unknown[][] = [];
  return {
    inserts,
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            run: async () => {
              inserts.push([sql, ...values]);
              return { meta: { changes: 1 } };
            },
            all: async () => ({ results: [] }),
          };
        },
      };
    },
    batch: async () => undefined,
  };
}

function envBase(d1: ReturnType<typeof fakeD1>) {
  return {
    ORIGIN_BASE_URL: "https://data.maplayer.top",
    EDGE_PROXY_SECRET: "test-secret",
    PUBLIC_ENTRY_LIMIT: { limit: async () => ({ success: true }) },
    PUBLIC_MEETING_LIMIT: { limit: async () => ({ success: true }) },
    RUM_D1: d1,
  };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://l.maplayer.top/api/rum/error", {
    method: "POST",
    headers: { "content-type": "text/plain", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("edge /api/rum/error", () => {
  test("合成流量 UA 标记：syn=1 入库，普通 UA syn=0", async () => {
    const d1 = fakeD1();
    const env = envBase(d1) as never;
    const body = { v: 1, k: "error", msg: "boom", p: "/app", l: "zh" };
    await worker.fetch(post(body, { "user-agent": "Mozilla/5.0 SckSynth/1" }), env);
    await worker.fetch(post(body, { "user-agent": "Mozilla/5.0" }), env);
    expect(d1.inserts.length).toBe(2);
    expect((d1.inserts[0] as unknown[]).at(-1)).toBe(1);
    expect((d1.inserts[1] as unknown[]).at(-1)).toBe(0);
  });

  test("合法 beacon 入库：指纹为 24 位 hex，无标识字段", async () => {
    const d1 = fakeD1();
    const res = await worker.fetch(post({ v: 1, k: "error", msg: "boom", p: "/app", l: "zh", fr: "assets/a.js:1:2", r: "abc1234" }), envBase(d1) as never);
    expect(res.status).toBe(204);
    expect(d1.inserts.length).toBe(1);
    const row = d1.inserts[0] as unknown[];
    const fp = row[2] as string;
    expect(fp).toMatch(/^[0-9a-f]{24}$/);
    expect(JSON.stringify(row)).not.toContain("cookie");
  });

  test("多余字段 422、非法 kind 422、超大 413、坏 JSON 400", async () => {
    const d1 = fakeD1();
    const env = envBase(d1) as never;
    expect((await worker.fetch(post({ v: 1, k: "error", msg: "x", p: "/a", l: "zh", user: "evil" }), env)).status).toBe(422);
    expect((await worker.fetch(post({ v: 1, k: "nope", msg: "x", p: "/a", l: "zh" }), env)).status).toBe(422);
    expect((await worker.fetch(post("x".repeat(3000)), env)).status).toBe(413);
    expect((await worker.fetch(post("not-json"), env)).status).toBe(400);
    expect(d1.inserts.length).toBe(0);
  });

  test("DNT/GPC 与无 D1 绑定时静默 204 丢弃", async () => {
    const d1 = fakeD1();
    const env = envBase(d1) as never;
    const beacon = { v: 1, k: "error", msg: "x", p: "/a", l: "zh" };
    expect((await worker.fetch(post(beacon, { dnt: "1" }), env)).status).toBe(204);
    expect((await worker.fetch(post(beacon, { "sec-gpc": "1" }), env)).status).toBe(204);
    const noD1 = { ...envBase(d1), RUM_D1: undefined } as never;
    expect((await worker.fetch(post(beacon), noD1)).status).toBe(204);
    expect(d1.inserts.length).toBe(0);
  });

  test("GET 405、OPTIONS 204 且带 CORS", async () => {
    const d1 = fakeD1();
    const env = envBase(d1) as never;
    expect((await worker.fetch(new Request("https://l.maplayer.top/api/rum/error"), env)).status).toBe(405);
    const opt = await worker.fetch(new Request("https://l.maplayer.top/api/rum/error", { method: "OPTIONS", headers: { origin: "https://l.maplayer.top" } }), env);
    expect(opt.status).toBe(204);
    expect(opt.headers.get("access-control-allow-origin")).toBe("https://l.maplayer.top");
  });

  test("脱敏边界：服务端不再二次改写——客户端脱敏文本原样入库", async () => {
    const d1 = fakeD1();
    const env = envBase(d1) as never;
    // 客户端已脱敏的文本（含 [email] 占位）原样入库；服务端不做还原也不做二次 scrub
    await worker.fetch(post({ v: 1, k: "error", msg: "user [email] failed", p: "/a", l: "zh" }), env);
    const row = d1.inserts[0] as unknown[];
    expect(row[4]).toBe("user [email] failed");
  });
});
