import { expect, test, type BrowserContext, type Page, type Response } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";

test.skip(process.env.ITEM === "all-including-write", "试用专项仅单独派发");

test.use({ trace: "off", video: "off", screenshot: "off", locale: "zh-CN" });
test.setTimeout(600_000);

type StepResult = "通过" | "不符" | "没测";
type HttpIssue = {
  method: string;
  path: string;
  status: number;
  errorCode?: string;
  errorMessage?: string;
  category: "套餐限制" | "权限限制" | "其他错误";
};
type Check = {
  name: string;
  result: StepResult;
  reason?: string;
  pageText: string;
  httpIssues: HttpIssue[];
};

const ARTIFACT_DIR = "e2e/prod-qa/test-results/trial-scope-1220";
const FICTIONAL_CASE_NAME = "试用核验虚构案件";
const FICTIONAL_DEBTOR = "试用虚构债务人有限公司";
const FICTIONAL_ADMIN = "试用虚构管理人事务所";
const FICTIONAL_MEETING_TITLE = "试用范围核验测试会议";
const FICTIONAL_ROSTER_CSV = [
  "主体类型,名称,唯一识别码,对接联系人,联系方式",
  "企业,试用虚构债权人甲有限公司,91000000MA0TR0011X,张试用,试用联络01",
  "个人,李试用,ID-QA-TRIAL-0002,,试用联络02",
].join("\n") + "\n";

function safePath(raw: string): string {
  try {
    return new URL(raw).pathname
      .replace(/^\/claims\/([^/]+)\/[^/]+/u, "/claims/$1/[redacted]")
      .replace(/^\/api\/claims-portal\/([^/]+)\/[^/]+/u, "/api/claims-portal/$1/[redacted]")
      .replace(/^\/api\/meeting\/roster\/pass-status/u, "/api/meeting/roster/pass-status");
  } catch {
    return "(invalid-url)";
  }
}

function sanitizeText(raw: string, secrets: readonly string[] = []): string {
  let text = raw
    .replace(/https?:\/\/[^\s"'<>]+/giu, "[url]")
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, "[email]")
    .replace(/(?:token|invite|code|state|secret|password|pass)[=_][^\s&,;]+/giu, "[redacted]")
    .replace(/\/claims\/[^\s"'<>]+/giu, "/claims/[redacted]")
    .replace(/\b[A-Za-z0-9_-]{28,}\b/gu, "[redacted]")
    .replace(/\s+/gu, " ")
    .trim();
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join("[redacted]");
  }
  return text.slice(0, 500);
}

function classifyHttpIssue(status: number, code?: string, message?: string): HttpIssue["category"] {
  const combined = `${code ?? ""} ${message ?? ""}`.toLowerCase();
  if (/plan|entitle|tier|subscription|feature|upgrade|quota|trial|hosted_business|package|套餐|订阅|权益|升级|配额/.test(combined)) {
    return "套餐限制";
  }
  if (status === 401 || status === 403 || /permission|denied|forbidden|admin|role|unauthorized|权限|管理员|无权/.test(combined)) {
    return "权限限制";
  }
  return "其他错误";
}

async function captureHttpIssue(response: Response, secrets: readonly string[]): Promise<HttpIssue | null> {
  const status = response.status();
  if (status < 400) return null;
  let errorCode: string | undefined;
  let errorMessage: string | undefined;
  const contentType = response.headers()["content-type"] ?? "";
  if (contentType.includes("json")) {
    const json = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown }; code?: unknown; message?: unknown } | null;
    if (json && typeof json === "object") {
      const codeVal = json.error?.code ?? json.code;
      const msgVal = json.error?.message ?? json.message;
      if (typeof codeVal === "string") errorCode = sanitizeText(codeVal, secrets).slice(0, 100);
      if (typeof msgVal === "string") errorMessage = sanitizeText(msgVal, secrets).slice(0, 200);
    }
  }
  return {
    method: response.request().method(),
    path: safePath(response.url()),
    status,
    errorCode,
    errorMessage,
    category: classifyHttpIssue(status, errorCode, errorMessage),
  };
}

