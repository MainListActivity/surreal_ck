import { expect, test } from "@playwright/test";

type LiveFixtureWindow = Window & {
  __gridRowOrderLive?: (id: string, patch: Record<string, unknown>) => void;
  __editorStore?: { rows: Array<{ id: string; values: Record<string, unknown> }>; error: string | null; reloadRows(): Promise<void> };
  __gridRowOrderReconnect?: (next: "connected" | "reconnecting") => void;
  __gridRowOrderSavePending?: () => boolean;
  __gridRowOrderReleaseSave?: () => void;
};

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

test("LIVE 同格更新不覆盖编辑中输入，Escape 后恢复接收远端值", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order");
  const firstRow = page.locator("revogr-data .rgRow").filter({ hasText: "第 1 行" }).first();
  await firstRow.getByText("1", { exact: true }).dblclick();
  const editor = page.locator("revogr-edit input");
  await expect(editor).toBeFocused();
  await editor.fill("999");

  await page.evaluate(() => {
    (window as LiveFixtureWindow).__gridRowOrderLive?.("ent_rows:r1", { rank: 30 });
  });
  await expect.poll(() => page.evaluate(() => {
    const store = (window as LiveFixtureWindow).__editorStore;
    return store?.rows.find((row) => row.id === "ent_rows:r1")?.values.rank;
  })).toBe(30);
  await expect(editor).toHaveValue("999");
  await page.waitForTimeout(200);
  await expect(editor).toHaveValue("999");

  await editor.press("Escape");
  await expect(editor).toBeHidden();
  await expect(firstRow).toContainText("30");
});

test("按列排序后连续编辑五行、粘贴多行，直到重新排序前行序不变", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order");
  const rows = page.locator("revogr-data .rgRow").filter({ hasText: /第 \d 行/ });
  const ids = Array.from({ length: 5 }, (_, i) => `第 ${i + 1} 行`);
  const rowLabels = rows.locator(".rgCell").filter({ hasText: /^第 \d 行$/ });
  await expect(rowLabels).toHaveText(ids);

  for (let i = 0; i < ids.length; i++) {
    await rows.nth(i).getByText(String(i + 1), { exact: true }).dblclick();
    const editor = page.locator("revogr-edit input");
    await editor.fill(String(20 - i));
    await editor.press("Enter");
    await expect(rows.nth(i).getByText(String(20 - i), { exact: true })).toBeVisible();
    await expect(rowLabels).toHaveText(ids);
  }

  await rows.nth(1).getByText("19", { exact: true }).click();
  await page.locator("revogr-clipboard").evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "11\r\n12\r\n13");
    document.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  });
  for (const [index, value] of [20, 11, 12, 13, 16].entries()) {
    await expect(rows.nth(index).getByText(String(value), { exact: true })).toBeVisible();
  }
  await expect(rowLabels).toHaveText(ids);

  await page.getByRole("button", { name: "重新排序" }).click();
  await expect(rowLabels).toHaveText([ids[1], ids[2], ids[3], ids[4], ids[0]]);
});


test("数据链路断开和补读时原单元格保持输入及光标，且不进入整页错误", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order");
  const firstRow = page.locator("revogr-data .rgRow").filter({ hasText: "第 1 行" }).first();
  await firstRow.getByText("1", { exact: true }).dblclick();
  const editor = page.locator("revogr-edit input");
  await expect(editor).toBeFocused();
  await editor.fill("999");
  await page.evaluate(async () => {
    const fixture = window as LiveFixtureWindow;
    fixture.__gridRowOrderReconnect?.("reconnecting");
    fixture.__gridRowOrderLive?.("ent_rows:r1", { rank: 30 }); // persisted without a notification
    await fixture.__editorStore?.reloadRows();
  });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("999");
  expect(await page.evaluate(() => (window as LiveFixtureWindow).__editorStore?.error)).toBeNull();
  await page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderReconnect?.("connected"));
  await expect.poll(() => page.evaluate(() => (window as LiveFixtureWindow).__editorStore?.rows[0]?.values.rank)).toBe(30);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("999");
  await editor.press("Escape");
  await expect(firstRow).toContainText("30");
});

test("断线期间表单可继续填写但不可提交，复连后不会清空或移焦", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order&recover=form");
  await page.getByRole("button", { name: "填写表单" }).click();
  const input = page.locator(".form-body input[type=text]").first();
  await input.fill("断线前的草稿");
  const submit = page.getByRole("button", { name: "提交记录" });
  await expect(submit).toBeEnabled();
  await page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderReconnect?.("reconnecting"));
  await expect(submit).toBeDisabled();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("断线前的草稿");
  await input.press("End");
  await input.pressSequentially(" 继续填");
  await page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderReconnect?.("connected"));
  await expect(submit).toBeEnabled();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("断线前的草稿 继续填");
});

test("旧表单回执晚到，不会清掉等待期间修改的新草稿", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order&recover=form&hold-save");
  await page.getByRole("button", { name: "填写表单" }).click();
  const input = page.locator(".form-body input[type=text]").first();
  const submit = page.getByRole("button", { name: "提交记录" });
  await input.fill("已经提交的内容");
  await submit.click();
  await expect.poll(() => page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderSavePending?.())).toBe(true);
  await expect(submit).toBeDisabled();
  await page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderReconnect?.("reconnecting"));
  await input.fill("断线时改的新草稿");
  await page.evaluate(() => {
    const fixture = window as LiveFixtureWindow;
    fixture.__gridRowOrderReconnect?.("connected");
    fixture.__gridRowOrderReleaseSave?.();
  });
  await expect(submit).toBeEnabled();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("断线时改的新草稿");
});
