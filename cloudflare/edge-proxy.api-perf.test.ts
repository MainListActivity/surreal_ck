import { describe, expect, test } from "bun:test";
import { detectApiPerfRegression } from "./edge-proxy";

function rows(route: string, n: number, latency: number, status: number, release: string) {
  return Array.from({ length: n }, () => ({ route, status, latency_ms: latency, release }));
}

describe("detectApiPerfRegression", () => {
  test("p95 超 2× 且绝对值超 500ms 才告警", () => {
    const baseline = rows("/api/a", 10, 300, 200, "old");
    const current = rows("/api/a", 10, 700, 200, "new");
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.length).toBe(1);
    expect(out[0]?.kind).toBe("p95");
    expect(out[0]?.current.p95).toBe(700);
    expect(out[0]?.baseline.p95).toBe(300);
  });
  test("p95 超 2× 但绝对值未超 500ms 不告警", () => {
    const out = detectApiPerfRegression(rows("/api/a", 10, 400, 200, "new"), rows("/api/a", 10, 100, 200, "old"), "new");
    expect(out.length).toBe(0);
  });
  test("样本不足不告警", () => {
    const out = detectApiPerfRegression(rows("/api/a", 3, 900, 200, "new"), rows("/api/a", 10, 100, 200, "old"), "new");
    expect(out.length).toBe(0);
  });
  test("5xx 率超阈值且基线低告警", () => {
    const current = [...rows("/api/b", 8, 100, 200, "new"), ...rows("/api/b", 4, 100, 500, "new")];
    const baseline = rows("/api/b", 12, 100, 200, "old");
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.some(r => r.kind === "5xx")).toBe(true);
  });
  test("基线 5xx 率本身高时不重复告警", () => {
    const bad = (rel: string) => [...rows("/api/b", 6, 100, 200, rel), ...rows("/api/b", 6, 100, 500, rel)];
    const out = detectApiPerfRegression(bad("new"), bad("old"), "new");
    expect(out.some(r => r.kind === "5xx")).toBe(false);
  });
  test("只评估 newest release 的行，其余 release 混入不影响", () => {
    const current = [...rows("/api/a", 10, 700, 200, "new"), ...rows("/api/a", 10, 50, 200, "old")];
    const baseline = rows("/api/a", 10, 300, 200, "older");
    const out = detectApiPerfRegression(current, baseline, "new");
    expect(out.length).toBe(1);
    expect(out[0]?.release).toBe("new");
  });
  test("无回归时为空", () => {
    const out = detectApiPerfRegression(rows("/api/a", 10, 300, 200, "new"), rows("/api/a", 10, 300, 200, "old"), "new");
    expect(out.length).toBe(0);
  });
});
