// 匿名可达页面 axe-core WCAG 2.1 AA 基线扫描。
// 覆盖：营销站中英文首页/pricing/法律页、应用登录首屏、会议访客入口、IdP 登录页（只读）。
// 产物：qa-a11y-matrix.json（规则×页面矩阵）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { scanPage, summarize, type AxePageResult } from "../helpers/axe";
import { qaEnv } from "../helpers/env";

const MARKETING = "https://www.maplayer.top";

const STATIC_PAGES: { label: string; url: string }[] = [
  { label: "mkt-en-home", url: `${MARKETING}/` },
  { label: "mkt-zh-home", url: `${MARKETING}/zh/` },
  { label: "mkt-en-pricing", url: `${MARKETING}/pricing/` },
  { label: "mkt-zh-pricing", url: `${MARKETING}/zh/pricing/` },
  { label: "mkt-en-terms", url: `${MARKETING}/legal/terms/` },
  { label: "mkt-en-privacy", url: `${MARKETING}/legal/privacy/` },
  { label: "mkt-zh-terms", url: `${MARKETING}/zh/terms/` },
  { label: "mkt-zh-privacy", url: `${MARKETING}/zh/privacy/` },
];

test("anon-a11y: 匿名页面 WCAG 2.1 AA 基线矩阵", async ({ page }, testInfo) => {
  test.setTimeout(420_000);
  const env = qaEnv();
  const results: AxePageResult[] = [];

  for (const p of STATIC_PAGES) {
    await page.goto(p.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2_000);
    results.push(await scanPage(page, p.label));
  }

  // 应用登录首屏（SPA，等渲染）
  await page.goto(`${env.baseUrl}/auth/login`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(5_000);
  results.push(await scanPage(page, "app-login"));

  // 会议匿名访客入口（无 token 的入口页/错误页也是匿名可达面）
  await page.goto(`${env.baseUrl}/meeting/guest`, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForTimeout(4_000);
  results.push(await scanPage(page, "guest-meeting-entry"));

  // IdP 登录页：从应用登录流跟随到 IdP（只读，不填任何字段）
  try {
    await page.goto(`${env.baseUrl}/auth/login`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // 等待整页跳转到 IdP 或 iframe 出现
    const deadline = Date.now() + 25_000;
    let idpReached = false;
    while (Date.now() < deadline) {
      if (!page.url().startsWith(env.baseUrl) && page.url().includes("o.maplayer.top") || page.url().includes("auth.maplayer.top")) {
        idpReached = true;
        break;
      }
      const frameUrls = page.frames().map((f) => f.url());
      if (frameUrls.some((u) => u.includes("o.maplayer.top") || u.includes("auth.maplayer.top"))) {
        idpReached = true;
        break;
      }
      await page.waitForTimeout(500);
    }
    if (idpReached) {
      await page.waitForTimeout(3_000);
      results.push(await scanPage(page, "idp-login"));
    } else {
      results.push({ page: "idp-login", violations: [], incomplete: 0, error: "未到达 IdP 登录页（可能为 iframe 嵌入或需交互触发）" });
    }
  } catch (error) {
    results.push({ page: "idp-login", violations: [], incomplete: 0, error: String(error).slice(0, 200) });
  }

  const summary = summarize(results);
  const outDir = testInfo.outputDir;
  mkdirSync(outDir, { recursive: true });
  const payload = { results, summary, timestamp: new Date().toISOString() };
  writeFileSync(join(outDir, "qa-a11y-matrix.json"), JSON.stringify(payload, null, 2));
  await testInfo.attach("qa-a11y-matrix.json", {
    body: JSON.stringify(payload, null, 2),
    contentType: "application/json",
  });

  // 人类可读矩阵日志
  for (const [rule, pages] of Object.entries(summary.matrix)) {
    const total = Object.values(pages).reduce((a, b) => a + b, 0);
    test.info().annotations.push({
      type: "axe-rule",
      description: `${rule}: total=${total} ${JSON.stringify(pages)}`,
    });
  }
  console.log(`a11y-baseline critical=${summary.critical} serious=${summary.serious} moderate=${summary.moderate}`);
  for (const r of results) {
    const crit = r.violations.filter((v) => v.impact === "critical").length;
    const ser = r.violations.filter((v) => v.impact === "serious").length;
    console.log(`  ${r.page}: critical=${crit} serious=${ser} total=${r.violations.length}${r.error ? ` ERROR=${r.error}` : ""}`);
  }

  // 门禁口径（生产跑）：critical 必须为 0；serious 报告但不强卡（修复落地后另行收紧）
  expect(summary.critical, `生产匿名页面 critical 违规必须为 0：${JSON.stringify(summary.matrix)}`).toBe(0);
});