async function maskedScreenshot(page: Page, path: string): Promise<void> {
  await page.evaluate(() => {
    for (const node of document.querySelectorAll(
      "input[type=email], input[type=password], a[href*='token'], a[href*='invite'], a[href*='meeting'], a[href*='/claims/'], [data-testid*='link'], [data-testid*='token'], .once code",
    )) {
      (node as HTMLElement).style.visibility = "hidden";
    }
    for (const node of document.querySelectorAll("body *")) {
      const text = node.textContent ?? "";
      if (node.children.length === 0 && (/https?:\/\//i.test(text) || /@/u.test(text) || /\/claims\//i.test(text))) {
        (node as HTMLElement).style.visibility = "hidden";
      }
    }
  });
  await page.screenshot({ path, fullPage: false });
}

async function saveArtifacts(checks: Check[], httpIssues: HttpIssue[], screenshots: string[], page: Page): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 900 }).catch(() => undefined);
    const file = `trial-scope-1220-${width}.png`;
    await maskedScreenshot(page, `${ARTIFACT_DIR}/${file}`).catch(() => undefined);
    if (!screenshots.includes(file)) screenshots.push(file);
  }
  await fs.writeFile(`${ARTIFACT_DIR}/summary.json`, JSON.stringify({ checks, httpIssues, screenshots }, null, 2));
}

async function waitForTokenListSettled(page: Page, timeout = 60_000): Promise<"rows" | "empty" | "error"> {
  const settled = page.locator(
    ".list .row button.primary:not([disabled]), .list .empty, .status.error[role='alert']",
  );
  await settled.first().waitFor({ state: "visible", timeout });
  await page.locator(".list .loading").waitFor({ state: "hidden", timeout });
  if (await page.locator(".status.error[role='alert']").first().isVisible().catch(() => false)) {
    return "error";
  }
  return (await page.locator(".list .row").count()) > 0 ? "rows" : "empty";
}

async function openFilingLinksPanel(page: Page, baseUrl: string, slug: string): Promise<boolean> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=collect`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.locator("#claims-token-title, .locked, .panel-col .view-tabs").first().waitFor({ state: "visible", timeout: 120_000 });
  const filingTab = page.getByRole("tab", { name: /申报链接|filing links/i }).first();
  if (await filingTab.isVisible().catch(() => false) && await filingTab.getAttribute("aria-selected") !== "true") {
    await filingTab.click();
  }
  await page.locator("#claims-token-title, .locked").first().waitFor({ state: "visible", timeout: 60_000 });
  return page.locator("#claims-token-title").first().isVisible().catch(() => false);
}

async function revokeFirstActiveToken(row: ReturnType<Page["locator"]>, page: Page): Promise<boolean> {
  const revokeBtn = row.getByRole("button", { name: /作废|revoke/i }).first();
  if (!(await revokeBtn.isVisible().catch(() => false))) return false;
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await revokeBtn.click();
  await revokeBtn.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => undefined);
  return true;
}

async function closeCreatedMeeting(page: Page, baseUrl: string, slug: string): Promise<boolean> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/meeting?roster=1`, { waitUntil: "domcontentloaded", timeout: 120_000 }).catch(() => undefined);
  const item = page.locator("button.meeting-item").filter({ hasText: FICTIONAL_MEETING_TITLE }).first();
  if (!(await item.waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false))) return false;
  await item.click().catch(() => undefined);
  const endBtn = page.getByRole("button", { name: /结束全体会议|结束会议|End meeting|End for everyone/i }).first();
  if (!(await endBtn.waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false))) return false;
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await endBtn.click();
  await item.locator(".status-chip").filter({ hasText: /已结束|Ended/i }).waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
  return true;
}

