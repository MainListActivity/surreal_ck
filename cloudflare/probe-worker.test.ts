import { describe, expect, test } from "bun:test";
import { applyOutcome, runChecksWithConfirmation } from "./probe-worker";
import type { CheckResult } from "./probe-worker";

// 注意：probe-worker.ts 顶层引用 KVNamespace 类型；测试运行前由 tsconfig 的 workers-types 提供。
// 这里只测纯状态机，不触网。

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
