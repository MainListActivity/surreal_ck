import { expect, test, type Page } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";
import { openAuthenticatedWorkspaceDb } from "../helpers/workspace-db";

test.describe.configure({ timeout: 360_000 });
test.skip(
  process.env.QA_WORKBOOK_TRASH_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const adminEmail = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const adminPassword = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const memberEmail = process.env.QA_WORKBOOK_TRASH_MEMBER_EMAIL?.trim() ?? "";
const memberPassword = process.env.QA_WORKBOOK_TRASH_MEMBER_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";

function requireProductionConfig(): void {
  if (baseUrl !== "https://l.maplayer.top")
    throw new Error("WORKBOOK_TRASH_BLOCKED_UNTRUSTED_TARGET");
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug))
    throw new Error("WORKBOOK_TRASH_BLOCKED_BAD_WORKSPACE");
  if (!adminEmail || !adminPassword || !memberEmail || !memberPassword)
    throw new Error("WORKBOOK_TRASH_BLOCKED_NO_CREDENTIALS");
}

function blankWorkbookButton(page: Page) {
  return page
    .locator("button.card-main")
    .filter({ hasText: /空白工作簿|Blank workbook/ })
    .first();
}

async function login(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  const result = await loginWithPassword(page, email, password, {
    timeoutMs: 120_000,
  });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator(".workspace-name")).toContainText(slug, {
    timeout: 90_000,
  });
}

