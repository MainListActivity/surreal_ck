import { probeClaimsEntry } from "../helpers/claims-entry";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { loginWithPassword, collectConsoleErrors } from "../helpers/auth";

test.skip(process.env.ITEM === "all-including-write", "门户专项仅单独派发");

test.use({ trace: "off", video: "off", screenshot: "off", locale: "zh-CN" });
test.setTimeout(600_000);

type Check = { name: string; result: "通过" | "不符" | "未测及"; reason?: string };

const ARTIFACT_DIR = "e2e/prod-qa/test-results/claims-portal-full";

function safePath(raw: string): string {
  try {
    return new URL(raw).pathname.replace(/^\/claims\/([^/]+)\/[^/]+/u, "/claims/$1/[redacted]");
  } catch {
    return "(invalid-url)";
  }
}

function sanitizeText(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/giu, "[url]")
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, "[email]")
    .replace(/(?:token|invite|code|state|secret|password)[=_][^\s&,;]+/giu, "[redacted]")
    .slice(0, 160);
}

async function writeSummary(checks: Check[], screenshots: string[], diagnostics: string[]): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  await fs.writeFile(`${ARTIFACT_DIR}/summary.json`, JSON.stringify({ checks, screenshots, diagnostics }, null, 2));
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

async function captureViewportShots(page: Page, screenshots: string[]): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const name = `claims-portal-full-${width}.png`;
    await maskedScreenshot(page, `${ARTIFACT_DIR}/${name}`);
    if (!screenshots.includes(name)) screenshots.push(name);
  }
}

async function waitForWorkspaceHome(page: Page, slug: string): Promise<void> {
  // HomeScreen 初始阶段 writeStatus 为 "checking"，button.qa-seed 会短暂禁用；
  // 必须等到 a.case-open 出现、qa-seed 可用，或写入权限检查进入终态文案后再继续。
  const settledHint = page.locator("button.qa-brand small").filter({
    hasText: /需要管理员权限|Admin permission required|托管订阅已失效|hosted subscription has lapsed|无法确认工作区写入权限|Could not verify workspace write access/i,
  });
  const ready = page.locator("a.case-open, button.qa-seed:not([disabled])").or(settledHint);
  const notFound = page.getByText(/没有可用的工作区|无权访问|不存在|No workspace/i);
  await Promise.race([
    ready.first().waitFor({ state: "visible", timeout: 120_000 }),
    notFound.first().waitFor({ state: "visible", timeout: 120_000 }).then(() => {
      throw new Error(`工作区不可用或无权限访问（目标 /w/${slug}）`);
    }),
  ]);
}

const FICTIONAL_CASE_NAME = "虚构测试破产案件（门户巡检）";
const FICTIONAL_DEBTOR = "虚构债务人示例有限公司";
const FICTIONAL_ADMIN = "虚构管理人示例事务所";
const FICTIONAL_FEE_STANDARD = "虚构测试收费标准：按补充申报金额分段计收";
const FICTIONAL_ROSTER_CSV = [
  "主体类型,名称,唯一识别码,对接联系人,联系方式",
  "企业,虚构债权人甲有限公司,91000000MA0QA0011X,张测试,测试联络01",
  "企业,虚构债权人乙有限公司,91000000MA0QA0022Y,李测试,测试联络02",
  "个人,王虚构,ID-QA-PORTAL-0003,,测试联络03",
].join("\n") + "\n";

