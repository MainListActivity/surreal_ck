import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import type { NormalizedCspReport } from "../security/csp-report";
import type { CspReportAggregateStore, CspReportAggregateView, CspReportStoreResult } from "../security/csp-report-store";
import { createCspReportOpsRoutes, createCspReportRoutes } from "./csp-report";

class MemoryStore implements CspReportAggregateStore {
  readonly reports: NormalizedCspReport[] = [];
  result: CspReportStoreResult = "stored";
  rows: CspReportAggregateView[] = [];

  async increment(report: NormalizedCspReport): Promise<CspReportStoreResult> {
    if (this.result === "stored") this.reports.push(report);
    return this.result;
  }

  async list(): Promise<CspReportAggregateView[]> {
    return this.rows;
  }
}

function withErrors(routes: Hono<AppBindings>) {
  return new Hono<AppBindings>().route("/", routes).onError(handleError);
}

const legacyBody = {
  "csp-report": {
    "document-uri": "https://l.maplayer.top/app?token=secret",
    "violated-directive": "script-src-elem",
    "blocked-uri": "inline",
    sample: "alert('secret')",
  },
};

function post(body: unknown, init: { contentType?: string; origin?: string } = {}) {
  return new Request("http://localhost/api/public/csp-report", {
    method: "POST",
    headers: {
      "content-type": init.contentType ?? "application/csp-report",
      ...(init.origin ? { origin: init.origin } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/public/csp-report", () => {
  test("接受 report-uri，裁剪查询串/sample 后聚合", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top", "www.maplayer.top"] }));
    const response = await app.request(post(legacyBody, { origin: "https://l.maplayer.top" }));
    expect(response.status).toBe(204);
    expect(store.reports).toEqual([{ sourceHost: "l.maplayer.top", directive: "script-src-elem", blockedUri: "inline" }]);
  });

  test("接受 report-to application/reports+json 批式数组", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["www.maplayer.top"] }));
    const response = await app.request(post([
      {
        type: "csp-violation",
        url: "https://www.maplayer.top/zh/?campaign=secret",
        body: {
          documentURL: "https://www.maplayer.top/zh/?campaign=secret",
          effectiveDirective: "script-src-elem",
          blockedURL: "https://cdn.example.net/app.js?token=secret",
        },
      },
    ], { contentType: "application/reports+json", origin: "https://www.maplayer.top" }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://www.maplayer.top");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    expect(store.reports).toEqual([{ sourceHost: "www.maplayer.top", directive: "script-src-elem", blockedUri: "https://cdn.example.net" }]);
  });

  test("report-to CORS preflight 只精确放行本站且不携带凭据", async () => {
    const app = withErrors(createCspReportRoutes({ store: new MemoryStore(), allowedHosts: ["l.maplayer.top", "www.maplayer.top"] }));
    const preflight = await app.request("http://localhost/api/public/csp-report", {
      method: "OPTIONS",
      headers: {
        origin: "https://www.maplayer.top",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://www.maplayer.top");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Content-Type");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

    const foreign = await app.request("http://localhost/api/public/csp-report", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("异站 Origin 或异站文档 host 拒绝且不写入", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top"] }));
    expect((await app.request(post(legacyBody, { origin: "https://evil.example" }))).status).toBe(403);
    const foreignDocument = structuredClone(legacyBody);
    foreignDocument["csp-report"]["document-uri"] = "https://evil.example/";
    expect((await app.request(post(foreignDocument))).status).toBe(403);
    expect(store.reports).toEqual([]);
  });

  test("Origin 与文档 host 不一致时拒绝", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top", "www.maplayer.top"] }));
    expect((await app.request(post(legacyBody, { origin: "https://www.maplayer.top" }))).status).toBe(403);
    expect(store.reports).toEqual([]);
  });

  test("错误 content-type 与无效报告分别拒绝", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top"] }));
    expect((await app.request(post(legacyBody, { contentType: "application/json" }))).status).toBe(415);
    expect((await app.request(post({ hello: "world" }))).status).toBe(400);
    expect(store.reports).toEqual([]);
  });

  test("超过 16KiB 的请求体拒绝", async () => {
    const store = new MemoryStore();
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top"] }));
    const response = await app.request(post(`${JSON.stringify(legacyBody)}${" ".repeat(17 * 1024)}`));
    expect(response.status).toBe(413);

    const oversized = `${JSON.stringify(legacyBody)}${" ".repeat(17 * 1024)}`;
    const withLength = await app.request(new Request("http://localhost/api/public/csp-report", {
      method: "POST",
      headers: {
        "content-type": "application/csp-report",
        "content-length": String(new TextEncoder().encode(oversized).byteLength),
      },
      body: oversized,
    }));
    expect(withLength.status).toBe(413);
    expect(store.reports).toEqual([]);
  });

  test("聚合容量满时返回 429", async () => {
    const store = new MemoryStore();
    store.result = "at-cap";
    const app = withErrors(createCspReportRoutes({ store, allowedHosts: ["l.maplayer.top"] }));
    expect((await app.request(post(legacyBody))).status).toBe(429);
  });
});

describe("GET /api/ops/csp-report-summary", () => {
  const allowOperator = (): MiddlewareHandler<AppBindings> => async (_c, next) => next();

  test("返回只读聚合视图与保留上限元数据", async () => {
    const store = new MemoryStore();
    store.rows = [{
      host: "l.maplayer.top",
      directive: "script-src-elem",
      blockedUri: "inline",
      count: 3,
      firstSeenAt: "2026-12-07T00:00:00.000Z",
      lastSeenAt: "2026-12-07T01:00:00.000Z",
    }];
    const app = withErrors(createCspReportOpsRoutes({ store, requireOperator: allowOperator }));
    const response = await app.request("http://localhost/api/ops/csp-report-summary?limit=10");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      retentionDays: number;
      maxRows: number;
      totalCount: number;
      rows: CspReportAggregateView[];
    };
    expect(body.retentionDays).toBe(14);
    expect(body.maxRows).toBe(1000);
    expect(body.totalCount).toBe(3);
    expect(body.rows).toEqual(store.rows);
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  test("非法 limit 与未知查询参数拒绝", async () => {
    const app = withErrors(createCspReportOpsRoutes({ store: new MemoryStore(), requireOperator: allowOperator }));
    expect((await app.request("http://localhost/api/ops/csp-report-summary?limit=0")).status).toBe(422);
    expect((await app.request("http://localhost/api/ops/csp-report-summary?limit=501")).status).toBe(422);
    expect((await app.request("http://localhost/api/ops/csp-report-summary?host=x")).status).toBe(422);
  });
});
