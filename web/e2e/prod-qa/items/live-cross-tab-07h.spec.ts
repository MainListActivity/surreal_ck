// 07h e2e 冒烟：LIVE 跨 tab 同步。写操作（在 QA 工作区编辑一个单元格）——默认不跑，需 QA_ENABLE_WRITE=1。
import { expect } from "@playwright/test";
import { skipUnlessWrite, test } from "../helpers/session";

test.beforeEach(() => skipUnlessWrite());

test("07h: 两个 tab 打开同一表格，tab A 编辑后 tab B 经 LIVE 自动更新", async ({ authedPage, browser }) => {
  const pageA = authedPage;
  test.setTimeout(240_000);
  await pageA.waitForTimeout(3_000);

  // 打开首个工作簿/表格
  const workbookEntry = pageA
    .locator('[data-testid*="workbook"], .workbook-card, .doc-card, a[href*="workbook"]')
    .first();
  if ((await workbookEntry.count()) === 0) {
    test.skip(true, "QA 工作区首页未找到工作簿入口");
  }
  await workbookEntry.click();
  await pageA.waitForTimeout(4_000);
  const tableUrl = pageA.url();

  // tab B 打开同一 URL
  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  // tab B 复用登录态：拷贝 storage 不可行（token 在内存），改为同 context 开新页面
  await contextB.close();
  const pageB2 = await pageA.context().newPage();
  await pageB2.goto(tableUrl);
  await pageB2.waitForTimeout(4_000);

  // 在 tab A 找一个可编辑文本单元格：双击进入编辑写入带时间戳的值
  const marker = `qa07h-${Date.now()}`;
  const cell = pageA.locator(".revogr-data .rgRow .rgCell").nth(1);
  if ((await cell.count()) === 0) {
    test.skip(true, "网格无数据单元格——QA 工作区需有带数据的表");
  }
  await cell.dblclick();
  await pageA.waitForTimeout(500);
  const editor = pageA.locator(".revogr-data input, .revogr-data textarea, [contenteditable='true']").first();
  if ((await editor.count()) === 0) {
    test.skip(true, "单元格未进入编辑态（可能列只读或类型不支持）");
  }
  await editor.fill(marker);
  await pageA.keyboard.press("Enter");
  await pageA.waitForTimeout(1_000);

  // tab B 应在 LIVE 推送后出现该值（不刷新）
  const deadline = Date.now() + 20_000;
  let synced = false;
  while (Date.now() < deadline) {
    const text = await pageB2.locator(".revogr-data").textContent().catch(() => "");
    if (text?.includes(marker)) {
      synced = true;
      break;
    }
    await pageB2.waitForTimeout(1_000);
  }
  expect(synced, `tab B 应在 20s 内经 LIVE 收到 tab A 的编辑「${marker}」（不刷新页面）`).toBe(true);

  // 还原：把单元格改回空（减少对 QA 数据的污染）
  await cell.dblclick();
  await pageA.waitForTimeout(500);
  const editor2 = pageA.locator(".revogr-data input, .revogr-data textarea, [contenteditable='true']").first();
  if ((await editor2.count()) > 0) {
    await editor2.fill("");
    await pageA.keyboard.press("Enter");
  }
  await pageB2.close();
});