async function cleanupDuplicateBankruptcyWorkbooks(
  page: Page,
  baseUrl: string,
  slug: string,
): Promise<{ moved: number; verifiedInTrash: boolean; detail: string }> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await waitForWorkspaceHome(page, slug);
  // 切换网格视图以确保卡片上的「更多操作」菜单可用
  const gridBtn = page.getByRole("button", { name: /网格视图|Grid view/i }).first();
  if (await gridBtn.isVisible().catch(() => false)) await gridBtn.click().catch(() => undefined);
  const dupCards = page.locator("article.workbook-card").filter({ hasText: /破产债权管理台账|Bankruptcy claims register/i });
  await page.locator("article.workbook-card, .empty-state").first().waitFor({ state: "visible", timeout: 60_000 }).catch(() => undefined);
  let count = await dupCards.count();
  let moved = 0;
  while (count > 1 && moved < 10) {
    const target = dupCards.last();
    await target.hover();
    const trigger = target.locator("button.more-trigger");
    await trigger.focus();
    const deleteItem = target.getByRole("menuitem", { name: /删除|Delete/i }).first();
    await deleteItem.waitFor({ state: "visible", timeout: 10_000 });
    page.once("dialog", (dialog) => { void dialog.accept(); });
    await deleteItem.click();
    await expect(dupCards).toHaveCount(count - 1, { timeout: 60_000 });
    moved += 1;
    count -= 1;
  }
  if (moved === 0) return { moved: 0, verifiedInTrash: true, detail: `当前共 ${count} 个破产债权管理台账，无需清理` };
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/trash`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  const trashEntry = page.locator(".trash-screen ul li").filter({ hasText: /破产债权管理台账|Bankruptcy claims register/i }).first();
  const verifiedInTrash = await trashEntry.waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
  return {
    moved,
    verifiedInTrash,
    detail: verifiedInTrash
      ? `已通过产品删除按钮移入回收站 ${moved} 个重复台账，保留 ${count} 个，回收站可见`
      : `已移入回收站 ${moved} 个重复台账，但回收站页面未在 60s 内看到记录`,
  };
}

async function ensureFictionalCase(page: Page, baseUrl: string, slug: string): Promise<{ ok: boolean; reason: string }> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=case`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  // 必须先等左栏步骤按钮渲染（表示 loadCaseWorkflowDetails/progress 已落定），
  // 否则 resolveCaseStep([], "case") 会先渲染展开的 <details class="case" open>，
  // 等 details 返回 caseRecord=null 后立即切到 step="roster" 卸载原面板导致元素 detached。
  await page.locator("nav.steps-col button.step-select, .locked").first().waitFor({ state: "visible", timeout: 120_000 });
  const anyPanelOrLocked = page.locator("details.case, .locked");
  await anyPanelOrLocked.first().waitFor({ state: "visible", timeout: 120_000 });
  if (!(await page.locator("details.case").first().isVisible().catch(() => false))) {
    const lockedText = sanitizeText(await page.locator(".locked").first().innerText().catch(() => ""));
    return { ok: false, reason: lockedText ? `案件页受限：${lockedText}` : "案件页未显示主档面板" };
  }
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
    const errText = sanitizeText(await openPanel.locator("p.error[role='alert']").first().innerText().catch(() => ""));
    return { ok: false, reason: `读取案件主档失败：${errText || "未知错误"}` };
  }
  if (await openPanel.locator("dl.facts").first().isVisible().catch(() => false)) {
    return { ok: true, reason: "工作区已存在案件主档" };
  }
  const createBtn = openPanel.getByRole("button", { name: /建立主档|Create case record|New case/i }).first();
  if (!(await createBtn.isVisible().catch(() => false)) || !(await createBtn.isEnabled().catch(() => false))) {
    const emptyText = sanitizeText(await openPanel.locator("p.empty").first().innerText().catch(() => ""));
    return { ok: false, reason: emptyText ? `未能建立主档（${emptyText}，可能缺少管理员权限）` : "未能找到可用的建立主档入口（可能缺少管理员权限）" };
  }
  await createBtn.click({ timeout: 30_000 });
  const form = openPanel.locator("form.form").first();
  await form.waitFor({ state: "visible", timeout: 30_000 });
  await form.getByRole("textbox", { name: /^(?:案件名称|Case name)$/i }).fill(FICTIONAL_CASE_NAME);
  await form.getByRole("textbox", { name: /^(?:债务人|Debtor)$/i }).fill(FICTIONAL_DEBTOR);
  await form.getByRole("textbox", { name: /^(?:管理人|Administrator)$/i }).fill(FICTIONAL_ADMIN);
  await form.getByLabel(/^(?:裁定受理日|Acceptance date)$/i).fill("2026-01-15");
  await form.getByLabel(/^(?:申报截止日|Filing deadline)$/i).fill("2026-12-31");
  await form.getByRole("textbox", { name: /逾期补充申报审查费标准|Late supplemental filing review fee/i }).fill(FICTIONAL_FEE_STANDARD);
  await form.getByRole("button", { name: /保存主档|Save case record|Save case/i }).click();
  await openPanel.locator("dl.facts").first().waitFor({ state: "visible", timeout: 60_000 });
  return { ok: true, reason: "已建立虚构案件主档" };
}

