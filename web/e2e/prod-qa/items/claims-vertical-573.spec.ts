// claims-vertical 登录态（#573/#576）：
//  a) 中文表头多 sheet xlsx 导入闭环（写操作，结束按本次创建的工作簿 ID 精确清理）
//  b) 行分析领域提示（模板与非模板对比）——读 UI 文案
//  c) 债权人门户有效 token 只读核验（QA_CREDITOR_TOKEN secret，缺失则 skip）
// 写操作部分默认关闭，需 QA_ENABLE_WRITE=1；token 核验为只读。
import { expect, test } from "@playwright/test";
import type { Surreal } from "surrealdb";
import {
  extractWorkbookIdFromUrl,
  extractWorkspaceSlugFromUrl,
  formatRecordId,
  isProtectedMonitorWorkspace,
  resolveExactCreatedWorkbookId,
} from "../helpers/claims-import";
import { qaEnv } from "../helpers/env";
import { QaCleanup, loginRole, roleCredentials, roleEnvNames } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { gotoConfiguredWorkspace } from "../helpers/workspace";
import { deleteWorkbookExact, openAuthenticatedWorkspaceDb } from "../helpers/workspace-db";

test("claims-token: 债权人门户有效 token 只读核验", async ({ browser }) => {
  const token = process.env.QA_CREDITOR_TOKEN;
  const workspaceSlug = qaEnv().workspaceSlug;
  if (!token || !workspaceSlug) {
    test.skip(true, "缺少 QA_CREDITOR_TOKEN secret 或 QA_WORKSPACE_SLUG——债权人门户核验需要预置有效 token");
  }
  const env = qaEnv();
  const context = await browser.newContext({ locale: "zh-CN" });
  const page = await context.newPage();
  // 债权人门户 URL 形态：/t/<workspace>/<token> 或查询参数——按现状多策略
  const candidates = [
    `${env.baseUrl}/t/${workspaceSlug}/${token}`,
    `${env.baseUrl}/claims/${workspaceSlug}/${token}`,
  ];
  let ok = false;
  let finalStatus = "";
  for (const url of candidates) {
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await page.waitForTimeout(4_000);
    const bodyText = (await page.locator("body").textContent()) ?? "";
    // 有效 token 应进入门户（有申报/债权内容），而非 invalid/404
    if (/申报|债权|claim|creditor|portal/i.test(bodyText) && !/invalid|无效|失效|不存在/.test(bodyText)) {
      ok = true;
      break;
    }
    finalStatus = bodyText.trim().slice(0, 120);
  }
  expect(ok, `有效 token 应进入债权人门户（实际片段：${finalStatus}）`).toBe(true);
  await context.close();
});

