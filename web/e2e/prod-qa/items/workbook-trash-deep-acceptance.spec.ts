import { expect, test, type Page } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";
import {
  openAuthenticatedWorkspaceDb,
  type SurrealDbLike,
} from "../helpers/workspace-db";

test.describe.configure({ timeout: 600_000 });
test.skip(
  process.env.QA_WORKBOOK_TRASH_DEEP_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = process.env.QA_BASE_URL ?? "https://l.maplayer.top";
const email = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const password = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";
const marker = `QA_DEEP_${Date.now().toString(36)}`;

function requireConfig(): void {
  if (baseUrl !== "https://l.maplayer.top")
    throw new Error("WORKBOOK_TRASH_DEEP_UNTRUSTED_TARGET");
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug))
    throw new Error("WORKBOOK_TRASH_DEEP_BAD_WORKSPACE");
  if (!email || !password)
    throw new Error("WORKBOOK_TRASH_DEEP_NO_CREDENTIALS");
}

async function login(page: Page): Promise<void> {
  const result = await loginWithPassword(page, email, password, {
    timeoutMs: 180_000,
  });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
    timeout: 180_000,
  });
  await expect(page.locator(".workspace-name")).toContainText(slug, {
    timeout: 120_000,
  });
}

async function createBlankWorkbook(
  page: Page,
  db: SurrealDbLike,
): Promise<{
  workbookId: string;
  title: string;
  tableName: string;
  recordId: string;
}> {
  await page.getByRole("button", { name: /空白工作簿|Blank workbook/ }).click();
  await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 90_000 });
  const title = (
    await page.locator("strong button").first().innerText()
  ).trim();
  const [rows] = await db.query<Array<Array<{ id?: unknown; name?: unknown }>>>(
    "SELECT id, name FROM workbook WHERE name = $name LIMIT 1;",
    { name: title },
  );
  const workbookId = String(rows?.[0]?.id ?? "");
  if (!/^workbook:[A-Za-z0-9_]+$/.test(workbookId))
    throw new Error("WORKBOOK_TRASH_DEEP_WORKBOOK_NOT_FOUND");
  const [sheets] = await db.query<Array<Array<{ table_name?: unknown }>>>(
    "SELECT table_name FROM sheet WHERE workbook = $workbookId LIMIT 1;",
    { workbookId },
  );
  const tableName = String(sheets?.[0]?.table_name ?? "");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName))
    throw new Error("WORKBOOK_TRASH_DEEP_TABLE_NOT_FOUND");
  const [before] = await db.query<Array<Array<{ id?: unknown }>>>(
    `SELECT id FROM ${tableName};`,
  );
  const beforeIds = new Set((before ?? []).map((row) => String(row.id)));
  await db.query(`CREATE ${tableName} CONTENT {};`);
  const [after] = await db.query<Array<Array<{ id?: unknown }>>>(
    `SELECT id FROM ${tableName};`,
  );
  const recordId = (after ?? [])
    .map((row) => String(row.id))
    .find((id) => !beforeIds.has(id));
  if (!recordId) throw new Error("WORKBOOK_TRASH_DEEP_ROW_NOT_CREATED");
  return { workbookId, title, tableName, recordId };
}

