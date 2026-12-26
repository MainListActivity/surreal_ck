import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { applyLoginEntryOutcome, applyOutcome, checkLoginEntry, runAvailabilityChecks, runChecksWithConfirmation, shouldRunIdpAvailabilityCheck, shouldRunLoginEntryCheck } from "./probe-worker";
import type { CheckResult, LoginEntryCheckResult, ProbeState } from "./probe-worker";

// 注意：probe-worker.ts 顶层引用 KVNamespace 类型；测试运行前由 tsconfig 的 workers-types 提供。
// 使用纯状态机和隔离网络桩，不触网。

test("真实 app-health 检查：DB 正常、断开、旧 200/down、恢复；连续失败才告警", async () => {
  const original = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
  const now = new Date("2026-12-09T19:45:00Z");
  const healthy = { status: "ok", surrealdb: "up", quotaWorker: { ok: true } };
  const down = { ...healthy, status: "degraded", surrealdb: "down" };
  try {
    Object.assign(globalThis, { WebSocket: class {
      addEventListener(name: string, listener: () => void) { if (name === "open") queueMicrotask(listener); }
      close() {}
    } });
    let incident = state() as unknown as import("./probe-worker").ProbeState;
    for (const [status, payload, ok, open] of [
      [200, healthy, true, false], [503, down, false, false],
      [200, down, false, true], [200, healthy, true, false],
    ] as const) {
      globalThis.fetch = (async (input: string) => new URL(input).pathname === "/health"
        ? Response.json(payload, { status }) : new Response(null, { status: 404 })) as unknown as typeof fetch;
      const report = (await runAvailabilityChecks(now)).filter(item => item.name === "app-health");
      expect(report.map(item => item.ok)).toEqual([ok]);
      if (status === 503) expect(report[0]?.error).toContain("HTTP 503");
      incident = applyOutcome(incident, report, now).state;
      expect(incident.incidentOpen).toBe(open);
    }
  } finally {
    Object.assign(globalThis, original);
  }
});

function results(ok: boolean): CheckResult[] {
  return [{ name: "x", ok, latencyMs: 1 }];
}

function state() {
  return {
    version: 1,
    consecutiveFailures: 0,
    incidentOpen: false,
    incidentStartedAt: null as string | null,
    firstFailureAt: null as string | null,
    lastProbeAt: null,
    contract: { consecutiveFailures: 0, incidentOpen: false, incidentStartedAt: null as string | null, firstFailureAt: null as string | null, lastRunAt: null as string | null },
  };
}