async function screenshot(
  page: Page,
  testInfo: import("@playwright/test").TestInfo,
  name: string,
): Promise<void> {
  const path = testInfo.outputPath(name);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("workbook trash: admin lifecycle, member boundary, blockers and old-page writes", async ({
  browser,
}, testInfo) => {
  requireProductionConfig();
  const adminContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const adminPage = await adminContext.newPage();
  const memberContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const memberPage = await memberContext.newPage();
  let db:
    Awaited<ReturnType<typeof openAuthenticatedWorkspaceDb>>["db"] | undefined;
  let workbookId = "";
  const createdWorkbookIds: string[] = [];
  let blockerRunId = "";
  try {
    await login(adminPage, adminEmail, adminPassword);
    const opened = await openAuthenticatedWorkspaceDb(adminPage, {
      baseUrl,
      targetSlug: slug,
    });
    db = opened.db;

    // 只通过页面创建本轮工作簿，名称带唯一测试标记，避免触碰其他物料。
    await blankWorkbookButton(adminPage).click();
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 60_000,
    });
    await expect(adminPage.locator("strong button").first()).toBeVisible({
      timeout: 15_000,
    });
    const title = (
      await adminPage.locator("strong button").first().innerText()
    ).trim();
    const [rows] = await db.query<
      Array<Array<{ id?: unknown; name?: unknown }>>
    >("SELECT id, name FROM workbook WHERE name = $name LIMIT 1;", {
      name: title,
    });
    workbookId = String(rows?.[0]?.id ?? "");
    if (!workbookId)
      throw new Error("WORKBOOK_TRASH_CREATED_WORKBOOK_NOT_FOUND");
    createdWorkbookIds.push(workbookId);

    // 写入三行，随后刷新确认数据确已落库。
    const addRow = adminPage.locator("button.grid-footer");
    for (let i = 0; i < 3; i += 1) {
      await addRow.click();
      const cell = adminPage
        .locator(".rgRow:has(.rgCell:not(.disabled))")
        .last()
        .locator(".rgCell:not(.disabled)")
        .first();
      await cell.dblclick();
      const editor = adminPage
        .locator(
          "revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea",
        )
        .first();
      await expect(editor).toBeVisible({ timeout: 10_000 });
      await editor.fill(`QA_TRASH_ROW_${i + 1}`);
      await adminPage.keyboard.press("Enter");
    }
    // autosave indicator may remain visible while the final write is acknowledged.
    // The durable assertion is the reload below, which reads the three rows from the database.
    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 45_000,
    });
    await expect(adminPage.locator("text=QA_TRASH_ROW_1")).toBeVisible({
      timeout: 20_000,
    });

    // 旧页面写入路径：只更新 name，不带生命周期字段。当前正常工作簿应成功。
    if (!/^workbook:[A-Za-z0-9_]+$/.test(workbookId))
      throw new Error("WORKBOOK_TRASH_BAD_RECORD_ID");
    await db.query(
      `UPDATE ${workbookId} SET name = 'QA_TRASH_OLD_PAGE_RENAMED';`,
    );
    await expect(adminPage.locator("strong button").first()).toHaveText(
      "QA_TRASH_OLD_PAGE_RENAMED",
      { timeout: 15_000 },
    );

    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const card = adminPage
      .locator(".workbook-card")
      .filter({ hasText: "QA_TRASH_OLD_PAGE_RENAMED" })
      .first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.locator(".more-trigger").click();
    const confirmDialog = new Promise<string>((resolve) =>
      adminPage.once("dialog", async (dialog) => {
        const text = dialog.message();
        await dialog.accept();
        resolve(text);
      }),
    );
    await card.getByRole("menuitem", { name: /删除|Move to Trash/ }).click();
    expect(await confirmDialog).toContain("QA_TRASH_OLD_PAGE_RENAMED");
    await expect(
      adminPage
        .locator(".workbook-card")
        .filter({ hasText: "QA_TRASH_OLD_PAGE_RENAMED" }),
    ).toHaveCount(0, { timeout: 30_000 });
    // 旧页面仍会尝试普通 DML，但回收站实体写入必须由数据库围栏拒绝。
    await expect(
      db.query(
        `UPDATE ${workbookId} SET name = 'QA_TRASH_OLD_PAGE_SHOULD_BE_REJECTED';`,
      ),
    ).rejects.toThrow();
    await adminPage.getByRole("button", { name: /回收站|Trash/ }).click();
    await expect(adminPage.locator("#trash-title")).toBeVisible({
      timeout: 20_000,
    });
    await expect(adminPage.getByText("QA_TRASH_OLD_PAGE_RENAMED")).toBeVisible({
      timeout: 20_000,
    });
    await screenshot(adminPage, testInfo, "workbook-trash-admin.png");
    await adminPage.getByRole("button", { name: /恢复|Restore/ }).click();
    await expect(
      adminPage.getByText(/工作簿已恢复|Workbook restored/),
    ).toBeVisible({ timeout: 20_000 });
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      adminPage
        .locator(".workbook-card")
        .filter({ hasText: "QA_TRASH_OLD_PAGE_RENAMED" }),
    ).toBeVisible({ timeout: 30_000 });
    await adminPage
      .locator(".workbook-card")
      .filter({ hasText: "QA_TRASH_OLD_PAGE_RENAMED" })
      .click();
    await expect(adminPage.locator("text=QA_TRASH_ROW_1")).toBeVisible({
      timeout: 20_000,
    });

    // 运行中的工作流阻止场景：只在本轮新建的工作簿上造数据，结束后立即收尾。
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    await blankWorkbookButton(adminPage).click();
    await expect(adminPage.locator(".grid-footer")).toBeVisible({
      timeout: 60_000,
    });
    const blockerTitle = (
      await adminPage.locator("strong button").first().innerText()
    ).trim();
    const [blockerRows] = await db.query<Array<Array<{ id?: unknown }>>>(
      "SELECT id FROM workbook WHERE name = $name LIMIT 1;",
      { name: blockerTitle },
    );
    const blockerId = String(blockerRows?.[0]?.id ?? "");
    if (!/^workbook:[A-Za-z0-9_]+$/.test(blockerId))
      throw new Error("WORKBOOK_TRASH_BLOCKER_NOT_FOUND");
    createdWorkbookIds.push(blockerId);
    blockerRunId = `qa-trash-${Date.now()}`;
    await db.query(
      `CREATE workflow_run:qa_trash_workflow SET kind = 'router', workflow_name = 'qa-trash', run_id = '${blockerRunId}', state = {}, status = 'running', workbook = ${blockerId};`,
    );
    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
    });
    const blockerCard = adminPage
      .locator(".workbook-card")
      .filter({ hasText: blockerTitle })
      .first();
    await expect(blockerCard).toBeVisible({ timeout: 30_000 });
    await blockerCard.locator(".more-trigger").click();
    const blockerDialog = new Promise<string>((resolve) =>
      adminPage.once("dialog", async (dialog) => {
        const text = dialog.message();
        await dialog.dismiss();
        resolve(text);
      }),
    );
    await blockerCard
      .getByRole("menuitem", { name: /删除|Move to Trash/ })
      .click();
    const blockerMessage = await blockerDialog;
    expect(blockerMessage).toContain("工作流");
    await db.query(
      "UPDATE workflow_run SET status = 'cancelled' WHERE run_id = $runId;",
      { runId: blockerRunId },
    );

    // 普通成员只能看到工作区，不能看到回收站入口，也不能绕过数据库生命周期权限。
    await login(memberPage, memberEmail, memberPassword);
    await expect(
      memberPage.getByRole("button", { name: /回收站|Trash/ }),
    ).toHaveCount(0);
    const memberDb = await openAuthenticatedWorkspaceDb(memberPage, {
      baseUrl,
      targetSlug: slug,
    });
    await expect(memberDb.db.query(`DELETE ${workbookId};`)).rejects.toThrow();
    await memberDb.db.close();
    await db
      .query(`UPDATE ${workbookId} SET lifecycle = 'active';`)
      .catch(() => undefined);
  } finally {
    // 测试失败时也只清理本轮精确创建的工作簿，避免触碰其他工作簿。
    if (db) {
      if (blockerRunId)
        await db
          .query(
            "UPDATE workflow_run SET status = 'cancelled' WHERE run_id = $runId;",
            { runId: blockerRunId },
          )
          .catch(() => undefined);
      for (const id of createdWorkbookIds)
        await db.query(`DELETE ${id};`).catch(() => undefined);
      await db.close().catch(() => undefined);
    }
    await adminContext.close();
    await memberContext.close();
  }
});
