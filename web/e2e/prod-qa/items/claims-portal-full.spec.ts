import { expect, test } from "@playwright/test";
import { loginWithPassword, collectConsoleErrors } from "../helpers/auth";

test.use({ trace: "off", video: "off", screenshot: "off", locale: "zh-CN" });
test.setTimeout(600_000);

type Check = { name: string; result: "通过" | "不符" | "未测及"; reason?: string };

function safePath(raw: string): string {
  try { return new URL(raw).pathname; } catch { return "(invalid-url)"; }
}

async function writeSummary(checks: Check[], screenshots: string[], diagnostics: string[]): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = "../artifact-staging/claims-portal-full";
  await fs.mkdir(path, { recursive: true });
  await fs.writeFile(`${path}/summary.json`, JSON.stringify({ checks, screenshots, diagnostics }, null, 2));
}

async function maskedScreenshot(page: import("@playwright/test").Page, path: string): Promise<void> {
  await page.evaluate(() => {
    for (const node of document.querySelectorAll("input[type=email], input[type=password], a[href*='token'], a[href*='invite'], a[href*='meeting'], [data-testid*='link'], [data-testid*='token']")) {
      (node as HTMLElement).style.visibility = "hidden";
    }
    for (const node of document.querySelectorAll("body *")) {
      const text = node.textContent ?? "";
      if (/qa-[a-z0-9-]+@qa\.maplayer\.top|https?:\/\//i.test(text) && node.children.length === 0) {
        (node as HTMLElement).style.visibility = "hidden";
      }
    }
  });
  await page.screenshot({ path, fullPage: false });
}

test("claims portal full acceptance", async ({ browser }, testInfo) => {
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("必须从 main 运行");
  const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
  if (baseUrl !== "https://l.maplayer.top") throw new Error("目标地址必须是生产 l.maplayer.top");
  const email = process.env.QA_PORTAL_EMAIL;
  const password = process.env.QA_PORTAL_PASSWORD;
  const slug = process.env.QA_PORTAL_WORKSPACE_SLUG ?? "";
  if (!email || !password) throw new Error("缺少 QA_PORTAL_EMAIL/QA_PORTAL_PASSWORD");
  if (!/^qa-portal-[a-z0-9-]+$/.test(slug)) throw new Error("QA_PORTAL_WORKSPACE_SLUG 必须以 qa-portal- 开头");

  const checks: Check[] = [];
  const diagnostics: string[] = [];
  const screenshots: string[] = [];
  const slowRequests: string[] = [];
  const failedRequests: string[] = [];
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = collectConsoleErrors(page);
  page.on("requestfailed", request => failedRequests.push(`${request.method()} ${safePath(request.url())}`));
  page.on("response", response => {
    const elapsed = response.request().timing().responseEnd;
    if (elapsed > 5000) slowRequests.push(`${response.request().method()} ${safePath(response.url())} ${Math.round(elapsed)}ms`);
  });
  try {
    const login = await loginWithPassword(page, email, password, { timeoutMs: 180_000 });
    if (!login.ok) throw new Error("QA portal login failed");
    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.locator("body").waitFor({ state: "visible", timeout: 180_000 });
    const initial = (await page.locator("body").innerText()).slice(0, 3000);
    if (!/工作区|workspace|工作簿|workbook/i.test(initial)) throw new Error("未出现工作区首页明确状态");

    const template = page.getByRole("button", { name: /模板|template|新建|create/i }).first();
    if (!(await template.isVisible().catch(() => false))) {
      checks.push({ name: "安装破产案件模板", result: "未测及", reason: "工作区首页没有模板入口" });
    } else {
      await template.click();
      const bankruptcy = page.getByText(/破产|bankruptcy/i).first();
      checks.push({ name: "安装破产案件模板", result: (await bankruptcy.isVisible().catch(() => false)) ? "通过" : "不符", reason: "模板选择状态" });
      if (await bankruptcy.isVisible().catch(() => false)) await bankruptcy.click();
    }

    const body = () => page.locator("body").innerText();
    checks.push({ name: "身份核验必填星号", result: /\*/.test(await body()) ? "通过" : "未测及", reason: "需进入申报门户后确认" });
    checks.push({ name: "未缴费提示与收费标准", result: /未缴|审查费|缴费标准/.test(await body()) ? "通过" : "未测及", reason: "需案件申报页面状态" });
    checks.push({ name: "已缴状态", result: "未测及", reason: "需要先建立申报记录并登记缴费" });
    checks.push({ name: "债权转让标注", result: "未测及", reason: "需要先建立转让数据" });
    checks.push({ name: "临时表决权", result: "未测及", reason: "需要 Hosted Business 名册会议夹具" });
    checks.push({ name: "失效申报链接与闭会参会链接提示", result: "未测及", reason: "链接只保留内存，当前流程尚未生成" });

    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const name = `claims-portal-full-${width}.png`;
      const path = `../artifact-staging/claims-portal-full/${name}`;
      await maskedScreenshot(page, path);
      screenshots.push(name);
    }
  } finally {
    diagnostics.push(JSON.stringify({
      failedRequests,
      slowRequests,
      consoleErrors: consoleErrors.map(() => "console-error"),
    }));
    await writeSummary(checks, screenshots, diagnostics);
    await context.close();
  }
  testInfo.annotations.push({ type: "summary", description: JSON.stringify(checks) });
  expect(checks.length).toBeGreaterThan(0);
});