async function openFilingLinksPanel(page: Page, baseUrl: string, slug: string): Promise<boolean> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=collect`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  const ready = page.locator("#claims-token-title, .locked, .panel-col .view-tabs");
  await ready.first().waitFor({ state: "visible", timeout: 120_000 });
  const filingTab = page.getByRole("tab", { name: /申报链接|filing links/i }).first();
  if (await filingTab.isVisible().catch(() => false)) {
    const selected = await filingTab.getAttribute("aria-selected");
    if (selected !== "true") await filingTab.click();
  }
  await page.locator("#claims-token-title, .locked").first().waitFor({ state: "visible", timeout: 60_000 });
  return page.locator("#claims-token-title").first().isVisible().catch(() => false);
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

async function ensureFictionalRoster(page: Page, baseUrl: string, slug: string): Promise<{ count: number; imported: boolean; reason: string }> {
  if (!(await openFilingLinksPanel(page, baseUrl, slug))) {
    return { count: 0, imported: false, reason: "无法打开申报链接管理页" };
  }
  const initialState = await waitForTokenListSettled(page);
  if (initialState === "error") {
    const errText = sanitizeText(await page.locator(".status.error[role='alert']").first().innerText().catch(() => ""));
    return { count: 0, imported: false, reason: `读取债权人名册失败：${errText || "未知错误"}` };
  }
  const existing = initialState === "rows" ? await page.locator(".list .row").count() : 0;
  if (existing >= 2) {
    return { count: existing, imported: false, reason: `工作区已有 ${existing} 条债权人名册记录` };
  }

  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=roster`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  const importReady = page.locator("#claims-import-title, .locked");
  await importReady.first().waitFor({ state: "visible", timeout: 120_000 });
  if (!(await page.locator("#claims-import-title").first().isVisible().catch(() => false))) {
    return { count: existing, imported: false, reason: "无法打开名册与账面导入页" };
  }
  const fileInput = page.locator("input.file-input").first();
  await fileInput.setInputFiles({
    name: "qa-fictional-roster.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(FICTIONAL_ROSTER_CSV, "utf8"),
  });
  const confirmBtn = page.getByRole("button", { name: /确认映射并导入|Confirm mapping and import/i }).first();
  await confirmBtn.waitFor({ state: "visible", timeout: 30_000 });
  await confirmBtn.click();
  const outcome = page.locator(".status").first();
  await outcome.waitFor({ state: "visible", timeout: 60_000 });
  const statusText = sanitizeText(await outcome.innerText().catch(() => ""));
  if (await page.locator(".status.error").first().isVisible().catch(() => false)) {
    return { count: existing, imported: false, reason: `导入虚构债权人失败：${statusText}` };
  }

  if (!(await openFilingLinksPanel(page, baseUrl, slug))) {
    return { count: existing, imported: true, reason: "导入后无法重新打开申报链接管理页" };
  }
  const afterState = await waitForTokenListSettled(page);
  if (afterState === "error") {
    const errText = sanitizeText(await page.locator(".status.error[role='alert']").first().innerText().catch(() => ""));
    return { count: existing, imported: true, reason: `导入后读取债权人名册失败：${errText || "未知错误"}` };
  }
  const afterCount = afterState === "rows" ? await page.locator(".list .row").count() : 0;
  return { count: afterCount, imported: true, reason: `已导入虚构债权人，当前共 ${afterCount} 条` };
}