async function installBankruptcyAndIssueLink(
  page: Page,
  db: SurrealDbLike,
): Promise<{
  issued: boolean;
  reason?: string;
  workbookId?: string;
  workbookName?: string;
}> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
    waitUntil: "domcontentloaded",
    timeout: 180_000,
  });
  const caseEntry = page
    .locator("a.case-open, nav.main-nav button")
    .filter({ hasText: /案件办理|Case/i })
    .first();
  if (!(await caseEntry.isVisible().catch(() => false))) {
    const seed = page.locator("button.qa-seed").first();
    if (!(await seed.isVisible().catch(() => false)))
      return { issued: false, reason: "没有案件办理或模板入口" };
    await seed.click();
    await page
      .locator("section.templates h1")
      .waitFor({ state: "visible", timeout: 90_000 });
    const bankruptcy = page
      .locator("button.use-template")
      .filter({ hasText: /破产|bankruptcy/i })
      .first();
    if (!(await bankruptcy.isVisible().catch(() => false)))
      return { issued: false, reason: "模板列表没有破产案件模板" };
    await bankruptcy.click();
    await page.waitForURL((url) => !url.pathname.endsWith("/templates"), {
      timeout: 180_000,
    });
  }
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}/case?step=case`, {
    waitUntil: "domcontentloaded",
    timeout: 180_000,
  });
  const panel = page.locator("details.case[open]").first();
  await page
    .locator("details.case, .locked")
    .first()
    .waitFor({ state: "visible", timeout: 120_000 });
  if (!(await panel.isVisible().catch(() => false)))
    return { issued: false, reason: "案件主档面板不可用" };
  const existing = panel.locator("dl.facts");
  if (!(await existing.isVisible().catch(() => false))) {
    const create = panel
      .getByRole("button", { name: /建立主档|New case/i })
      .first();
    if (!(await create.isVisible().catch(() => false)))
      return { issued: false, reason: "没有建立主档入口" };
    await create.click();
    const form = panel.locator("form.form").first();
    await form.getByLabel(/案件名称|Case name/i).fill(`${marker} 虚构案件`);
    await form.getByLabel(/债务人|Debtor/i).fill(`${marker} 虚构债务人`);
    await form.getByLabel(/管理人|Administrator/i).fill(`${marker} 管理人`);
    await form.getByLabel(/裁定受理日|Acceptance date/i).fill("2026-01-15");
    await form.getByLabel(/申报截止日|Filing deadline/i).fill("2026-12-31");
    await form.getByRole("button", { name: /保存主档|Save case/i }).click();
    await panel
      .locator("dl.facts")
      .waitFor({ state: "visible", timeout: 90_000 });
  }
  await page.goto(
    `${baseUrl}/w/${encodeURIComponent(slug)}/case?step=collect`,
    { waitUntil: "domcontentloaded", timeout: 180_000 },
  );
  await page
    .locator("#claims-token-title, .locked, .panel-col .view-tabs")
    .first()
    .waitFor({ state: "visible", timeout: 120_000 });
  const filing = page
    .getByRole("tab", { name: /申报链接|filing links/i })
    .first();
  if (
    (await filing.isVisible().catch(() => false)) &&
    (await filing.getAttribute("aria-selected")) !== "true"
  )
    await filing.click();
  if (
    !(await page
      .locator("#claims-token-title")
      .isVisible()
      .catch(() => false))
  )
    return { issued: false, reason: "申报链接管理页不可用" };
  const row = page.locator(".list .row").first();
  await row.waitFor({ state: "visible", timeout: 60_000 });
  const issue = row.locator("button.primary").first();
  if (
    !(await issue.isVisible().catch(() => false)) ||
    !(await issue.isEnabled().catch(() => false))
  )
    return { issued: false, reason: "签发按钮不可用" };
  await issue.click();
  await page
    .locator(".once code")
    .first()
    .waitFor({ state: "visible", timeout: 60_000 });
  const [templateBooks] = await db.query<
    Array<Array<{ id?: unknown; name?: unknown }>>
  >(
    "SELECT id, name FROM workbook WHERE template != NONE ORDER BY updated_at DESC;",
  );
  const templateBook = templateBooks?.[0];
  return {
    issued: true,
    workbookId:
      typeof templateBook?.id === "string" ? templateBook.id : undefined,
    workbookName:
      typeof templateBook?.name === "string" ? templateBook.name : undefined,
  };
}

test("workbook trash deep acceptance: old writes and active creditor link blocker", async ({
  browser,
}) => {
  requireConfig();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  const page = await context.newPage();
  let db: SurrealDbLike | undefined;
  const created: string[] = [];
  try {
    await login(page);
    db = (
      await openAuthenticatedWorkspaceDb(page, { baseUrl, targetSlug: slug })
    ).db;
    const book = await createBlankWorkbook(page, db);
    created.push(book.workbookId);
    const [rows] = await db.query<Array<Array<{ id?: unknown }>>>(
      `SELECT id FROM ${book.tableName};`,
    );
    const rowId = String(rows?.[0]?.id ?? book.recordId);
    await db.query(`UPDATE ${rowId} SET name = $value;`, {
      value: `${marker}_edited`,
    });
    const [edited] = await db.query<Array<Array<{ name?: unknown }>>>(
      `SELECT name FROM ${rowId};`,
    );
    expect(edited?.[0]?.name).toBe(`${marker}_edited`);
    await db.query(`CREATE ${book.tableName} CONTENT { name: $value };`, {
      value: `${marker}_added`,
    });
    const [count] = await db.query<Array<Array<{ count?: number }>>>(
      `SELECT count() AS count FROM ${book.tableName} GROUP ALL;`,
    );
    expect(Number(count?.[0]?.count ?? 0)).toBeGreaterThanOrEqual(2);

    const link = await installBankruptcyAndIssueLink(page, db);
    expect(link.issued, link.reason ?? "未签发申报链接").toBe(true);
    if (link.workbookId && !created.includes(link.workbookId))
      created.push(link.workbookId);
    if (!link.workbookName)
      throw new Error("WORKBOOK_TRASH_DEEP_TEMPLATE_WORKBOOK_NOT_FOUND");
    await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, {
      waitUntil: "domcontentloaded",
      timeout: 180_000,
    });
    const card = page
      .locator(".workbook-card")
      .filter({ hasText: book.workbookId })
      .first();
    const byName = page
      .locator(".workbook-card")
      .filter({ hasText: marker })
      .first();
    const target = (await card.isVisible().catch(() => false)) ? card : byName;
    await target.locator(".more-trigger").click();
    const dialog = new Promise<string>((resolve) =>
      page.once("dialog", async (d) => {
        const text = d.message();
        await d.dismiss();
        resolve(text);
      }),
    );
    await target.getByRole("menuitem", { name: /删除|Move to Trash/ }).click();
    expect(await dialog).toMatch(/申报|债权人|链接|claim|creditor/i);
  } finally {
    if (db) {
      for (const id of created)
        await db
          .query(`UPDATE ${id} SET lifecycle = 'active'; DELETE ${id};`)
          .catch(() => undefined);
      await db.close().catch(() => undefined);
    }
    await context.close();
  }
});
