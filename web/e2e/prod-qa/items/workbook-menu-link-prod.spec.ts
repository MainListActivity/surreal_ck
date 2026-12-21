import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { loginWithPassword } from "../helpers/auth";

test.describe.configure({ timeout: 300_000 });
test.skip(
  process.env.QA_WORKBOOK_MENU_LINK_EXPLICIT !== "1",
  "仅限 main 上单项手动派发",
);

const baseUrl = (process.env.QA_BASE_URL ?? "https://l.maplayer.top").replace(/\/+$/, "");
const adminEmail = process.env.QA_WORKBOOK_TRASH_ADMIN_EMAIL?.trim() ?? "";
const adminPassword = process.env.QA_WORKBOOK_TRASH_ADMIN_PASSWORD ?? "";
const slug = process.env.QA_WORKBOOK_TRASH_WORKSPACE_SLUG?.trim() ?? "";

function requireProductionConfig(): void {
  if (baseUrl !== "https://l.maplayer.top") throw new Error("WORKBOOK_MENU_LINK_BLOCKED_UNTRUSTED_TARGET");
  if (!/^qa-wbtrash-[a-z0-9-]{1,40}$/.test(slug)) throw new Error("WORKBOOK_MENU_LINK_BLOCKED_BAD_WORKSPACE");
  if (!adminEmail || !adminPassword) throw new Error("WORKBOOK_MENU_LINK_BLOCKED_NO_CREDENTIALS");
}

async function login(page: Page): Promise<void> {
  const result = await loginWithPassword(page, adminEmail, adminPassword, { timeoutMs: 120_000 });
  expect(result.ok, `登录失败：${result.detail}`).toBe(true);
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".workspace-name")).toContainText(slug, { timeout: 90_000 });
}

async function createNamedWorkbook(page: Page): Promise<string> {
  await page.getByRole("button", { name: /空白工作簿|Blank workbook/ }).first().click();
  await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 60_000 });
  const titleButton = page.locator("button.title-button").first();
  await expect(titleButton).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: /重命名工作簿|Rename workbook/ }).click();
  const input = page.locator("input.title-input");
  await expect(input).toBeVisible({ timeout: 5_000 });
  const name = `QA_WBMENU_${Date.now().toString(36)}`;
  await input.fill(name);
  await input.press("Enter");
  await expect(titleButton).toContainText(name, { timeout: 20_000 });
  return name;
}

async function assertEditorMenu(page: Page): Promise<void> {
  await page.locator(".menu-wrap > button").click();
  const labels = await page.locator(".menu-pop button").allTextContents();
  expect(labels.some((label) => /打印|Print|版本历史|Version history|删除工作簿|Delete workbook/u.test(label))).toBe(false);
  await page.keyboard.press("Escape");
}

async function moveToTrash(page: Page, name: string): Promise<void> {
  await page.goto(`${baseUrl}/w/${encodeURIComponent(slug)}`, { waitUntil: "domcontentloaded" });
  const card = page.locator(".workbook-card").filter({ hasText: name }).first();
  if ((await card.count()) === 0) return;
  await card.locator(".more-trigger").click();
  const item = card.getByRole("menuitem", { name: /删除|Move to Trash/ });
  if ((await item.count()) === 0) return;
  const dialog = new Promise<void>((resolve) => {
    void page.once("dialog", async (value) => {
      await value.accept();
      resolve();
    });
  });
  await item.click();
  await dialog;
}

test("workbook menu link: open the copied full link unchanged and hide noop items", async ({ browser }) => {
  requireProductionConfig();
  const context: BrowserContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  let workbookName = "";
  try {
    await login(page);
    workbookName = await createNamedWorkbook(page);
    await assertEditorMenu(page);

    // 先让当前页面带查询/锚点，再原样读取复制结果；不得把完整链接写入日志或截图。
    const source = new URL(page.url());
    source.search = "?qa=workbook-menu";
    source.hash = "#qa-anchor";
    await page.goto(source.toString(), { waitUntil: "domcontentloaded" });
    await expect(page.locator(".grid-footer")).toBeVisible({ timeout: 45_000 });
    await page.locator(".menu-wrap > button").click();
    await page.getByRole("button", { name: /复制链接|Copy link/ }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).not.toBe("");
    const copiedUrl = new URL(copied);
    const expectedPath = new URL(page.url()).pathname;
    expect(copiedUrl.pathname).toBe(expectedPath);

    // 直接使用剪贴板中的完整原样链接，不重写、不拼接、不打印。
    const opened = await context.newPage();
    try {
      await opened.goto(copied, { waitUntil: "domcontentloaded" });
    } catch {
      throw new Error("WORKBOOK_MENU_LINK_TARGET_FAILED");
    }
    await expect(opened.locator(".grid-footer")).toBeVisible({ timeout: 45_000 });
    await expect(opened.locator("button.title-button")).toContainText(workbookName, { timeout: 15_000 });
    await assertEditorMenu(opened);
    await opened.close();
  } finally {
    if (workbookName) await moveToTrash(page, workbookName).catch(() => undefined);
    await context.close();
  }
});