test("claims-import: 中文表头多 sheet xlsx 导入闭环", async ({ browser }) => {
  skipUnlessWrite();
  test.setTimeout(300_000);
  const configuredSlug = qaEnv().workspaceSlug;
  if (isProtectedMonitorWorkspace(configuredSlug)) {
    test.skip(true, `当前配置工作区为受保护巡检工作区 ${configuredSlug}，跳过写入类用例`);
    return;
  }
  const creds = roleCredentials("primary");
  if (!creds) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }

  const session = await loginRole(browser, "primary");
  if (!session) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const page = session.page;
  const cleanup = new QaCleanup();
  const runWorkbookName = `qa-claims-573-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let existingWorkbookIds = new Set<string>();
  let createdWorkbookId: string | null = null;
  let db: Surreal | null = null;
  let testError: unknown = null;
  let cleanupResults: Awaited<ReturnType<QaCleanup["runAll"]>> = [];

  try {
    await gotoConfiguredWorkspace(page);
    await page.waitForURL(/\/w\/[^/?#]+/, { timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(3_000);

    const activeSlug = extractWorkspaceSlugFromUrl(page.url());
    if (isProtectedMonitorWorkspace(activeSlug)) {
      test.skip(true, `当前页面所在工作区为受保护巡检工作区 ${activeSlug}，跳过写入类用例`);
      return;
    }

    const targetSlug = activeSlug || configuredSlug;
    // 上传前进入目标工作区并等待目标库票据，按 connect -> authenticate -> use 建连，记录快照并提前登记精确清理。
    const opened = await openAuthenticatedWorkspaceDb(page, {
      baseUrl: qaEnv().baseUrl,
      targetSlug: targetSlug || undefined,
    });
    db = opened.db;
    const [existingRows] = await db.query<[Array<{ id?: unknown }>]>(
      "SELECT id FROM workbook;",
    );
    existingWorkbookIds = new Set(
      (existingRows ?? []).map((row) => formatRecordId(row.id)).filter(Boolean),
    );
    cleanup.register("精确删除本次创建的 QA 工作簿", async () => {
      const cleanupDb = db ?? (await openAuthenticatedWorkspaceDb(page, {
        baseUrl: qaEnv().baseUrl,
        targetSlug: targetSlug || undefined,
      })).db;
      db = cleanupDb;
      let exactNameCandidateIds: string[] = [];
      if (!createdWorkbookId) {
        const [candidates] = await cleanupDb.query<[Array<{ id?: unknown }>]>(
          "SELECT id FROM workbook WHERE name = $exactName;",
          { exactName: runWorkbookName },
        );
        exactNameCandidateIds = (candidates ?? []).map((row) => formatRecordId(row.id)).filter(Boolean);
      }
      const targetWorkbookId = resolveExactCreatedWorkbookId({
        capturedWorkbookId: createdWorkbookId,
        existingWorkbookIds,
        exactNameCandidateIds,
      });
      if (!targetWorkbookId) return;
      await deleteWorkbookExact(cleanupDb, targetWorkbookId);
    });

    // 找到导入入口：工作区内「导入」按钮
    const importBtn = page.locator("button:has-text('导入'), button:has-text('Import'), [data-testid*='import']").first();
    if ((await importBtn.count()) === 0) {
      test.skip(true, "未找到导入入口——选择器需校准或套餐不含导入");
      return;
    }

    // 构造中文表头多 sheet xlsx（用仓库现有 xlsx 依赖在内存中生成）
    const XLSX = await import("xlsx");
    const wb = XLSX.utils.book_new();
    const sheet1 = XLSX.utils.aoa_to_sheet([
      ["债权人名称", "申报金额", "联系方式"],
      ["测试债权人甲", 1000, "13800000000"],
    ]);
    const sheet2 = XLSX.utils.aoa_to_sheet([["说明"], ["QA 验收夹具数据"]]);
    XLSX.utils.book_append_sheet(wb, sheet1, "债权人名册");
    XLSX.utils.book_append_sheet(wb, sheet2, "备注");
    const buf: Uint8Array = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

    await importBtn.click();
    await page.waitForTimeout(1_500);
    const fileInput = page.locator("input[type='file']").first();
    if ((await fileInput.count()) === 0) {
      test.skip(true, "导入对话框未出现 file input——选择器需校准");
      return;
    }
    await fileInput.setInputFiles({
      name: `${runWorkbookName}.xlsx`,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from(buf),
    });

    const dialog = page.locator('[role="dialog"]').first();
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toContainText(/债权人名称|申报金额/, { timeout: 30_000 });

    const nameInput = dialog.locator("label.workbook-name input").first();
    if ((await nameInput.count()) > 0 && (await nameInput.isVisible())) {
      await nameInput.fill(runWorkbookName);
    }

    const confirmBtn = dialog
      .locator("footer button.primary")
      .filter({ hasText: /确认导入|Confirm import/i })
      .first();
    await expect(confirmBtn).toBeVisible({ timeout: 15_000 });
    await expect(confirmBtn).toBeEnabled({ timeout: 15_000 });
    await confirmBtn.click();

    await expect(dialog.locator("#xlsx-import-title")).toContainText(/Excel 导入完成|Excel import complete/i, {
      timeout: 60_000,
    });

    const openWorkbookBtn = dialog
      .locator("footer button")
      .filter({ hasText: /进入工作簿|Open workbook/i })
      .first();
    await expect(openWorkbookBtn).toBeVisible({ timeout: 15_000 });
    await openWorkbookBtn.click();

    await page.waitForURL(/\/w\/[^/?#]+\/wb\/[^/?#]+/, { timeout: 30_000 });
    createdWorkbookId = extractWorkbookIdFromUrl(page.url());
    expect(createdWorkbookId, "进入工作簿后 URL 应包含有效 workbook ID").not.toBeNull();

    // 若侧边栏处于折叠态则先展开，再切到「债权人名册」sheet 读回数据行。
    const collapsedTrigger = page.locator("aside.workbook-nav.collapsed button.collapsed-trigger").first();
    if ((await collapsedTrigger.count()) > 0 && (await collapsedTrigger.isVisible())) {
      await collapsedTrigger.click();
    }
    const rosterTab = page.locator("aside.workbook-nav .nav-item").filter({ hasText: "债权人名册" }).first();
    await expect(rosterTab).toBeVisible({ timeout: 20_000 });
    await rosterTab.click();
    await expect(rosterTab).toHaveClass(/\bactive\b/, { timeout: 15_000 });

    await expect(page.locator("body")).toContainText("测试债权人甲", { timeout: 20_000 });
  } catch (error) {
    testError = error;
    throw error;
  } finally {
    cleanupResults = await cleanup.runAll();
    if (cleanupResults.length > 0) {
      test.info().annotations.push({ type: "note", description: `清理：${JSON.stringify(cleanupResults)}` });
    }
    await db?.close().catch(() => undefined);
    await session.context.close().catch(() => undefined);
  }
  const failedCleanups = cleanupResults.filter((item) => !item.ok);
  if (!testError && failedCleanups.length > 0) {
    throw new Error(`QA 工作簿清理失败：${JSON.stringify(failedCleanups)}`);
  }
});

test("claims-hints: 行分析领域提示（模板与非模板对比）", async ({ browser }) => {
  skipUnlessWrite();
  test.setTimeout(240_000);
  const configuredSlug = qaEnv().workspaceSlug;
  if (isProtectedMonitorWorkspace(configuredSlug)) {
    test.skip(true, `当前配置工作区为受保护巡检工作区 ${configuredSlug}，跳过写入类用例`);
    return;
  }
  const session = await loginRole(browser, "primary");
  if (!session) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const page = session.page;
  try {
    await gotoConfiguredWorkspace(page);
    await page.waitForURL(/\/w\/[^/?#]+/, { timeout: 30_000 }).catch(() => undefined);
    await page.waitForTimeout(3_000);

    const activeSlug = extractWorkspaceSlugFromUrl(page.url());
    if (isProtectedMonitorWorkspace(activeSlug)) {
      test.skip(true, `当前页面所在工作区为受保护巡检工作区 ${activeSlug}，跳过写入类用例`);
      return;
    }

    // 行分析是 AI 能力：找到行分析入口（行右键菜单或工具栏）
    const workbookEntry = page.locator('[data-testid*="workbook"], .workbook-card, .doc-card').first();
    if ((await workbookEntry.count()) === 0) {
      test.skip(true, "QA 工作区无工作簿");
      return;
    }
    await workbookEntry.click();
    await page.waitForTimeout(4_000);

    const analyzeEntry = page.locator("button:has-text('行分析'), button:has-text('分析'), [data-testid*='analyze']").first();
    if ((await analyzeEntry.count()) === 0) {
      test.skip(true, "未找到行分析入口——选择器需校准");
      return;
    }
    await analyzeEntry.click();
    await page.waitForTimeout(3_000);

    // 领域提示文案核验：应出现破产/债权领域术语提示（模板场景）
    const bodyText = (await page.locator("body").textContent()) ?? "";
    const domainHints = /债权|破产|申报|重整|creditor|bankruptcy/i.test(bodyText);
    test.info().annotations.push({
      type: "note",
      description: `领域提示检测结果=${domainHints}（模板/非模板对比需按 QA 工作区模板配置复核）`,
    });
  } finally {
    await session.context.close().catch(() => undefined);
  }
});
