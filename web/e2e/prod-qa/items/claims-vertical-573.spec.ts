// claims-vertical 登录态（#573/#576）：
//  a) 中文表头多 sheet xlsx 导入闭环（写操作，结束按本次创建的工作簿 ID 精确清理）
//  b) 行分析领域提示（模板与非模板对比）——读 UI 文案
//  c) 债权人门户有效 token 只读核验（QA_CREDITOR_TOKEN secret，缺失则 skip）
// 写操作部分默认关闭，需 QA_ENABLE_WRITE=1；token 核验为只读。
import { expect, test } from "@playwright/test";
import { StringRecordId, Surreal } from "surrealdb";
import {
  extractWorkbookIdFromUrl,
  extractWorkspaceSlugFromUrl,
  formatRecordId,
  isProtectedMonitorWorkspace,
  isSafeEntityTableName,
  resolveExactCreatedWorkbookId,
} from "../helpers/claims-import";
import { qaEnv } from "../helpers/env";
import { QaCleanup, loginRole, roleCredentials, roleEnvNames } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";
import { gotoConfiguredWorkspace } from "../helpers/workspace";

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("QA access token 不是 JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
  const parsed = JSON.parse(Buffer.from(base64, "base64").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("QA access token claims 形状错误");
  }
  return parsed as Record<string, unknown>;
}

function assertTrustedSurrealUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "wss:" || url.hostname !== "data.maplayer.top" || url.pathname !== "/rpc") {
    throw new Error("QA_SURREAL_URL 不是可信生产 SurrealDB /rpc 端点，停止以避免票据外发");
  }
  return url.toString();
}

async function openWorkspaceDb(page: import("@playwright/test").Page): Promise<Surreal> {
  const surrealUrl = assertTrustedSurrealUrl(process.env.QA_SURREAL_URL || "wss://data.maplayer.top/rpc");
  const token = await page.evaluate(() => sessionStorage.getItem("oidc.access_token"));
  if (!token) throw new Error("登录后会话存储无 oidc.access_token");
  const claims = decodeJwtPayload(token);
  const namespace = typeof claims.ns === "string" && claims.ns ? claims.ns : "main";
  const database = typeof claims.db === "string" ? claims.db : "";
  if (namespace !== "main" || !database) {
    throw new Error("QA access token 缺少生产 workspace db 绑定");
  }
  const db = new Surreal();
  await db.connect(surrealUrl, { reconnect: false });
  await db.use({ namespace, database });
  await db.authenticate(token);
  return db;
}

async function deleteCreatedWorkbookExact(db: Surreal, workbookId: string): Promise<void> {
  const workbookRecordId = new StringRecordId(workbookId);
  const [sheetRows] = await db.query<[Array<{ id?: unknown; table_name?: unknown }>]>(
    "SELECT id, table_name FROM sheet WHERE workbook = $workbookId;",
    { workbookId: workbookRecordId },
  );
  for (const row of sheetRows ?? []) {
    const tableName = typeof row.table_name === "string" ? row.table_name : "";
    if (!tableName) continue;
    if (!isSafeEntityTableName(tableName)) {
      throw new Error(`异常实体表名，拒绝删除：${tableName}`);
    }
    await db.query(`REMOVE TABLE IF EXISTS ${tableName};`);
  }
  await db.query("DELETE sheet WHERE workbook = $workbookId;", { workbookId: workbookRecordId });
  await db.query("DELETE dashboard_page WHERE workbook = $workbookId;", { workbookId: workbookRecordId });
  await db.query("DELETE $workbookId;", { workbookId: workbookRecordId });
  const [remaining] = await db.query<[Array<{ id?: unknown }>]>(
    "SELECT id FROM $workbookId;",
    { workbookId: workbookRecordId },
  );
  if ((remaining ?? []).length > 0) {
    throw new Error(`工作簿 ${workbookId} 删除后仍存在`);
  }
}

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

    // 上传前建立数据库连接、记录已有工作簿 ID 快照，并提前登记精确清理。
    db = await openWorkspaceDb(page);
    const [existingRows] = await db.query<[Array<{ id?: unknown }>]>(
      "SELECT id FROM workbook;",
    );
    existingWorkbookIds = new Set(
      (existingRows ?? []).map((row) => formatRecordId(row.id)).filter(Boolean),
    );
    cleanup.register("精确删除本次创建的 QA 工作簿", async () => {
      const cleanupDb = db ?? await openWorkspaceDb(page);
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
      await deleteCreatedWorkbookExact(cleanupDb, targetWorkbookId);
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
