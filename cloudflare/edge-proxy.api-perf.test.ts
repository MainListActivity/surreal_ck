import { describe, expect, test } from "bun:test";
import { detectApiPerfRegression, histogramPercentile } from "./edge-proxy";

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