describe("applyOutcome 状态机", () => {
  const now = new Date("2026-12-09T19:45:00Z");

  test("首轮失败不告警，第二轮失败开 incident", () => {
    const s = state();
    const first = applyOutcome(s, results(false), now);
    expect(first.alerts).toHaveLength(0);
    expect(first.state.consecutiveFailures).toBe(1);
    const second = applyOutcome(first.state, results(false), now);
    expect(second.alerts).toHaveLength(1);
    expect(second.alerts[0].key).toBe("production-external-probe:public-surface");
    expect(second.alerts[0].severity).toBe("critical");
    expect(second.alerts[0].source).toBe("surreal-ck-host");
    expect(second.alerts[0].detail).toMatchObject({ environment: "production", consecutiveFailures: 2, threshold: 2 });
    expect(second.state.incidentOpen).toBe(true);
    expect(second.state.incidentStartedAt).toBeTruthy();
  });

  test("incident 已开时持续失败不重复告警", () => {
    const s = state();
    let r = applyOutcome(s, results(false), now);
    r = applyOutcome(r.state, results(false), now);
    const third = applyOutcome(r.state, results(false), now);
    expect(third.alerts).toHaveLength(0);
    expect(third.state.consecutiveFailures).toBe(3);
  });

  test("恢复发恢复通知且只发一次", () => {
    const s = state();
    let r = applyOutcome(s, results(false), now);
    r = applyOutcome(r.state, results(false), now);
    const recovered = applyOutcome(r.state, results(true), now);
    expect(recovered.alerts).toHaveLength(1);
    expect(recovered.alerts[0].key).toMatch(/^production-external-probe:public-surface:recovery:/);
    expect(recovered.alerts[0].severity).toBe("warning");
    expect(recovered.state.incidentOpen).toBe(false);
    expect(recovered.state.incidentStartedAt).toBeNull();
    const still = applyOutcome(recovered.state, results(true), now);
    expect(still.alerts).toHaveLength(0);
  });

  test("无 incident 的健康轮不告警", () => {
    const r = applyOutcome(state(), results(true), now);
    expect(r.alerts).toHaveLength(0);
    expect(r.state.consecutiveFailures).toBe(0);
  });

  test("契约段独立计数、独立 incident key", () => {
    const s = state();
    let r = applyOutcome(s, results(false), now, "production-external-probe:public-contract", "t", "t", "contract");
    r = applyOutcome(r.state, results(false), now, "production-external-probe:public-contract", "t", "t", "contract");
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0].key).toBe("production-external-probe:public-contract");
    expect(r.state.contract.incidentOpen).toBe(true);
    // 可用性段不受影响
    expect(r.state.incidentOpen).toBe(false);
    expect(r.state.consecutiveFailures).toBe(0);
  });

  test("occurred_at 是无毫秒 ISO 格式", () => {
    const s = state();
    let r = applyOutcome(s, results(false), now);
    r = applyOutcome(r.state, results(false), now);
    expect(r.alerts[0].occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  test("incident detail 带 firstFailureAt（首次失败时间）", () => {
    const s = state();
    const t1 = new Date("2026-12-09T19:45:00Z");
    const t2 = new Date("2026-12-09T19:46:00Z");
    let r = applyOutcome(s, results(false), t1);
    expect(r.state.firstFailureAt).toBe(t1.toISOString());
    r = applyOutcome(r.state, results(false), t2);
    expect(r.alerts[0].detail.firstFailureAt).toBe(t1.toISOString());
    // 恢复后清零
    const rec = applyOutcome(r.state, results(true), t2);
    expect(rec.state.firstFailureAt).toBeNull();
  });
});

describe("runChecksWithConfirmation", () => {
  test("健康轮只执行一次且不等待", async () => {
    let runs = 0;
    let waits = 0;
    const rounds = await runChecksWithConfirmation(async () => {
      runs++;
      return results(true);
    }, async () => { waits++; });
    expect(runs).toBe(1);
    expect(waits).toBe(0);
    expect(rounds).toHaveLength(1);
  });

  test("失败轮等待后复核，返回两轮结果", async () => {
    let runs = 0;
    const delays: number[] = [];
    const rounds = await runChecksWithConfirmation(async () => {
      runs++;
      return results(runs === 2);
    }, async ms => { delays.push(ms); }, 123);
    expect(runs).toBe(2);
    expect(delays).toEqual([123]);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.[0]?.ok).toBe(false);
    expect(rounds[1]?.[0]?.ok).toBe(true);
  });
});

describe("checkWss 子协议", () => {
  test("握手带上 cbor 子协议（fork 对无协议升级连打三条 deprecation warn）", async () => {
    const { checkWss } = await import("./probe-worker");
    const seen: unknown[][] = [];
    class MockWebSocket {
      constructor(...args: unknown[]) {
        seen.push(args);
        setTimeout(() => {
          for (const [name, fn] of this.listeners) if (name === "open") fn();
        }, 0);
      }
      listeners: [string, () => void][] = [];
      addEventListener(name: string, fn: () => void) {
        this.listeners.push([name, fn]);
      }
      close() {}
      accept() {}
    }
    const original = globalThis.WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = MockWebSocket;
    try {
      const result = await checkWss("wss://data.maplayer.top/rpc");
      expect(result.ok).toBe(true);
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = original;
    }
    expect(seen.length).toBe(1);
    expect(seen[0]?.[0]).toBe("wss://data.maplayer.top/rpc");
    expect(seen[0]?.[1]).toBe("cbor");
  });
});

describe("probe worker 部署入口", () => {
  test("workers.dev 公网入口关闭，只保留 cron", async () => {
    const text = await Bun.file("cloudflare/wrangler.probe.template.jsonc").text();
    expect(text).toContain('"workers_dev": false');
    expect(text).toContain('"preview_urls": false');
  });
});

