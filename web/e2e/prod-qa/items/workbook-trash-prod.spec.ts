import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";

test.describe.configure({ timeout: 360_000 });
test.skip(
  process.env.QA_WORKBOOK_TRASH_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = (process.env.QA_BASE_URL ?? "https://l.maplayer.top").replace(/\/+$/, "");
const adminEmail = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const adminPassword = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const memberEmail = process.env.QA_WORKBOOK_TRASH_MEMBER_EMAIL?.trim() ?? "";
const memberPassword = process.env.QA_WORKBOOK_TRASH_MEMBER_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";

function requireProductionConfig(): void {
  if (baseUrl !== "https://l.maplayer.top") throw new Error("WORKBOOK_TRASH_BLOCKED_UNTRUSTED_TARGET");
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug)) throw new Error("WORKBOOK_TRASH_BLOCKED_BAD_WORKSPACE");
  if (!adminEmail || !adminPassword || !memberEmail || !memberPassword) {
    throw new Error("WORKBOOK_TRASH_BLOCKED_NO_CREDENTIALS");
  }
}

async function login(page: Page, email: string, password: string): Promise<void> {
  const result = await loginWithPassword(page, email, password, { timeoutMs: 120_000 });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".workspace-name")).toContainText(slug, { timeout: 90_000 });
}

async function createNamedWorkbook(page: Page): Promise<string> {
  await page.locator("button.card-main").filter({ hasText: /空白工作簿|Blank workbook/ }).first().click();
  await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 60_000 });
  const titleButton = page.locator("button.title-button").first();
  await expect(titleButton).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: /重命名工作簿|Rename workbook/ }).click();
  const input = page.locator("input.title-input");
  await expect(input).toBeVisible({ timeout: 5_000 });
  const name = `QA_WBTRASH_${Date.now().toString(36)}`;
  await input.fill(name);
  await input.press("Enter");
  await expect(titleButton).toContainText(name, { timeout: 20_000 });
  return name;
}

async function openMenu(page: Page): Promise<string[]> {
  await page.locator(".menu-wrap > button").click();
  const menu = page.locator(".menu-pop");
  await expect(menu).toBeVisible({ timeout: 5_000 });
  return menu.locator("button").allTextContents();
}

async function assertUnimplementedEditorItemsAbsent(page: Page): Promise<void> {
  const labels = await openMenu(page);
  expect(labels.some((label) => /打印|Print|版本历史|Version history|删除工作簿|Delete workbook/u.test(label))).toBe(false);
  await page.keyboard.press("Escape");
}

async function copyCleanWorkbookLink(page: Page, context: BrowserContext): Promise<string> {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
  const source = new URL(page.url());
  source.search = "?qa=workbook-trash";
  source.hash = "#qa-anchor";
  await page.goto(source.toString(), { waitUntil: "domcontentloaded" });
  await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 45_000 });
  await openMenu(page);
  await page.getByRole("button", { name: /复制链接|Copy link/ }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const clean = new URL(copied);
  expect(clean.search).toBe("");
  expect(clean.hash).toBe("");
  return clean.toString();
}

test("workbook trash: admin creates/copies, member reads, then admin moves to trash", async ({ browser }) => {
  requireProductionConfig();
  const adminContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  const memberContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  const adminPage = await adminContext.newPage();
  const memberPage = await memberContext.newPage();
  let workbookPath = "";
  let workbookName = "";
  try {
    await login(adminPage, adminEmail, adminPassword);
    workbookName = await createNamedWorkbook(adminPage);
    workbookPath = new URL(adminPage.url()).pathname;
    await assertUnimplementedEditorItemsAbsent(adminPage);

    const cleanLink = await copyCleanWorkbookLink(adminPage, adminContext);
    const opened = await adminContext.newPage();
    await opened.goto(cleanLink, { waitUntil: "domcontentloaded" });
    await expect(opened.locator(".grid-footer")).toBeVisible({ timeout: 45_000 });
    await expect(opened.locator("button.title-button")).toContainText(workbookName, { timeout: 15_000 });
    await assertUnimplementedEditorItemsAbsent(opened);
    await opened.close();

    await login(memberPage, memberEmail, memberPassword);
    await memberPage.goto(`${baseUrl}${workbookPath}`, { waitUntil: "domcontentloaded" });
    await expect(memberPage.locator(".grid-footer")).toBeVisible({ timeout: 45_000 });
    await expect(memberPage.locator("button.title-button")).toContainText(workbookName, { timeout: 15_000 });
    await assertUnimplementedEditorItemsAbsent(memberPage);

    await adminPage.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded" });
    const card = adminPage.locator(".workbook-card").filter({ hasText: workbookName }).first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.locator(".more-trigger").click();
    const menuItem = card.getByRole("menuitem", { name: /删除|Move to Trash/ });
    await expect(menuItem).toBeVisible({ timeout: 5_000 });
    const confirmation = new Promise<string>((resolve) => {
      void adminPage.once("dialog", async (dialog) => {
        const message = dialog.message();
        await dialog.accept();
        resolve(message);
      });
    });
    await menuItem.click();
    expect(await confirmation).toContain(workbookName);
    await expect(adminPage.locator(".workbook-card").filter({ hasText: workbookName })).toHaveCount(0, { timeout: 30_000 });
    await adminPage.getByRole("button", { name: /回收站|Trash/ }).click();
    await expect(adminPage.locator("#trash-title")).toBeVisible({ timeout: 20_000 });
    await expect(adminPage.getByText(workbookName, { exact: true })).toBeVisible({ timeout: 20_000 });
  } finally {
    // 终态保留在回收站；不执行硬删除，避免把本次 QA 物料从回收站清掉。
    await adminContext.close();
    await memberContext.close();
  }
});
