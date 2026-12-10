import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "@playwright/test";

// axe-core WCAG 2.2 AA 扫描（含 2.0/2.1 全部 AA 规则）。注入浏览器上下文执行，结果按规则聚合。
const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

export interface AxeViolationNode {
  target: string[];
  failureSummary: string;
}

export interface AxeViolation {
  id: string;
  impact: "critical" | "serious" | "moderate" | "minor" | string;
  description: string;
  nodes: AxeViolationNode[];
}

export interface AxePageResult {
  page: string;
  violations: AxeViolation[];
  incomplete: number;
  error?: string;
}

export async function scanPage(page: Page, label: string): Promise<AxePageResult> {
  try {
    // 入场动画中途的半透明状态会让 axe 的合成对比度计算抖动（扫到动画哪一帧取决于时序）——
    // 以 reduced-motion 扫描：动画整组不启用，元素直接终态，结果确定性且颜色口径不变。
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForTimeout(300);
    await page.addScriptTag({ content: axeSource });
    const result = await page.evaluate(async () => {
      const axe = (window as unknown as { axe: { run: (opts: object) => Promise<{ violations: unknown[]; incomplete: unknown[] }> } }).axe;
      return axe.run({
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
        resultTypes: ["violations", "incomplete"],
      });
    });
    const violations = (result.violations as { id: string; impact: string; description: string; nodes: { target: unknown; failureSummary: string }[] }[]).map(
      (v) => ({
        id: v.id,
        impact: v.impact,
        description: v.description,
        nodes: v.nodes.slice(0, 5).map((n) => ({
          target: Array.isArray(n.target) ? n.target.map(String) : [String(n.target)],
          failureSummary: String(n.failureSummary ?? "").split("\n")[0],
        })),
      }),
    );
    return { page: label, violations, incomplete: (result.incomplete as unknown[]).length };
  } catch (error) {
    return { page: label, violations: [], incomplete: 0, error: String(error).slice(0, 300) };
  }
}

export function summarize(results: AxePageResult[]): {
  critical: number;
  serious: number;
  moderate: number;
  matrix: Record<string, Record<string, number>>;
} {
  const matrix: Record<string, Record<string, number>> = {};
  let critical = 0;
  let serious = 0;
  let moderate = 0;
  for (const r of results) {
    for (const v of r.violations) {
      if (v.impact === "critical") critical++;
      else if (v.impact === "serious") serious++;
      else if (v.impact === "moderate") moderate++;
      matrix[v.id] ??= {};
      matrix[v.id][r.page] = (matrix[v.id][r.page] ?? 0) + v.nodes.length;
    }
  }
  return { critical, serious, moderate, matrix };
}