describe("Workers 请求日用量预算巡检", () => {
  const now = new Date("2026-12-14T08:05:00Z");
  const today = "2026-12-14";
  const env = {} as import("./probe-worker").Env;

  function probeState(): import("./probe-worker").ProbeState {
    return state() as unknown as import("./probe-worker").ProbeState;
  }

  function usage(requests: number, byScript: Record<string, number> = { "sck-production-probe": requests }): import("./probe-worker").WorkersBudgetUsage {
    return { date: today, requests, byScript, ok: true };
  }

  test("50% 阈值产生 warning，detail 只含白名单字段与前 5 脚本", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const sent: unknown[] = [];
    await checkWorkersRequestBudget(env, st, now, {
      query: async () => usage(50_000, { a: 30_000, b: 20_000 }),
      send: async (_env, alert) => { sent.push(alert); },
    });
    expect(sent).toHaveLength(1);
    const alert = sent[0] as { key: string; severity: string; detail: Record<string, unknown> };
    expect(alert.key).toBe(`production-external-probe:workers-requests-budget:${today}:warning`);
    expect(alert.severity).toBe("warning");
    expect(Object.keys(alert.detail).sort()).toEqual([
      "criticalPercent", "dailyLimit", "date", "environment", "percent", "requests", "topScripts", "warningPercent",
    ].sort());
    expect(alert.detail.topScripts).toEqual({ a: 30_000, b: 20_000 });
  });

  test("首次观测已到 85% 只发 critical，不倒补 warning", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const sent: Array<{ key: string; severity: string }> = [];
    await checkWorkersRequestBudget(env, st, now, {
      query: async () => usage(85_000),
      send: async (_env, alert) => { sent.push(alert); },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].severity).toBe("critical");
    expect(sent[0].key).toBe(`production-external-probe:workers-requests-budget:${today}:critical`);
    expect(st.workersBudget?.warning).toBeUndefined();
  });

  test("同一级别同一 UTC 日只发一次；跨日允许新 bucket", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const sent: string[] = [];
    const deps = {
      query: async () => usage(50_000),
      send: async (_env: typeof env, alert: { key: string }) => { sent.push(alert.key); },
    };
    await checkWorkersRequestBudget(env, st, now, deps);
    await checkWorkersRequestBudget(env, st, new Date("2026-12-14T08:10:00Z"), deps);
    expect(sent).toHaveLength(1);
    const depsNextDay = {
      query: async () => ({ date: "2026-12-15", requests: 50_000, byScript: {}, ok: true }),
      send: deps.send,
    };
    await checkWorkersRequestBudget(env, st, new Date("2026-12-15T00:05:00Z"), depsNextDay);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe("production-external-probe:workers-requests-budget:2026-12-15:warning");
  });

  test("低阈值演练 key 带阈值后缀，恢复正式阈值后不会抑制正式告警", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const drillEnv = {
      WORKERS_BUDGET_WARNING_RATIO: "0.01",
      WORKERS_BUDGET_CRITICAL_RATIO: "0.02",
    } as import("./probe-worker").Env;
    const sent: string[] = [];
    const send = async (_env: typeof env, alert: { key: string }) => { sent.push(alert.key); };
    await checkWorkersRequestBudget(drillEnv, st, now, { query: async () => usage(3_000), send });
    expect(sent).toEqual([`production-external-probe:workers-requests-budget:${today}:critical:2`]);
    await checkWorkersRequestBudget(env, st, new Date("2026-12-14T08:10:00Z"), { query: async () => usage(85_000), send });
    expect(sent[1]).toBe(`production-external-probe:workers-requests-budget:${today}:critical`);
  });

  test("出口失败下一轮用同一幂等 key 重发，成功后不再发", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const sent: string[] = [];
    let fail = true;
    const deps = {
      query: async () => usage(50_000),
      send: async (_env: typeof env, alert: { key: string }) => {
        if (fail) throw new Error("egress down");
        sent.push(alert.key);
      },
    };
    await checkWorkersRequestBudget(env, st, now, deps);
    expect(sent).toHaveLength(0);
    expect(st.workersBudget?.warning?.delivered).toBe(false);
    fail = false;
    await checkWorkersRequestBudget(env, st, new Date("2026-12-14T08:10:00Z"), deps);
    await checkWorkersRequestBudget(env, st, new Date("2026-12-14T08:15:00Z"), deps);
    expect(sent).toEqual([`production-external-probe:workers-requests-budget:${today}:warning`]);
  });

  test("查询失败产生同一 UTC 日一条自身告警，detail 不含 token/account", async () => {
    const { checkWorkersRequestBudget } = await import("./probe-worker");
    const st = probeState();
    const sent: Array<{ key: string; severity: string; detail: Record<string, unknown> }> = [];
    const deps = {
      query: async () => ({ date: today, requests: -1, ok: false, error: "graphql: permission denied" }),
      send: async (_env: typeof env, alert: { key: string; severity: string; detail: Record<string, unknown> }) => { sent.push(alert); },
    };
    await checkWorkersRequestBudget(env, st, now, deps);
    await checkWorkersRequestBudget(env, st, new Date("2026-12-14T08:10:00Z"), deps);
    expect(sent).toHaveLength(1);
    expect(sent[0].key).toBe(`production-external-probe:workers-requests-budget:query-failure:${today}`);
    expect(sent[0].severity).toBe("warning");
    expect(Object.keys(sent[0].detail).sort()).toEqual(["date", "environment", "error"]);
    expect(JSON.stringify(sent[0].detail)).not.toContain("CF_ANALYTICS_TOKEN");
    expect(JSON.stringify(sent[0].detail)).not.toContain("CF_ACCOUNT_ID");
  });

  test("GraphQL 响应按 scriptName 聚合并且 detail 只保留前 5", async () => {
    const { queryWorkersRequests } = await import("./probe-worker");
    const originalFetch = globalThis.fetch;
    const rows = [
      ["one", 9], ["two", 8], ["three", 7], ["four", 6], ["five", 5], ["six", 4], ["one", 1],
    ].map(([scriptName, requests]) => ({ dimensions: { scriptName }, sum: { requests } }));
    globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string };
      expect(body.query).toContain("workersInvocationsAdaptive");
      expect(String(input)).toBe("https://api.cloudflare.com/client/v4/graphql");
      return new Response(JSON.stringify({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } }), { status: 200 });
    };
    try {
      const result = await queryWorkersRequests({
        CF_ACCOUNT_ID: "account-fixture",
        CF_ANALYTICS_TOKEN: "token-fixture",
      } as import("./probe-worker").Env, today, now);
      expect(result.ok).toBe(true);
      expect(result.requests).toBe(40);
      expect(result.byScript).toEqual({ one: 10, two: 8, three: 7, four: 6, five: 5 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("IdP availability cadence", () => {
  test("每 15 分钟只在整刻点运行，降低公开元数据入站请求", () => {
    expect(shouldRunIdpAvailabilityCheck(new Date("2026-12-14T15:00:00Z"))).toBe(true);
    expect(shouldRunIdpAvailabilityCheck(new Date("2026-12-14T15:15:00Z"))).toBe(true);
    expect(shouldRunIdpAvailabilityCheck(new Date("2026-12-14T15:05:00Z"))).toBe(false);
    expect(shouldRunIdpAvailabilityCheck(new Date("2026-12-14T15:10:00Z"))).toBe(false);
  });
});

describe("security-scan 36 小时新鲜度看门狗", () => {
  const now = new Date("2026-12-15T08:00:00Z");

  function githubResponse(runs: Array<{ updated_at?: string; created_at?: string }>, status = 200): Response {
    return new Response(JSON.stringify({ workflow_runs: runs }), { status });
  }

  test("2 小时内有 success 时通过", async () => {
    const { checkSecurityScanFreshness } = await import("./probe-worker");
    const seen: string[] = [];
    const result = await checkSecurityScanFreshness("MainListActivity/surreal_ck", now, async (input) => {
      seen.push(String(input));
      return githubResponse([{ updated_at: "2026-12-15T06:00:00Z" }]);
    });
    expect(result.name).toBe("security-scan-freshness-surreal_ck");
    expect(result.ok).toBe(true);
    expect(seen[0]).toBe("https://api.github.com/repos/MainListActivity/surreal_ck/actions/workflows/security-scan.yml/runs?status=success&per_page=1");
  });

  test("37 小时无 success 判 stale", async () => {
    const { checkSecurityScanFreshness } = await import("./probe-worker");
    const result = await checkSecurityScanFreshness("MainListActivity/ma_hono", now, async () =>
      githubResponse([{ updated_at: "2026-12-13T19:00:00Z" }]));
    expect(result.ok).toBe(false);
    expect(result.error).toBe("security-scan success stale");
  });

  test("没有 success run 或 API 失败均 fail-closed", async () => {
    const { checkSecurityScanFreshness } = await import("./probe-worker");
    expect((await checkSecurityScanFreshness("MainListActivity/ma_hono", now, async () => githubResponse([]))).ok).toBe(false);
    const apiFailure = await checkSecurityScanFreshness("MainListActivity/ma_hono", now, async () => githubResponse([], 403));
    expect(apiFailure.ok).toBe(false);
    expect(apiFailure.error).toContain("GitHub API HTTP 403");
  });

  test("查询失败独立告警，不误报过期，也不提前恢复过期事件", async () => {
    const { applyScanObservation } = await import("./probe-worker");
    const section = { lastRunAt: null, consecutiveFailures: 0, incidentOpen: false, incidentStartedAt: null,
      firstFailureAt: null, incidentAlert: null, incidentAlertDelivered: false, pendingRecoveryAlert: null };
    const observe = (error?: string) => applyScanObservation(section, { name: "scan", latencyMs: 1, ok: !error, error }, now, "ma_hono");
    const outage = "GitHub API HTTP 403";
    expect(observe(outage)).toHaveLength(0);
    expect(observe(outage).map(a => a.key)).toEqual(["security-scan-lookup:ma_hono"]);
    expect(section.consecutiveFailures).toBe(0);
    expect(observe("security-scan success stale").map(a => a.key)).toEqual([expect.stringMatching(/^security-scan-lookup:ma_hono:recovery:/)]);
    expect(observe("security-scan success stale").map(a => a.key)).toEqual(["security-scan-freshness:ma_hono"]);
    expect(observe(outage)).toHaveLength(0);
    expect(section.incidentOpen).toBe(true);
    expect(observe().map(a => a.key)).toEqual([expect.stringMatching(/^security-scan-freshness:ma_hono:recovery:/)]);
  });

  test("单仓 incident key 独立且连续复核后告警", async () => {
    const { applySectionOutcome } = await import("./probe-worker");
    const section = {
      consecutiveFailures: 0,
      incidentOpen: false,
      incidentStartedAt: null,
      firstFailureAt: null,
      incidentAlert: null,
      incidentAlertDelivered: false,
      pendingRecoveryAlert: null,
    };
    const failure = [{ name: "security-scan-freshness-ma_hono", ok: false, latencyMs: 1, error: "security-scan success stale" }];
    expect(applySectionOutcome(section, failure, now, "security-scan-freshness:ma_hono", "t", "r")).toHaveLength(0);
    const alerts = applySectionOutcome(section, failure, now, "security-scan-freshness:ma_hono", "t", "r");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.key).toBe("security-scan-freshness:ma_hono");
    expect(alerts[0]?.detail).toMatchObject({ failures: 1, threshold: 2 });
  });
});

describe("匿名登录入口独立拨测", () => {
  const ray = "0123456789abcdef-SJC";
  const document = '<html><div id="app"></div><script src="/assets/main-test.js"></script></html>';

  test("D1 schema 可重复应用；登录诊断与既有状态/历史隔离", async () => {
    const sql = await Bun.file(new URL("./probe-schema.sql", import.meta.url)).text();
    const d1 = new Database(":memory:");
    try {
      d1.exec(sql);
      d1.exec("INSERT INTO probe_runs (ts, ok, failures, contract_run, alerts_sent) VALUES (1, 1, 0, 0, '[]')");
      d1.exec(sql);
      d1.run("INSERT INTO probe_login_checks (ts, kind, status, cf_ray, latency_ms) VALUES (?, ?, ?, ?, ?)",
        [2, "http_status", 503, ray, 42]);
      expect(d1.query("SELECT kind, status FROM probe_login_checks").get()).toEqual({ kind: "http_status", status: 503 });
      expect(d1.query("SELECT count(*) AS n FROM probe_runs").get()).toEqual({ n: 1 });
      expect(() => d1.run("INSERT INTO probe_login_checks VALUES (3, 'raw_error', 500, NULL, 0)")).toThrow();
    } finally {
      d1.close();
    }
  });

  test("每 10 分钟只查站点静态登录文档，不跟跳转或发送凭据", async () => {
    expect([0, 5, 10, 15, 20, 25, 55].map(min =>
      shouldRunLoginEntryCheck(new Date(Date.UTC(2026, 11, 16, 4, min))))).toEqual([false, true, false, true, false, true, true]);
    const checked = await checkLoginEntry(async (input, init) => {
      expect(input).toBe("https://l.maplayer.top/auth/login");
      expect(init?.credentials).toBe("omit");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).has("cookie")).toBe(false);
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response(document, { headers: { "content-type": "text/html", "cf-ray": ray } });
    });
    expect(checked).toMatchObject({ name: "app-login-entry", ok: true, kind: "ok", status: 200, cfRay: ray });
  });

  test("503、跳转和不合法的 200 HTML 都失败，不持久化正文/跳转位置/伪造 Ray", async () => {
    const status503 = await checkLoginEntry(async () => new Response("SYNTHETIC_PRIVATE_BODY", {
      status: 503, headers: { "cf-ray": ray },
    }));
    expect(status503).toMatchObject({ ok: false, kind: "http_status", status: 503, cfRay: ray });
    expect(JSON.stringify(status503)).not.toContain("SYNTHETIC_PRIVATE_BODY");
    const redirect = await checkLoginEntry(async () => new Response(null, {
      status: 302, headers: { "cf-ray": "SYNTHETIC_INVALID_RAY", location: "https://example.invalid/private" },
    }));
    expect(redirect).toMatchObject({ ok: false, kind: "http_status", status: 302, cfRay: null });
    expect(JSON.stringify(redirect)).not.toContain("SYNTHETIC_INVALID_RAY");
    expect(JSON.stringify(redirect)).not.toContain("private");
    const malformed = await checkLoginEntry(async () => new Response("<html>generic fallback</html>", {
      headers: { "content-type": "text/html" },
    }));
    expect(malformed).toMatchObject({ ok: false, kind: "invalid_document", status: 200 });
  });

  test("仅 CSS、伪挂载点、过大响应不能替代可启动的登录文档", async () => {
    for (const body of [
      '<div id="app"></div><link href="/assets/main.css">',
      '<div data-id="app"></div><script src="/assets/a.js"></script>',
      document + "x".repeat(512 * 1024),
    ]) {
      const checked = await checkLoginEntry(async () => new Response(body, { headers: { "content-type": "text/html" } }));
      expect(checked).toMatchObject({ ok: false, status: 200, kind: "invalid_document" });
    }
  });

  test("网络中断、超时分别归类，且都不泄露原始异常", async () => {
    const failed = await checkLoginEntry(async () => { throw new TypeError("SYNTHETIC_PRIVATE_ERROR"); });
    expect(failed).toMatchObject({ ok: false, kind: "transport", status: null, cfRay: null });
    const timedOut = await checkLoginEntry(async () => { throw new DOMException("SYNTHETIC_PRIVATE_ERROR", "TimeoutError"); });
    expect(timedOut).toMatchObject({ ok: false, kind: "timeout", status: null, cfRay: null });
    expect(JSON.stringify([failed, timedOut])).not.toContain("SYNTHETIC_PRIVATE_ERROR");
  });

  test("复核后才报公司事件；未抽样或其他页面成功不会误报恢复；新故障用新键", async () => {
    const s = Object.assign(state(), { loginEntry: {
      consecutiveFailures: 0, incidentOpen: false, incidentStartedAt: null, firstFailureAt: null,
      incidentAlert: null, incidentAlertDelivered: false, pendingRecoveryAlert: null,
    } }) as unknown as ProbeState;
    let ts = Date.parse("2026-12-16T04:25:00Z");
    const sample = (ok: boolean): LoginEntryCheckResult => ({
      name: "app-login-entry", observedAt: (ts += 15000), latencyMs: 20,
      kind: ok ? "ok" : "http_status", status: ok ? 200 : 503, cfRay: ray, ok,
    });
    expect(applyLoginEntryOutcome(s, [sample(false), sample(true)])).toEqual([]);
    const failed = [sample(false), sample(false)];
    const first = applyLoginEntryOutcome(s, failed);
    expect(first.map(alert => alert.key)).toEqual([`production-external-probe:login-entry:${failed[0]!.observedAt}`]);
    expect(first[0]).toMatchObject({ source: "surreal-ck-host", severity: "critical", detail: { threshold: 2 } });
    expect(JSON.stringify(first)).not.toContain(ray); // Ray remains in the restricted diagnostic surface.
    applyOutcome(s, results(true), new Date(ts));
    expect(applyLoginEntryOutcome(s, [])).toEqual([]);
    expect(s.loginEntry.incidentOpen).toBe(true);
    expect(applyLoginEntryOutcome(s, [sample(false), sample(false)])).toEqual([]);
    const recovered = applyLoginEntryOutcome(s, [sample(true)]);
    expect(recovered.map(alert => alert.key)[0]).toStartWith(first[0]!.key + ":recovery:");
    expect(applyLoginEntryOutcome(s, [sample(true)])).toEqual([]);
    const next = applyLoginEntryOutcome(s, [sample(false), sample(false)]);
    expect(next[0]!.key).not.toBe(first[0]!.key);
  });
});
