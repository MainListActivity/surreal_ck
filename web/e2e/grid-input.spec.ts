import { expect, test } from "@playwright/test";

test("中文输入法候选确认不提交单元格，随后回车提交完整文字", async ({ page }) => {
  await page.goto("/e2e/grid-input.html");
  const cell = page.getByText("原值", { exact: true });
  await cell.dblclick();
  const editor = page.locator("revogr-edit input");
  await expect(editor).toBeFocused();
  await editor.dispatchEvent("compositionstart", { bubbles: true });
  await editor.fill("zhong");
  await editor.dispatchEvent("compositionend", { bubbles: true, data: "中" });
  const blurCount = await editor.evaluate((input) => {
    let count = 0;
    input.addEventListener("blur", () => count++, { once: true });
    const enter = new KeyboardEvent("keydown", { bubbles: true, key: "Enter", code: "Enter" });
    Object.defineProperty(enter, "keyCode", { value: 229 });
    input.dispatchEvent(enter);
    return count;
  });
  expect(blurCount).toBe(0);
  await expect(editor).toBeFocused();
  await editor.fill("中文");
  await editor.press("Enter");
  await expect(page.getByText("中文", { exact: true })).toBeVisible();
});

test("多行多列剪贴板文字按原有行列粘贴", async ({ page }) => {
  await page.goto("/e2e/grid-input.html");
  await page.getByText("原值", { exact: true }).click();
  await page.locator("revogr-clipboard").evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "甲\t备注一\r\n乙\t备注二");
    document.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  });
  await expect(page.locator("revogr-data .rgRow").nth(0)).toContainText("甲备注一");
  await expect(page.locator("revogr-data .rgRow").nth(1)).toContainText("乙备注二");
});
