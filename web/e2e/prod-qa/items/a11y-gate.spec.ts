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

// 次要文字对比度零容忍（修复后登记）：axe 对固定头/渐变场景只能判 incomplete，
// 这里用合成色实测最不利场景比值，防止回涨。
// - 导航链接/登录：fixed 头 rgba(8,27,20,0.72) 滚到浅色区（body rgb(239,235,226)）合成最不利背景 rgb(73,85,78)
// - stage-caption：深绿 hero rgb(8,27,20) 上的小字
test("a11y-gate: 次要文字对比度最不利场景不低于 4.5", async ({ page }) => {
  test.setTimeout(120_000);
  function luminance([r, g, b]: number[]) {
    const f = (v: number) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
  function ratio(a: number[], b: number[]) {
    const x = luminance(a);
    const y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  const failures: string[] = [];
  for (const path of ["/", "/zh/"]) {
    const res = await page.goto(`${MARKETING_BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
    if (!res || !res.ok()) {
      await page.goto(`${MARKETING_BASE}${path}index.html`, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => null);
    }
    await page.waitForTimeout(1_000);
    const probes = await page.evaluate(() => {
      function pc(s: string): number[] | null {
        const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(s || "");
        return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
      }
      const navLink = document.querySelector<HTMLElement>(".desktop-nav a, .login-link");
      const caption = document.querySelector<HTMLElement>(".stage-caption");
      return {
        nav: navLink ? pc(getComputedStyle(navLink).color) : null,
        caption: caption ? pc(getComputedStyle(caption).color) : null,
      };
    });
    // 最不利合成：fixed 头滚到浅色区 rgb(73,85,78)
    if (probes.nav) {
      const [fr, fg, fb, fa] = probes.nav;
      const bg = [73, 85, 78];
      const eff = [0, 1, 2].map((i) => Math.round(fa * [fr, fg, fb][i] + (1 - fa) * bg[i]));
      const r = ratio(eff, bg);
      if (r < 4.5) failures.push(`${path} 导航链接最不利对比度 ${r.toFixed(2)}:1 < 4.5`);
    }
    if (probes.caption) {
      const [fr, fg, fb, fa] = probes.caption;
      const bg = [8, 27, 20];
      const eff = [0, 1, 2].map((i) => Math.round(fa * [fr, fg, fb][i] + (1 - fa) * bg[i]));
      const r = ratio(eff, bg);
      if (r < 4.5) failures.push(`${path} stage-caption 对比度 ${r.toFixed(2)}:1 < 4.5`);
    }
  }
  expect(failures, `次要文字对比度门禁失败：\n${failures.join("\n")}`).toEqual([]);
});
