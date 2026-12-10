// a11y CI 门禁：对本地构建产物跑 axe-core WCAG 2.1 AA。
// 口径：critical 必须为 0；serious 不得超过 a11y-baseline.json 中登记的页面级豁免（初始为空 = 0）。
// 不依赖生产：GATE_MARKETING_URL 指向本地静态服务，GATE_WEB_URL 指向 vite preview。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { scanPage, type AxePageResult } from "../helpers/axe";

const MARKETING_BASE = process.env.GATE_MARKETING_URL ?? "http://127.0.0.1:18881";
const WEB_BASE = process.env.GATE_WEB_URL ?? "http://127.0.0.1:18882";

interface Baseline {
  [page: string]: { serious?: number; note?: string };
}

function loadBaseline(): Baseline {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../a11y-baseline.json"), "utf8"));
  } catch {
    return {};
  }
}

const MARKETING_PAGES: { label: string; path: string }[] = [
  { label: "mkt-en-home", path: "/" },
  { label: "mkt-zh-home", path: "/zh/" },
  { label: "mkt-en-pricing", path: "/pricing/" },
  { label: "mkt-zh-pricing", path: "/zh/pricing/" },
  { label: "mkt-en-terms", path: "/legal/terms/" },
  { label: "mkt-en-privacy", path: "/legal/privacy/" },
  { label: "mkt-zh-terms", path: "/zh/terms/" },
  { label: "mkt-zh-privacy", path: "/zh/privacy/" },
  { label: "mkt-en-help", path: "/help/" },
  { label: "mkt-zh-help", path: "/zh/help/" },
  { label: "mkt-en-early", path: "/early-access/" },
  { label: "mkt-zh-trial", path: "/zh/trial/" },
  { label: "mkt-zh-bankruptcy", path: "/zh/bankruptcy/" },
  { label: "mkt-en-refunds", path: "/legal/refunds/" },
];

const WEB_PAGES: { label: string; path: string }[] = [
  { label: "guest-meeting-entry", path: "/meeting/guest" },
  { label: "app-login-shell", path: "/auth/login" },
];

test("a11y-gate: 构建产物 critical=0 且 serious 不回涨", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const baseline = loadBaseline();
  const results: AxePageResult[] = [];
  const failures: string[] = [];

  for (const p of MARKETING_PAGES) {
    const res = await page.goto(`${MARKETING_BASE}${p.path}`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
    if (!res || !res.ok()) {
      // 本地静态服务对目录路径可能 404——补 index.html 重试
      await page.goto(`${MARKETING_BASE}${p.path}index.html`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
    }
    await page.waitForTimeout(1_200);
    results.push(await scanPage(page, p.label));
  }

  for (const p of WEB_PAGES) {
    const res = await page.goto(`${WEB_BASE}${p.path}`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
    if (!res) {
      results.push({ page: p.label, violations: [], incomplete: 0, error: "web preview 不可达" });
      continue;
    }
    await page.waitForTimeout(4_000);
    results.push(await scanPage(page, p.label));
  }

  for (const r of results) {
    if (r.error) {
      failures.push(`${r.page}: 扫描错误 ${r.error}`);
      continue;
    }
    const critical = r.violations.filter((v) => v.impact === "critical");
    const serious = r.violations.filter((v) => v.impact === "serious");
    if (critical.length > 0) {
      failures.push(`${r.page}: critical=${critical.length} [${critical.map((v) => v.id).join(",")}]`);
    }
    const allowed = baseline[r.page]?.serious ?? 0;
    if (serious.length > allowed) {
      failures.push(
        `${r.page}: serious=${serious.length} 超过 baseline ${allowed} [${serious.map((v) => `${v.id}@${v.nodes[0]?.target[0] ?? "?"}`).join(",")}]`,
      );
    }
  }

  await testInfo.attach("a11y-gate-results.json", {
    body: JSON.stringify({ results, failures }, null, 2),
    contentType: "application/json",
  });
  for (const r of results) {
    console.log(`gate ${r.page}: critical=${r.violations.filter((v) => v.impact === "critical").length} serious=${r.violations.filter((v) => v.impact === "serious").length}`);
  }
  expect(failures, `a11y 门禁失败：\n${failures.join("\n")}`).toEqual([]);
});