test("trial scope production acceptance", async ({ browser }, testInfo) => {
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("必须从 main 运行");
  const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
  if (baseUrl !== "https://l.maplayer.top") throw new Error("目标地址必须是生产 l.maplayer.top");
  const email = process.env.QA_TRIAL_PORTAL_EMAIL?.trim() ?? "";
  const password = process.env.QA_TRIAL_PORTAL_PASSWORD ?? "";
  const slug = process.env.QA_TRIAL_PORTAL_WORKSPACE_SLUG?.trim() ?? "";
  if (!email || !password || !slug) throw new Error("缺少 QA_TRIAL_PORTAL_EMAIL/QA_TRIAL_PORTAL_PASSWORD/QA_TRIAL_PORTAL_WORKSPACE_SLUG");
  if (slug === "qa-synth-monitor") throw new Error("禁止对受保护的巡检工作区执行写入类试用核验");
  const secrets = [email, password];

  const checks: Check[] = [];
  const allHttpIssues: HttpIssue[] = [];
  const pendingHttpReads: Promise<void>[] = [];
  const screenshots: string[] = [];
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  let portalContext: BrowserContext | null = null;
  let mintedRow: ReturnType<Page["locator"]> | null = null;
  let mintedPortalPath: string | null = null;
  let tokenRevoked = false;
  let meetingCreated = false;
  let meetingClosed = false;

  page.on("response", (response) => {
    if (response.status() < 400) return;
    pendingHttpReads.push(
      captureHttpIssue(response, secrets).then((issue) => {
        if (issue) allHttpIssues.push(issue);
      }).catch(() => undefined),
    );
  });

  const bodyText = async (target: Page = page) =>
    sanitizeText(await target.locator("body").innerText().catch(() => ""), secrets);

  const mark = async (
    name: string,
    result: StepResult,
    sinceIssueIndex: number,
    reason?: string,
    target: Page = page,
  ) => {
    await Promise.allSettled(pendingHttpReads);
    checks.push({
      name,
      result,
      reason: reason ? sanitizeText(reason, secrets) : undefined,
      pageText: await bodyText(target),
      httpIssues: allHttpIssues.slice(sinceIssueIndex),
    });
  };

  try {
    const login = await loginWithPassword(page, email, password, { timeoutMs: 180_000 });
    if (!login.ok) throw new Error("trial login failed");

    // 1A. 首页「案件办理」入口检查
    let issueStart = allHttpIssues.length;
    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    // HomeScreen 初始阶段 writeStatus 为 "checking"，button.qa-seed 会短暂禁用；
    // 等到 a.case-open 出现、qa-seed 可用，或写入权限检查进入终态文案后再继续。
    const settledHint = page.locator("button.qa-brand small").filter({
      hasText: /需要管理员权限|Admin permission required|托管订阅已失效|hosted subscription has lapsed|无法确认工作区写入权限|Could not verify workspace write access/i,
    });
    const homeReady = page.locator("a.case-open, button.qa-seed:not([disabled])").or(settledHint);
    await homeReady.first().waitFor({ state: "visible", timeout: 120_000 });
    const caseEntry = page.locator("a.case-open, nav.main-nav button").filter({ hasText: /案件办理|Case/i }).first();
    const caseVisibleInitially = await caseEntry.isVisible().catch(() => false);
    const caseEnabledInitially = caseVisibleInitially && await caseEntry.isEnabled().catch(() => false);
    await mark(
      "首页「案件办理」入口（安装前）",
      caseVisibleInitially && caseEnabledInitially ? "通过" : "不符",
      issueStart,
      caseVisibleInitially
        ? (caseEnabledInitially ? "已出现且可点" : "已出现但被禁用")
        : "首页与侧栏未出现「案件办理」入口（通常需先安装破产案件模板）",
    );

    // 2.1 安装破产案件模板
    issueStart = allHttpIssues.length;
    let templateInstalled = await page.locator("a.case-open").first().isVisible().catch(() => false);
    if (templateInstalled) {
      await mark("安装破产案件模板", "通过", issueStart, "工作区已安装破产案件模板（已存在案件入口）");
    } else {
      const fromTemplateBtn = page.locator("button.qa-seed").first();
      if (!(await fromTemplateBtn.isVisible().catch(() => false))) {
        await mark("安装破产案件模板", "不符", issueStart, "工作区首页未显示「从模板创建」入口");
      } else if (!(await fromTemplateBtn.isEnabled().catch(() => false))) {
        await mark("安装破产案件模板", "不符", issueStart, "「从模板创建」按钮被禁用（权限或套餐限制）");
      } else {
        await fromTemplateBtn.click();
        await page.locator("section.templates h1").waitFor({ state: "visible", timeout: 60_000 });
        const loadingState = page.locator("section.templates .state").filter({ hasText: /加载模板中|Loading templates/i }).first();
        await loadingState.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => undefined);
        const outcome = page.locator("button.use-template, .state.error, section.templates .state").first();
        await outcome.waitFor({ state: "visible", timeout: 60_000 });
        const templateError = page.locator("section.templates .state.error").first();
        if (await templateError.isVisible().catch(() => false)) {
          await mark("安装破产案件模板", "不符", issueStart, `模板加载失败：${await templateError.innerText().catch(() => "")}`);
        } else {
          const bankruptcyBtn = page.locator("button.use-template").filter({ hasText: /破产|bankruptcy/i }).first();
          if (!(await bankruptcyBtn.isVisible().catch(() => false))) {
            const labels = (await page.locator("button.use-template strong").allInnerTexts()).slice(0, 8).join("、");
            await mark("安装破产案件模板", "不符", issueStart, `模板列表未找到破产案件模板（可见项：${labels || "空"}）`);
          } else if (!(await bankruptcyBtn.isEnabled().catch(() => false))) {
            await mark("安装破产案件模板", "不符", issueStart, "破产案件模板按钮被禁用（可能为套餐或权限限制）");
          } else {
            page.once("dialog", (dialog) => { void dialog.accept(); });
            await bankruptcyBtn.click();
            await page.waitForURL((url) => !url.pathname.endsWith("/templates"), { timeout: 120_000 });
            templateInstalled = true;
            await mark("安装破产案件模板", "通过", issueStart, "已安装破产案件模板并离开模板页");
          }
        }
      }
    }

    // 2.1b 若存在多装的重复破产债权管理台账，通过产品「删除」按钮移入回收站并核对 Trash
    if (templateInstalled) {
      issueStart = allHttpIssues.length;
      try {
        await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        await homeReady.first().waitFor({ state: "visible", timeout: 120_000 });
        const gridBtn = page.getByRole("button", { name: /网格视图|Grid view/i }).first();
        if (await gridBtn.isVisible().catch(() => false)) await gridBtn.click().catch(() => undefined);
        const dupCards = page.locator("article.workbook-card").filter({ hasText: /破产债权管理台账|Bankruptcy claims register/i });
        await page.locator("article.workbook-card, .empty-state").first().waitFor({ state: "visible", timeout: 60_000 }).catch(() => undefined);
        let dupCount = await dupCards.count();
        let moved = 0;
        while (dupCount > 1 && moved < 10) {
          const target = dupCards.last();
          await target.hover();
          await target.locator("button.more-trigger").focus();
          const deleteItem = target.getByRole("menuitem", { name: /删除|Delete/i }).first();
          await deleteItem.waitFor({ state: "visible", timeout: 10_000 });
          page.once("dialog", (dialog) => { void dialog.accept(); });
          await deleteItem.click();
          await expect(dupCards).toHaveCount(dupCount - 1, { timeout: 60_000 });
          moved += 1;
          dupCount -= 1;
        }
        if (moved === 0) {
          await mark("清理多余重复模板工作簿（移入回收站）", "通过", issueStart, `当前共 ${dupCount} 个破产债权管理台账，无需清理`);
        } else {
          await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/trash`, { waitUntil: "domcontentloaded", timeout: 120_000 });
          const trashEntry = page.locator(".trash-screen ul li").filter({ hasText: /破产债权管理台账|Bankruptcy claims register/i }).first();
          const visibleInTrash = await trashEntry.waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
          await mark(
            "清理多余重复模板工作簿（移入回收站）",
            visibleInTrash ? "通过" : "不符",
            issueStart,
            visibleInTrash
              ? `已通过产品删除按钮移入回收站 ${moved} 个重复台账，保留 ${dupCount} 个，回收站可见`
              : `已移入回收站 ${moved} 个重复台账，但回收站页面未在 60s 内看到记录`,
          );
        }
      } catch (err) {
        await mark("清理多余重复模板工作簿（移入回收站）", "不符", issueStart, `清理重复台账失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 模板就绪后复核「案件办理」入口是否出现并可点
    let caseEntered = false;
    if (templateInstalled) {
      issueStart = allHttpIssues.length;
      await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await homeReady.first().waitFor({ state: "visible", timeout: 120_000 });
      const entryAfter = page.locator("a.case-open, nav.main-nav button").filter({ hasText: /案件办理|Case/i }).first();
      // Playwright 的 isVisible() 会忽略 timeout 参数；必须用 waitFor 等 workbookTemplatesStore / caseProgress 返回。
      const visibleAfter = await entryAfter.waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
      const enabledAfter = visibleAfter && await entryAfter.isEnabled().catch(() => false);
      if (visibleAfter && enabledAfter) {
        await entryAfter.click();
        await page.locator(".case-workbench, .panel-col").first().waitFor({ state: "visible", timeout: 120_000 });
        caseEntered = true;
        await mark("「案件办理」入口可点并进入", "通过", issueStart, "已点击并进入案件办理工作台");
      } else {
        await mark("「案件办理」入口可点并进入", "不符", issueStart, visibleAfter ? "入口被禁用" : "安装模板后仍未显示「案件办理」入口");
      }
    } else {
      await mark("「案件办理」入口可点并进入", "没测", allHttpIssues.length, "前序安装破产案件模板未通过");
    }

    // 2.2 建虚构案件主档
    let caseCreated = false;
    if (caseEntered) {
      issueStart = allHttpIssues.length;
      await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=case`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      // 先等左栏步骤按钮落定，避免 resolveCaseStep([], "case") 先挂载展开面板又切回 legacy 折叠面板导致 detached。
      await page.locator("nav.steps-col button.step-select, .locked").first().waitFor({ state: "visible", timeout: 120_000 });
      const anyPanelOrLocked = page.locator("details.case, .locked");
      await anyPanelOrLocked.first().waitFor({ state: "visible", timeout: 120_000 });
      if (!(await page.locator("details.case").first().isVisible().catch(() => false))) {
        const lockedText = sanitizeText(await page.locator(".locked").first().innerText().catch(() => ""), secrets);
        await mark("建立虚构案件主档", "不符", issueStart, lockedText ? `案件页受限：${lockedText}` : "案件页未显示主档面板");
      } else {
        const openPanel = page.locator("details.case[open]").first();
        if (!(await openPanel.isVisible().catch(() => false))) {
          const firstPanel = page.locator("details.case").first();
          if ((await firstPanel.getAttribute("open")) === null) {
            await firstPanel.locator("summary").first().click();
          }
          await openPanel.waitFor({ state: "visible", timeout: 30_000 });
        }
        const caseReady = openPanel
          .locator("button:has-text('建立主档'), button:has-text('编辑主档'), button:has-text('Create case record'), button:has-text('Edit case record'), dl.facts, p.empty, p.error[role='alert']")
          .or(page.locator(".locked"));
        await caseReady.first().waitFor({ state: "visible", timeout: 120_000 });
        if (await openPanel.locator("p.error[role='alert']").first().isVisible().catch(() => false)) {
          const errText = sanitizeText(await openPanel.locator("p.error[role='alert']").first().innerText().catch(() => ""), secrets);
          await mark("建立虚构案件主档", "不符", issueStart, `读取案件主档失败：${errText || "未知错误"}`);
        } else if (await openPanel.locator("dl.facts").first().isVisible().catch(() => false)) {
          caseCreated = true;
          await mark("建立虚构案件主档", "通过", issueStart, "工作区已存在案件主档");
        } else {
          const createBtn = openPanel.getByRole("button", { name: /建立主档|Create case record|New case/i }).first();
          if (!(await createBtn.isVisible().catch(() => false)) || !(await createBtn.isEnabled().catch(() => false))) {
            const emptyText = sanitizeText(await openPanel.locator("p.empty").first().innerText().catch(() => ""), secrets);
            await mark("建立虚构案件主档", "不符", issueStart, emptyText ? `未出现可用的「建立主档」按钮（${emptyText}）` : "未出现可用的「建立主档」按钮");
          } else {
            await createBtn.click({ timeout: 30_000 });
            const form = openPanel.locator("form.form").first();
            await form.waitFor({ state: "visible", timeout: 30_000 });
            await form.getByRole("textbox", { name: /^(?:案件名称|Case name)$/i }).fill(FICTIONAL_CASE_NAME);
            await form.getByRole("textbox", { name: /^(?:债务人|Debtor)$/i }).fill(FICTIONAL_DEBTOR);
            await form.getByRole("textbox", { name: /^(?:管理人|Administrator)$/i }).fill(FICTIONAL_ADMIN);
            await form.getByLabel(/^(?:裁定受理日|Acceptance date)$/i).fill("2026-01-15");
            await form.getByLabel(/^(?:申报截止日|Filing deadline)$/i).fill("2026-12-31");
            await form.getByRole("button", { name: /保存主档|Save case record|Save case/i }).click();
            const saved = await openPanel.locator("dl.facts").first().waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
            caseCreated = saved;
            await mark("建立虚构案件主档", saved ? "通过" : "不符", issueStart, saved ? "已创建虚构案件主档" : "提交后未显示案件主档详情");
          }
        }
      }
    } else {
      await mark("建立虚构案件主档", "没测", allHttpIssues.length, "前序「案件办理」入口未走通");
    }

    // 2.3 导入 2 条虚构债权人
    let rosterReady = false;
    if (caseCreated) {
      issueStart = allHttpIssues.length;
      const collectOpened = await openFilingLinksPanel(page, baseUrl, slug);
      const existingState = collectOpened ? await waitForTokenListSettled(page) : "empty";
      const existingCount = existingState === "rows" ? await page.locator(".list .row").count() : 0;
      if (existingState === "error") {
        const errText = sanitizeText(await page.locator(".status.error[role='alert']").first().innerText().catch(() => ""), secrets);
        await mark("导入 2 条虚构债权人", "不符", issueStart, `读取债权人名册失败：${errText || "未知错误"}`);
      } else if (existingCount >= 2) {
        rosterReady = true;
        await mark("导入 2 条虚构债权人", "通过", issueStart, `名册已存在 ${existingCount} 条记录`);
      } else {
        await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=roster`, { waitUntil: "domcontentloaded", timeout: 180_000 });
        await page.locator("#claims-import-title, .locked").first().waitFor({ state: "visible", timeout: 120_000 });
        if (!(await page.locator("#claims-import-title").first().isVisible().catch(() => false))) {
          await mark("导入 2 条虚构债权人", "不符", issueStart, "无法打开名册与账面导入页");
        } else {
          await page.locator("input.file-input").first().setInputFiles({
            name: "trial-fictional-roster.csv",
            mimeType: "text/csv",
            buffer: Buffer.from(FICTIONAL_ROSTER_CSV, "utf8"),
          });
          const confirmBtn = page.getByRole("button", { name: /确认映射并导入|Confirm mapping and import/i }).first();
          await confirmBtn.waitFor({ state: "visible", timeout: 30_000 });
          await confirmBtn.click();
          const outcome = page.locator(".status").first();
          await outcome.waitFor({ state: "visible", timeout: 60_000 });
          const hasError = await page.locator(".status.error").first().isVisible().catch(() => false);
          const statusText = await outcome.innerText().catch(() => "");
          rosterReady = !hasError && /成功导入|Imported/i.test(statusText);
          await mark("导入 2 条虚构债权人", rosterReady ? "通过" : "不符", issueStart, statusText);
        }
      }
    } else {
      await mark("导入 2 条虚构债权人", "没测", allHttpIssues.length, "前序建立虚构案件主档未通过");
    }

    // 2.4 签发申报链接并在未登录窗口打开（随即作废）
    if (rosterReady) {
      issueStart = allHttpIssues.length;
      if (!(await openFilingLinksPanel(page, baseUrl, slug))) {
        await mark("签发申报链接并在未登录窗口打开", "不符", issueStart, "无法打开申报链接管理页");
      } else {
        const listState = await waitForTokenListSettled(page);
        if (listState === "error") {
          const errText = sanitizeText(await page.locator(".status.error[role='alert']").first().innerText().catch(() => ""), secrets);
          await mark("签发申报链接并在未登录窗口打开", "不符", issueStart, `加载债权人名册与链接失败：${errText || "未知错误"}`);
        } else if (listState === "empty") {
          await mark("签发申报链接并在未登录窗口打开", "不符", issueStart, "债权人名册为空，无法签发申报链接");
        } else {
          const firstRow = page.locator(".list .row").first();
          const issueBtn = firstRow.locator("button.primary").first();
          if (!(await issueBtn.isVisible().catch(() => false)) || !(await issueBtn.isEnabled().catch(() => false))) {
            await mark("签发申报链接并在未登录窗口打开", "不符", issueStart, "签发申报链接按钮不可用");
          } else {
            await issueBtn.click();
            const onceCode = page.locator(".once code").first();
            const mintedOk = await onceCode.waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
            if (!mintedOk) {
              await mark("签发申报链接并在未登录窗口打开", "不符", issueStart, "点击签发后未展示申报链接");
            } else {
              const rawLink = (await onceCode.innerText()).trim();
              const parsed = new URL(rawLink, baseUrl);
              mintedRow = firstRow;
              mintedPortalPath = parsed.pathname;

              portalContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
              const portalPage = await portalContext.newPage();
              await portalPage.goto(`${baseUrl}${mintedPortalPath}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
              await portalPage.locator('input[data-claim-identity="name"], section.warning[role="alert"]').first().waitFor({ state: "visible", timeout: 60_000 });
              const nameInputVisible = await portalPage.locator('input[data-claim-identity="name"]').first().isVisible().catch(() => false);
              await mark(
                "签发申报链接并在未登录窗口打开",
                nameInputVisible ? "通过" : "不符",
                issueStart,
                nameInputVisible ? "未登录窗口正常展示身份核验表单（未绕过 Turnstile）" : "未登录窗口未显示身份核验表单",
                portalPage,
              );

              tokenRevoked = await revokeFirstActiveToken(mintedRow, page);
              if (tokenRevoked) {
                await portalPage.goto(`${baseUrl}${mintedPortalPath}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
                const alert = portalPage.locator('section.warning[role="alert"]').first();
                await alert.waitFor({ state: "visible", timeout: 60_000 }).catch(() => undefined);
              }
            }
          }
        }
      }
    } else {
      await mark("签发申报链接并在未登录窗口打开", "没测", allHttpIssues.length, "前序导入虚构债权人未通过");
    }

    // 1B. 「管理债权人会议」入口检查
    issueStart = allHttpIssues.length;
    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/meeting`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.locator('button[data-testid="meeting-roster-admin"], .lobby, h1').first().waitFor({ state: "visible", timeout: 120_000 });
    const meetingEntry = page.locator('button[data-testid="meeting-roster-admin"]').first();
    const meetingVisible = await meetingEntry.isVisible().catch(() => false);
    const meetingDisabled = meetingVisible ? await meetingEntry.isDisabled().catch(() => false) : false;
    const meetingTitle = meetingVisible ? (await meetingEntry.getAttribute("title")) ?? "" : "";
    let meetingAdminOpened = false;
    if (meetingVisible && !meetingDisabled) {
      const meetingsLoaded = page.waitForResponse(
        (r) => r.request().method() === "GET" && new URL(r.url()).pathname.endsWith("/roster-meetings"),
        { timeout: 60_000 },
      ).catch(() => null);
      await meetingEntry.click();
      meetingAdminOpened = await page.locator("section.roster-admin").first().waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
      if (meetingAdminOpened) await meetingsLoaded;
      await mark(
        "「管理债权人会议」入口",
        meetingAdminOpened ? "通过" : "不符",
        issueStart,
        meetingAdminOpened ? "已出现、可点并成功进入债权人会议管理" : "点击后未能进入债权人会议管理",
      );
    } else {
      await mark(
        "「管理债权人会议」入口",
        "不符",
        issueStart,
        meetingVisible ? `入口已出现但被禁用（${meetingTitle || "无禁用提示"}）` : "会议页未出现「管理债权人会议」入口",
      );
    }

    // 3.1 新建名册会议（不入会、不录音）
    if (meetingAdminOpened && rosterReady) {
      issueStart = allHttpIssues.length;
      const form = page.locator("form.create-form").first();
      const newBtn = page.getByRole("button", { name: /新建会议|New meeting/i }).first();
      if (await newBtn.isVisible().catch(() => false)) {
        await newBtn.click({ timeout: 30_000 });
      }
      const formVisible = await form.waitFor({ state: "visible", timeout: 30_000 }).then(() => true, () => false);
      if (!formVisible) {
        await mark("新建名册会议", "不符", issueStart, "未出现新建名册会议表单");
      } else {
        const sheetSelect = form.locator("select").first();
        const optionValue = await sheetSelect.evaluate((el) => {
          const select = el as HTMLSelectElement;
          const match = Array.from(select.options).find((opt) => opt.value && /债权人名册|roster/i.test(opt.text));
          return match?.value ?? Array.from(select.options).find((opt) => Boolean(opt.value))?.value ?? "";
        });
        if (!optionValue) {
          await mark("新建名册会议", "不符", issueStart, "名册下拉列表为空，无法新建会议");
        } else {
          const scheduled = new Date(Date.now() + 2 * 3_600_000 + 8 * 3_600_000).toISOString().slice(0, 16);
          await form.getByLabel(/会议标题|Meeting title/i).fill(FICTIONAL_MEETING_TITLE);
          await form.locator('input[type="datetime-local"]').first().fill(scheduled);
          await sheetSelect.selectOption(optionValue);

          const presetSelect = form.getByLabel(/预设|Preset/i).first();
          if (await presetSelect.isVisible().catch(() => false)) {
            const presetVal = await presetSelect.evaluate((el) => {
              const opts = Array.from((el as HTMLSelectElement).options).filter((o) => Boolean(o.value));
              return opts[0]?.value ?? "";
            });
            if (presetVal) await presetSelect.selectOption(presetVal);
          } else {
            const displaySelect = form.getByLabel(/显示名字段|显示名称|Display name|姓名/i).first();
            if (await displaySelect.isVisible().catch(() => false)) {
              const displayVal = await displaySelect.evaluate((el) => {
                const opts = Array.from((el as HTMLSelectElement).options).filter((o) => Boolean(o.value));
                return opts.find((o) => /name|名称|姓名/i.test(o.value + o.text))?.value ?? opts[0]?.value ?? "";
              });
              if (displayVal) await displaySelect.selectOption(displayVal);
            }
          }

          const submitBtn = form.getByRole("button", { name: /创建会议|Create meeting/i }).first();
          await submitBtn.click({ timeout: 30_000 });
          const createdItem = page.locator("button.meeting-item").filter({ hasText: FICTIONAL_MEETING_TITLE }).first();
          meetingCreated = await createdItem.waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
          await mark(
            "新建名册会议",
            meetingCreated ? "通过" : "不符",
            issueStart,
            meetingCreated ? "已新建名册会议（未入会、未录音）" : "提交创建会议后未出现在会议列表中",
          );
        }
      }
    } else {
      await mark(
        "新建名册会议",
        "没测",
        allHttpIssues.length,
        !meetingAdminOpened ? "前序「管理债权人会议」入口未走通" : "前序虚构债权人名册未就绪",
      );
    }

    // 3.2 签发参会凭证（只验证签发响应/下载事件，不读取不保存访问码与链接）
    if (meetingCreated) {
      issueStart = allHttpIssues.length;
      const firstRowCheck = page.locator("section.roster-admin ul li input[type='checkbox']").first();
      const rowCheckReady = await firstRowCheck.waitFor({ state: "visible", timeout: 30_000 }).then(() => true, () => false);
      if (!rowCheckReady) {
        await mark("签发参会凭证", "不符", issueStart, "未出现可勾选的名册人员复选框");
      } else {
        await firstRowCheck.check();
        const issueBtn = page.getByRole("button", { name: /签发并下载|Issue and download/i }).first();
        if (!(await issueBtn.isVisible().catch(() => false)) || !(await issueBtn.isEnabled().catch(() => false))) {
          await mark("签发参会凭证", "不符", issueStart, "签发参会凭证按钮不可用");
        } else {
          const [download, response] = await Promise.all([
            page.waitForEvent("download", { timeout: 60_000 }).catch(() => null),
            page.waitForResponse((r) => r.request().method() === "POST" && /\/roster-meetings\/[^/]+\/passes$/u.test(new URL(r.url()).pathname), { timeout: 60_000 }).catch(() => null),
            issueBtn.click(),
          ]);
          const ok = Boolean(download) && (response === null || response.status() < 400);
          if (download) await download.delete().catch(() => undefined);
          await mark(
            "签发参会凭证",
            ok ? "通过" : "不符",
            issueStart,
            ok ? "签发接口成功并触发邀请 CSV 下载（访问码与链接未记录、已丢弃下载）" : `签发失败（status=${response?.status() ?? "none"}）`,
          );
        }
      }

      // 结束后立即关闭会议（不入会、不录音）
      meetingClosed = await closeCreatedMeeting(page, baseUrl, slug);
    } else {
      await mark("签发参会凭证", "没测", allHttpIssues.length, "前序新建名册会议未通过");
    }
  } finally {
    if (mintedRow && !tokenRevoked) {
      await revokeFirstActiveToken(mintedRow, page).catch(() => false);
    }
    if (meetingCreated && !meetingClosed) {
      await closeCreatedMeeting(page, baseUrl, slug).catch(() => false);
    }
    if (portalContext) {
      await portalContext.close().catch(() => undefined);
    }
    await Promise.allSettled(pendingHttpReads);
    await saveArtifacts(checks, allHttpIssues, screenshots, page);
    await context.close();
  }

  testInfo.annotations.push({ type: "summary", description: JSON.stringify(checks.map(({ name, result }) => ({ name, result }))) });
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.filter(({ result }) => result === "不符").map(({ name }) => name), "存在不符项，详见 summary").toEqual([]);
});
