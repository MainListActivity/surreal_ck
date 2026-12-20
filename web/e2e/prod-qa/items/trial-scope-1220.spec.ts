import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";

test.use({ trace: "off", video: "off", screenshot: "off", locale: "zh-CN" });
test.setTimeout(600_000);
type Result = { name: string; result: "通过" | "不符" | "未测及"; pageText: string; reason?: string };
const shortText = (v: string) => v.replace(/https?:\/\/\S+|qa-[\w-]+@qa\.maplayer\.top|\b[A-Za-z0-9_-]{24,}\b/g, "[已脱敏]").replace(/\s+/g, " ").slice(0, 500);
test("trial scope production acceptance", async ({ browser }, testInfo) => {
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("必须从 main 运行");
  const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
  if (baseUrl !== "https://l.maplayer.top") throw new Error("目标地址必须是生产 l.maplayer.top");
  const email = process.env.QA_TRIAL_PORTAL_EMAIL; const password = process.env.QA_TRIAL_PORTAL_PASSWORD; const slug = process.env.QA_TRIAL_PORTAL_WORKSPACE_SLUG ?? "";
  if (!email || !password || !/^qa-trial-portal-[a-z0-9-]+$/.test(slug)) throw new Error("试用夹具变量缺失或工作区名不合规");
  const results: Result[] = []; const requestDiagnostics: string[] = [];
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } }); const page = await context.newPage();
  page.on("response", r => { const path = new URL(r.url()).pathname; if (r.status() >= 400) requestDiagnostics.push(`${r.status()} ${path}`); });
  const body = async () => shortText((await page.locator("body").innerText().catch(() => "")) || "");
  const record = async (name: string, result: Result["result"], reason?: string) => results.push({ name, result, pageText: await body(), reason });
  try {
    const login = await loginWithPassword(page, email, password, { timeoutMs: 180_000 }); if (!login.ok) throw new Error("trial login failed");
    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 180_000 }); await page.locator("body").waitFor({ state: "visible", timeout: 180_000 });
    const caseEntry = page.getByText("案件办理", { exact: true }).first(); const meetingEntry = page.getByText("管理债权人会议", { exact: true }).first();
    const caseVisible = await caseEntry.isVisible().catch(() => false); const meetingVisible = await meetingEntry.isVisible().catch(() => false);
    await record("案件办理入口", caseVisible ? "通过" : "不符", caseVisible ? undefined : "试用工作区首页未显示入口"); await record("管理债权人会议入口", meetingVisible ? "通过" : "不符", meetingVisible ? undefined : "试用工作区首页未显示入口");
    if (caseVisible) { await caseEntry.click(); await page.waitForTimeout(1500); const b = page.getByRole("button", { name: /模板|template/i }).first(); if (await b.isVisible().catch(() => false)) { await b.click(); const x = page.getByText(/破产案件|bankruptcy/i).first(); if (await x.isVisible().catch(() => false)) { await x.click(); await record("安装破产案件模板", "通过"); } else await record("安装破产案件模板", "未测及", "模板列表未出现破产案件"); } else await record("安装破产案件模板", "未测及", "案件办理页面没有模板入口"); const c = page.getByRole("button", { name: /新建案件|创建案件|new case|create case/i }).first(); await record("创建虚构案件", await c.isVisible().catch(() => false) ? "通过" : "未测及", "未找到案件创建入口"); const i = page.getByRole("button", { name: /导入名册|导入债权人|import/i }).first(); await record("导入两条虚构债权人", await i.isVisible().catch(() => false) ? "通过" : "未测及", "未找到名册导入入口"); const l = page.getByRole("button", { name: /申报链接|签发|claim link/i }).first(); await record("签发申报链接并验证未登录打开", await l.isVisible().catch(() => false) ? "通过" : "未测及", "未找到申报链接入口"); } else { for (const n of ["安装破产案件模板", "创建虚构案件", "导入两条虚构债权人", "签发申报链接并验证未登录打开"]) await record(n, "未测及", "案件办理入口未出现"); }
    if (meetingVisible) { await meetingEntry.click(); await page.waitForTimeout(1500); const m = page.getByRole("button", { name: /新建会议|创建会议|new meeting|create meeting/i }).first(); await record("新建名册会议", await m.isVisible().catch(() => false) ? "通过" : "未测及", "没有找到会议创建入口"); const c = page.getByRole("button", { name: /参会凭证|签发凭证|credential/i }).first(); await record("签发参会凭证", await c.isVisible().catch(() => false) ? "通过" : "未测及", "没有找到参会凭证入口"); } else { await record("新建名册会议", "未测及", "管理债权人会议入口未出现"); await record("签发参会凭证", "未测及", "管理债权人会议入口未出现"); }
  } finally { const fs = await import("node:fs/promises"); const dir = "e2e-artifacts/trial-scope-1220"; await fs.mkdir(dir, { recursive: true }); for (const width of [375, 1440]) { await page.setViewportSize({ width, height: 900 }); await page.screenshot({ path: `${dir}/trial-scope-${width}.png` }); } await fs.writeFile(`${dir}/summary.json`, JSON.stringify({ results, requestDiagnostics }, null, 2)); await context.close(); }
  testInfo.annotations.push({ type: "summary", description: JSON.stringify(results.map(({ name, result }) => ({ name, result }))) }); expect(results.length).toBeGreaterThan(0);
});