async function revokeFirstActiveToken(row: ReturnType<Page["locator"]>, page: Page): Promise<boolean> {
  const revokeBtn = row.getByRole("button", { name: /作废|revoke/i }).first();
  if (!(await revokeBtn.isVisible().catch(() => false))) return false;
  page.once("dialog", (dialog) => { void dialog.accept(); });
  await revokeBtn.click();
  await revokeBtn.waitFor({ state: "hidden", timeout: 30_000 }).catch(() => undefined);
  return true;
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
  let portalContext: BrowserContext | null = null;
  let mintedRow: ReturnType<Page["locator"]> | null = null;
  let mintedPortalPath: string | null = null;
  let tokenRevoked = false;

  page.on("requestfailed", (request) => failedRequests.push(`${request.method()} ${safePath(request.url())}`));
  page.on("response", (response) => {
    if (response.status() >= 400) {
      failedRequests.push(`${response.request().method()} ${safePath(response.url())} (${response.status()})`);
    }
    const elapsed = response.request().timing().responseEnd;
    if (elapsed > 5000) slowRequests.push(`${response.request().method()} ${safePath(response.url())} ${Math.round(elapsed)}ms`);
  });

  try {
    const login = await loginWithPassword(page, email, password, { timeoutMs: 180_000 });
    if (!login.ok) throw new Error("QA portal login failed");

    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await waitForWorkspaceHome(page, slug);

    // 1. 检查或安装破产案件模板
    const caseEntry = page.locator("a.case-open").first();
    if (await caseEntry.isVisible().catch(() => false)) {
      checks.push({ name: "安装破产案件模板", result: "通过", reason: "工作区已存在案件工作台入口" });
    } else {
      const fromTemplateBtn = page.locator("button.qa-seed").first();
      if (!(await fromTemplateBtn.isVisible().catch(() => false))) {
        checks.push({ name: "安装破产案件模板", result: "未测及", reason: "工作区首页未显示从模板创建入口" });
      } else if (!(await fromTemplateBtn.isEnabled().catch(() => false))) {
        checks.push({ name: "安装破产案件模板", result: "未测及", reason: "从模板创建按钮被禁用（可能缺少管理员权限）" });
      } else {
        await fromTemplateBtn.click();
        await page.locator("section.templates h1").waitFor({ state: "visible", timeout: 60_000 });
        // 等待模板加载态消失，避免把“加载模板中…”误判为“未找到破产案件模板”。
        const loadingState = page.locator("section.templates .state").filter({ hasText: /加载模板中|Loading templates/i }).first();
        await loadingState.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => undefined);
        const templateOutcome = page.locator("button.use-template, .state.error, section.templates .state").first();
        await templateOutcome.waitFor({ state: "visible", timeout: 60_000 });
        const templateError = page.locator("section.templates .state.error").first();
        if (await templateError.isVisible().catch(() => false)) {
          checks.push({
            name: "安装破产案件模板",
            result: "不符",
            reason: `模板加载失败：${sanitizeText(await templateError.innerText().catch(() => ""))}`,
          });
        } else {
          const bankruptcyBtn = page.locator("button.use-template").filter({ hasText: /破产|bankruptcy/i }).first();
          if (await bankruptcyBtn.isVisible().catch(() => false)) {
            if (await bankruptcyBtn.isEnabled().catch(() => false)) {
              const sampleRadio = page.locator('section.templates input[type="radio"][name="sample-data"]').first();
              if (await sampleRadio.isVisible().catch(() => false) && await sampleRadio.isEnabled().catch(() => false)) {
                await sampleRadio.check().catch(() => undefined);
              }
              page.once("dialog", (dialog) => { void dialog.accept(); });
              await bankruptcyBtn.click();
              await page.waitForURL((url) => !url.pathname.endsWith("/templates"), { timeout: 120_000 });
              checks.push({ name: "安装破产案件模板", result: "通过", reason: "已从模板创建并离开模板页" });
            } else {
              checks.push({ name: "安装破产案件模板", result: "未测及", reason: "破产案件模板按钮不可用" });
            }
          } else {
            const count = await page.locator("button.use-template").count();
            const labels = (await page.locator("button.use-template strong").allInnerTexts())
              .map((text) => sanitizeText(text))
              .slice(0, 8)
              .join("、");
            checks.push({
              name: "安装破产案件模板",
              result: count === 0 ? "未测及" : "不符",
              reason: count === 0
                ? "模板列表为空（当前工作区尚未配置任何模板）"
                : `模板列表中未找到破产案件模板（共 ${count} 项：${labels}）`,
            });
          }
        }
      }
    }

    // 1.5 若存在多装的重复破产债权管理台账，通过产品「删除」按钮移入回收站并核对 Trash
    const dupCleanup = await cleanupDuplicateBankruptcyWorkbooks(page, baseUrl, slug).catch((err) => ({
      moved: 0,
      verifiedInTrash: false,
      detail: `清理重复台账失败：${sanitizeText(err instanceof Error ? err.message : String(err))}`,
    }));
    checks.push({
      name: "清理多余重复模板工作簿（移入回收站）",
      result: dupCleanup.verifiedInTrash ? "通过" : "不符",
      reason: dupCleanup.detail,
    });

    // 2. 幂等准备虚构案件主档与 2-3 条虚构债权人名册，再进入申报链接管理
    const casePrep = await ensureFictionalCase(page, baseUrl, slug);
    checks.push({
      name: "虚构案件主档准备",
      result: casePrep.ok ? "通过" : "未测及",
      reason: casePrep.reason,
    });

    const rosterPrep = await ensureFictionalRoster(page, baseUrl, slug);
    checks.push({
      name: "虚构债权人名册导入",
      result: rosterPrep.count >= 2 ? "通过" : "不符",
      reason: rosterPrep.reason,
    });

    const tokenTitle = page.locator("#claims-token-title").first();
    let probePath = `/claims/${encodeURIComponent(slug)}/invalid-qa-probe`;
    let usingRealLink = false;

    if (await tokenTitle.isVisible().catch(() => false)) {
      const listState = await waitForTokenListSettled(page);
      if (listState === "rows") {
        const firstRow = page.locator(".list .row").first();
        const issueBtn = firstRow.locator("button.primary").first();
        if (await issueBtn.isEnabled().catch(() => false)) {
          await issueBtn.click();
          const onceCode = page.locator(".once code").first();
          await onceCode.waitFor({ state: "visible", timeout: 60_000 });
          const rawLink = (await onceCode.innerText()).trim();
          const parsed = new URL(rawLink, baseUrl);
          if (!parsed.pathname.startsWith(`/claims/${encodeURIComponent(slug)}/`)) {
            throw new Error("签发出的申报链接路径不符合预期");
          }
          mintedRow = firstRow;
          mintedPortalPath = parsed.pathname;
          probePath = parsed.pathname;
          usingRealLink = true;
        }
      }
    }

    // 3. 在独立未登录上下文核查真实申报门户（仅核查人机验证之前可见内容，不绕过 Turnstile）
    portalContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
    const portalPage = await portalContext.newPage();
    await portalPage.goto(`${baseUrl}${probePath}`, { waitUntil: "domcontentloaded", timeout: 120_000 });

    if (usingRealLink && mintedPortalPath) {
      await portalPage.locator('input[data-claim-identity="name"], section.warning[role="alert"]').first().waitFor({ state: "visible", timeout: 60_000 });
      const checkingLinkStatus = portalPage.locator('section.card p[role="status"]').filter({
        hasText: /正在读取申报链接状态|Checking filing link/i,
      }).first();
      await checkingLinkStatus.waitFor({ state: "hidden", timeout: 60_000 }).catch(() => undefined);
      await portalPage.waitForFunction(() => {
        if (document.querySelector('section.warning[role="alert"]')) return true;
        const hasScript = Boolean(document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]'));
        const hasInput = Boolean(document.querySelector('input[name="cf-turnstile-response"]'));
        const hasIframe = Boolean(document.querySelector('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile'));
        const hasWidgetSlot = Array.from(document.querySelectorAll('section[aria-label] div'))
          .some((el) => el.childElementCount > 0 && el.closest("section")?.getAttribute("aria-label")?.match(/核验身份|Verify identity/i));
        return hasScript || hasInput || hasIframe || hasWidgetSlot;
      }, { timeout: 30_000 }).catch(() => undefined);
      const nameInput = portalPage.locator('input[data-claim-identity="name"]').first();
      const codeInput = portalPage.locator('input[data-claim-identity="code"]').first();
      if (await nameInput.isVisible().catch(() => false) && await codeInput.isVisible().catch(() => false)) {
        const headingText = sanitizeText((await portalPage.locator("header.hero h1").first().innerText().catch(() => "")).trim());
        const nameRequired = await nameInput.locator("xpath=ancestor::label[1]//span[contains(@class,'required-mark')]").isVisible().catch(() => false);
        const codeRequired = await codeInput.locator("xpath=ancestor::label[1]//span[contains(@class,'required-mark')]").isVisible().catch(() => false);
        checks.push({
          name: "人机验证前案件标题",
          result: headingText.length > 0 ? "通过" : "不符",
          reason: headingText.length > 0 ? `标题正常显示：${headingText}` : "未渲染案件标题",
        });
        checks.push({
          name: "身份核验必填星号",
          result: nameRequired && codeRequired ? "通过" : "不符",
          reason: nameRequired && codeRequired ? "姓名与唯一识别码均显示必填星号" : "至少一项缺少必填星号",
        });

        await nameInput.fill("虚构债权人甲有限公司");
        await codeInput.fill("91000000MA0QA0011X");
        const openBtn = portalPage.getByRole("button", { name: /进入申报|Open filing/i }).first();
        const openDisabled = await openBtn.isDisabled().catch(() => false);
        // Turnstile 现代版本可能使用 closed Shadow DOM，检查脚本标签、hidden response input、iframe 或非空容器。
        const turnstileState = await portalPage.evaluate(() => {
          const hasScript = Boolean(document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]'));
          const hasInput = Boolean(document.querySelector('input[name="cf-turnstile-response"]'));
          const hasIframe = Boolean(document.querySelector('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile'));
          const hasWidgetSlot = Array.from(document.querySelectorAll('section[aria-label] div'))
            .some((el) => el.childElementCount > 0 && el.closest("section")?.getAttribute("aria-label")?.match(/核验身份|Verify identity/i));
          return { hasScript, hasInput, hasIframe, hasWidgetSlot };
        });
        const turnstilePresent = turnstileState.hasScript || turnstileState.hasInput || turnstileState.hasIframe || turnstileState.hasWidgetSlot;
        checks.push({
          name: "人机验证前门控状态",
          result: openDisabled && turnstilePresent ? "通过" : "不符",
          reason: openDisabled && turnstilePresent
            ? "未完成 Turnstile 时进入申报按钮保持禁用且已挂载人机验证"
            : `openDisabled=${openDisabled}, turnstile=${JSON.stringify(turnstileState)}`,
        });

        // 清空虚构输入后再拍打码截图，避免无关表单值进入产物。
        await nameInput.fill("");
        await codeInput.fill("");
        await captureViewportShots(portalPage, screenshots);
        const turnstileNote = turnstilePresent ? "生产身份核验受 Turnstile 门控，未自动绕过（已在 CI 用官方测试密钥实测）" : "未在生产自动提交真实核验会话";
        checks.push({ name: "未缴费提示与收费标准", result: "未测及", reason: turnstileNote });
        checks.push({ name: "已缴状态", result: "未测及", reason: turnstileNote });
        checks.push({ name: "债权转让标注", result: "未测及", reason: turnstileNote });
        checks.push({ name: "临时表决权", result: "未测及", reason: "需要 Hosted Business 名册会议夹具（已在 CI 实测）" });
      } else {
        const alertText = sanitizeText(await portalPage.locator('section.warning[role="alert"]').first().innerText().catch(() => ""));
        checks.push({ name: "身份核验必填星号", result: "不符", reason: `打开临时申报链接后未显示身份核验表单：${alertText}` });
        await captureViewportShots(portalPage, screenshots);
      }

      // 作废前用无登录、无缓存的独立上下文复测。异常仍由外层 finally 作废测试链接。
      for (let sample = 1; sample <= 3; sample++) {
        await probeClaimsEntry(browser, mintedPortalPath, "active");
      }
      checks.push({ name: "弱网申报入口与中文切换（未提交）", result: "通过" });

      // 作废临时测试链接并核对失效提示
      if (mintedRow) {
        tokenRevoked = await revokeFirstActiveToken(mintedRow, page);
      }
      if (tokenRevoked) {
        await portalPage.goto(`${baseUrl}${mintedPortalPath}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
        const alert = portalPage.locator('section.warning[role="alert"]').first();
        await alert.waitFor({ state: "visible", timeout: 60_000 });
        const alertText = await alert.innerText();
        checks.push({
          name: "失效申报链接提示",
          result: /无效|已作废|不存在|替换|invalid|revoked/i.test(alertText) ? "通过" : "不符",
          reason: sanitizeText(alertText),
        });
      } else {
        checks.push({ name: "失效申报链接提示", result: "未测及", reason: "未能自动作废临时测试链接" });
      }
    } else {
      checks.push({ name: "身份核验必填星号", result: "未测及", reason: "案件工作台当前无可用债权人名册记录或无签发权限" });
      checks.push({ name: "未缴费提示与收费标准", result: "未测及", reason: "需先签发申报链接并完成身份核验" });
      checks.push({ name: "已缴状态", result: "未测及", reason: "需先建立申报记录并登记缴费" });
      checks.push({ name: "债权转让标注", result: "未测及", reason: "需先建立转让数据" });
      checks.push({ name: "临时表决权", result: "未测及", reason: "需要 Hosted Business 名册会议夹具" });
      const alert = portalPage.locator('section.warning[role="alert"]').first();
      await alert.waitFor({ state: "visible", timeout: 60_000 });
      const alertText = await alert.innerText();
      checks.push({
        name: "失效申报链接提示",
        result: /无效|已作废|不存在|invalid|revoked/i.test(alertText) ? "通过" : "不符",
        reason: sanitizeText(alertText),
      });
      await captureViewportShots(portalPage, screenshots);
    }
  } finally {
    if (mintedRow && !tokenRevoked) {
      await revokeFirstActiveToken(mintedRow, page).catch(() => false);
    }
    if (portalContext) {
      await portalContext.close().catch(() => undefined);
    }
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
  expect(checks.filter(({ result }) => result === "不符").map(({ name }) => name), "存在不符项，详见 summary").toEqual([]);
});
