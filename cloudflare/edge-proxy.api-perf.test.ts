import { describe, expect, test } from "bun:test";
import { decidePerfAlertActions, detectApiPerfRegression, histogramPercentile, longRequestRoute } from "./edge-proxy";

const BOUNDS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function bucketOf(latency: number): number {
  for (let i = 0; i < BOUNDS.length; i++) if (latency <= (BOUNDS[i] as number)) return i;
  return BOUNDS.length;
}

function agg(route: string, latencies: number[], opts: { e5?: number; release: string }) {
  const buckets = Array.from({ length: 11 }, () => 0);
  for (const l of latencies) buckets[bucketOf(l)] = (buckets[bucketOf(l)] ?? 0) + 1;
  const e5 = opts.e5 ?? 0;
  return {
    route, release: opts.release,
    count: latencies.length + e5, err4xx: 0, err5xx: e5,
    buckets: (() => { const b = [...buckets]; b[bucketOf(100)] = (b[bucketOf(100)] ?? 0) + e5; return b; })(),
  };
}

describe("histogramPercentile", () => {
  test("取首个累计达标的桶上界", () => {
    expect(histogramPercentile([0, 0, 8, 2, 0, 0, 0, 0, 0, 0, 0], 10, 50)).toBe(50);
    expect(histogramPercentile([0, 0, 8, 2, 0, 0, 0, 0, 0, 0, 0], 10, 95)).toBe(100);
  });
});

describe("detectApiPerfRegression（聚合同径）", () => {
  test("p95 超 2× 且绝对值超 500ms 才告警", () => {
    const baseline = [agg("/api/a", Array(10).fill(300) as number[], { release: "old" })];
    const current = [agg("/api/a", Array(10).fill(1200) as number[], { release: "new" })];
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.length).toBe(1);
    expect(out[0]?.kind).toBe("p95");
    expect(out[0]?.current.p95).toBe(2500);
    expect(out[0]?.baseline.p95).toBe(500);
  });
  test("p95 超 2× 但绝对值未超 500ms 不告警", () => {
    const out = detectApiPerfRegression(
      [agg("/api/a", Array(10).fill(200) as number[], { release: "new" })],
      [agg("/api/a", Array(10).fill(90) as number[], { release: "old" })], "new");
    expect(out.length).toBe(0);
  });
  test("样本不足不告警", () => {
    const out = detectApiPerfRegression(
      [agg("/api/a", Array(3).fill(900) as number[], { release: "new" })],
      [agg("/api/a", Array(10).fill(100) as number[], { release: "old" })], "new");
    expect(out.length).toBe(0);
  });
  test("5xx 率超阈值且基线低告警", () => {
    const current = [agg("/api/b", Array(8).fill(100) as number[], { release: "new", e5: 4 })];
    const baseline = [agg("/api/b", Array(12).fill(100) as number[], { release: "old" })];
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.some(r => r.kind === "5xx")).toBe(true);
  });
  test("基线 5xx 率本身高时不重复告警", () => {
    const cur = [agg("/api/b", Array(6).fill(100) as number[], { release: "new", e5: 6 })];
    const base = [agg("/api/b", Array(6).fill(100) as number[], { release: "old", e5: 6 })];
    const out = detectApiPerfRegression(cur, base, "new");
    expect(out.some(r => r.kind === "5xx")).toBe(false);
  });
  test("跨多行分钟聚合合并计数", () => {
    const current = [
      agg("/api/a", Array(5).fill(1200) as number[], { release: "new" }),
      agg("/api/a", Array(5).fill(1200) as number[], { release: "new" }),
    ];
    const baseline = [agg("/api/a", Array(10).fill(300) as number[], { release: "old" })];
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.length).toBe(1);
    expect(out[0]?.current.count).toBe(10);
  });
  test("无回归时为空", () => {
    const out = detectApiPerfRegression(
      [agg("/api/a", Array(10).fill(300) as number[], { release: "new" })],
      [agg("/api/a", Array(10).fill(300) as number[], { release: "old" })], "new");
    expect(out.length).toBe(0);
  });
});

describe("decidePerfAlertActions（二次确认）", () => {
  test("首轮命中只登记不发", () => {
    const d = decidePerfAlertActions(["fp1"], new Map(), 1000, 2000);
    expect(d.fire).toEqual([]);
    expect(d.upsert).toEqual([{ fp: "fp1", windowEnd: 2000 }]);
    expect(d.reset).toEqual([]);
  });
  test("次轮且窗口严格不重叠才发", () => {
    // pending.window_end=900 <= windowStart=1000：两轮数据无重叠——确认发出
    const d = decidePerfAlertActions(["fp1"], new Map([["fp1", 900]]), 1000, 2000);
    expect(d.fire).toEqual(["fp1"]);
    expect(d.upsert).toEqual([]);
    expect(d.reset).toEqual(["fp1"]);  // 发出后 pending 清除
  });
  test("次轮但窗口重叠不确认（时钟抖动保护）", () => {
    const d = decidePerfAlertActions(["fp1"], new Map([["fp1", 1500]]), 1000, 2000);
    expect(d.fire).toEqual([]);
    expect(d.upsert).toEqual([{ fp: "fp1", windowEnd: 2000 }]);
  });
  test("本轮未命中的 pending 清除重新计轮", () => {
    const d = decidePerfAlertActions([], new Map([["fp1", 900]]), 1000, 2000);
    expect(d.fire).toEqual([]);
    expect(d.reset).toEqual(["fp1"]);
  });
  test("维护毛刺场景：首轮污染登记，次轮毛刺消失被清除——告警不发", () => {
    // 第一轮：毛刺在窗内命中 → 只登记
    const r1 = decidePerfAlertActions(["fp1"], new Map(), 0, 720000);
    expect(r1.fire).toEqual([]);
    // 第二轮：毛刺已过，无命中 → pending 清除，告警从未发出
    const r2 = decidePerfAlertActions([], new Map([["fp1", 720000]]), 900000, 1620000);
    expect(r2.fire).toEqual([]);
    expect(r2.reset).toEqual(["fp1"]);
  });
  test("真回归场景：两轮连续命中即发出", () => {
    const r1 = decidePerfAlertActions(["fp1"], new Map(), 0, 720000);
    expect(r1.fire).toEqual([]);
    const r2 = decidePerfAlertActions(["fp1"], new Map([["fp1", 720000]]), 900000, 1620000);
    expect(r2.fire).toEqual(["fp1"]);
  });
});

describe("longRequestRoute（长请求路由判定）", () => {
  test("MCP 精确路径与子路径豁免 p95", () => {
    expect(longRequestRoute("/api/ops/mcp")).toBe(true);
    expect(longRequestRoute("/api/ops/mcp/messages")).toBe(true);
  });
  test("普通 API 路由不算长请求", () => {
    expect(longRequestRoute("/api/auth/token")).toBe(false);
    expect(longRequestRoute("/api/ops/runtime-version")).toBe(false);
  });
});
