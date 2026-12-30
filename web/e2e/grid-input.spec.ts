import { expect, test } from "@playwright/test";

type LiveFixtureWindow = Window & {
  __gridRowOrderLive?: (id: string, patch: Record<string, unknown>) => void;
  __editorStore?: { rows: Array<{ id: string; values: Record<string, unknown> }>; error: string | null; reloadRows(): Promise<void>; reset(): void };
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

test("500 行快照按引用更新：旧快照不变，实时新值可见，离开后清空", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order&virtual-rows");
  const first = page.locator("revogr-data .rgRow").filter({ hasText: "第 1 行" }).first();
  await expect(first.getByText("1", { exact: true })).toBeVisible();
  const prior = await page.evaluateHandle(() => (window as LiveFixtureWindow).__editorStore!.rows);
  await first.getByText("1", { exact: true }).dblclick();
  const input = page.locator("revogr-edit input");
  await input.fill("51");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as LiveFixtureWindow).__editorStore!.rows[0]?.values.rank)).toBe(51);
  await expect(first.getByText("51", { exact: true })).toBeVisible();
  await page.evaluate(() => (window as LiveFixtureWindow).__gridRowOrderLive!("ent_rows:r1", { rank: 52 }));
  await expect(first.getByText("52", { exact: true })).toBeVisible();
  expect(await prior.evaluate(rows => rows[0]?.values.rank)).toBe(1);
  await page.evaluate(() => (window as LiveFixtureWindow).__editorStore!.reset());
  await expect(first).toHaveCount(0);
  expect(await page.evaluate(() => (window as LiveFixtureWindow).__editorStore!.rows.length)).toBe(0);
  await prior.dispose();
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

for (const width of [375, 1440]) {
  test(`大表只挂载可见行，保留整窗口滚动、编辑和他人实时变更（${width}px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 375 ? 740 : 900 });
    await page.goto("/e2e/grid-input.html?row-order&virtual-rows");
    const grid = page.locator("revo-grid");
    const rows = page.locator("revogr-data .rgRow");
    await expect(rows.getByText("第 1 行", { exact: true })).toBeInViewport();
    expect(await grid.evaluate(async el => (await (el as HTMLRevoGridElement).getSource()).length)).toBe(500);
    // 冻结窗格原先会为 500 条记录挂上 1,500 个行片段。
    expect(await rows.count()).toBeLessThan(180);
    await grid.evaluate(el => (el as HTMLRevoGridElement).scrollToRow(499));
    const last = rows.filter({ hasText: "第 500 行" });
    await expect(last.getByText("第 500 行", { exact: true })).toBeInViewport();
    await last.getByText("500", { exact: true }).dblclick();
    const input = page.locator("revogr-edit input").first();
    await input.fill("700");
    await input.press("Enter");
    await expect(last.getByText("700", { exact: true })).toBeVisible();
    await grid.evaluate(el => (el as HTMLRevoGridElement).scrollToRow(200));
    await expect(rows.getByText("第 201 行", { exact: true })).toBeInViewport();
    await page.evaluate(() => {
      (window as LiveFixtureWindow)
        .__gridRowOrderLive?.("ent_rows:r201", { row_key: "来自另一会话" });
    });
    await expect(rows.getByText("来自另一会话", { exact: true })).toBeInViewport();
    await expect(page.getByRole("button", { name: "添加新记录" })).toBeEnabled();
    await page.setViewportSize({ width, height: 540 });
    await expect.poll(() => rows.count()).toBeLessThan(180);
    expect(await grid.evaluate(async el => (await (el as HTMLRevoGridElement).getSource()).length)).toBe(500);
  });
}

test.describe("大表触屏纵向滚动", () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });
  test("从数据单元格向上滑动会移动可见窗口", async ({ page, context, browserName }) => {
    test.skip(browserName !== "chromium", "触屏手势注入使用 Chromium CDP");
    await page.goto("/e2e/grid-input.html?row-order&virtual-rows");
    const grid = page.locator("revo-grid");
    await expect(grid.getByText("第 1 行", { exact: true })).toBeInViewport();
    const cdp = await context.newCDPSession(page);
    for (let step = 0; step <= 8; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: step ? "touchMove" : "touchStart",
        touchPoints: [{ x: 210, y: 440 - step * 30 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(grid.getByText("第 1 行", { exact: true })).not.toBeInViewport();
    await expect.poll(() =>
      grid.evaluate(el => [...el.querySelectorAll(".vertical-inner")].some(view => view.scrollTop > 80)),
    ).toBe(true);
  });
});

test("视口缩小时卸载不再渲染的引用悬浮卡", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/grid-input.html?row-order&virtual-rows&reference-rows");
  const grid = page.locator("revo-grid");
  const row = grid.locator("revogr-data .rgRow").filter({ hasText: "第 17 行" }).first();
  await row.locator(".ref-cell button").first().dispatchEvent("mouseenter");
  const card = page.locator(".ref-card[role=tooltip]");
  await expect(card).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 240 });
  await expect(grid.getByText("第 17 行", { exact: true })).toHaveCount(0);
  await expect(card).toHaveCount(0);
});

test("跨视口回来仍能打开关联选择器，修改只落在原行", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/e2e/grid-input.html?row-order&virtual-rows&reference-rows");
  const grid = page.locator("revo-grid");
  const row = (number: number) => grid.locator("revogr-data .rgRow")
    .filter({ has: page.getByText(`第 ${number} 行`, { exact: true }) });
  await expect(row(1).getByText("合成关联甲", { exact: true })).toBeInViewport();
  await grid.evaluate(el => (el as HTMLRevoGridElement).scrollToRow(499));
  await expect(row(500).getByText("合成关联甲", { exact: true })).toBeInViewport();
  await expect(row(1)).toHaveCount(0);
  await grid.evaluate(el => (el as HTMLRevoGridElement).scrollToRow(0));
  const cell = row(1).locator(".rgCell").filter({ has: page.locator(".ref-cell") });
  await expect(cell).toBeInViewport();
  await cell.dblclick({ position: { x: 4, y: 5 } });
  const option = page.getByRole("option", { name: /合成关联乙/ });
  await expect(option).toBeVisible();
  await option.click();
  await expect(row(1).getByText("合成关联乙", { exact: true })).toBeInViewport();
  await expect(row(2).getByText("合成关联甲", { exact: true })).toBeInViewport();
  await page.evaluate(() => (window as LiveFixtureWindow).__editorStore!.reloadRows());
  await expect(row(1).getByText("合成关联乙", { exact: true })).toBeInViewport();
});


for (const method of ["mouse", "touch"] as const) {
  test.describe(`版本提示和正在编辑的单元格（${method}）`, () => {
    test.use({ hasTouch: method === "touch" });

    test("取消刷新不提交草稿，保留焦点和选区", async ({ page }) => {
      let navigations = 0;
      let confirmations = 0;
      page.on("request", request => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
      });
      page.on("dialog", async dialog => {
        if (dialog.type() === "confirm") confirmations++;
        await dialog.dismiss();
      });
      await page.goto("/e2e/grid-input.html?refresh-notice");
      const cell = page.getByText("原值", { exact: true });
      await cell.dblclick();
      const editor = page.locator("revogr-edit input");
      await editor.fill("尚未保存的修改");
      await editor.evaluate(el => (el as HTMLInputElement).setSelectionRange(1, 3));
      await page.evaluate(() => window.dispatchEvent(new Event("vite:preloadError")));
      const refresh = page.locator(".runtime-update button");
      if (method === "touch") await refresh.tap();
      else await refresh.click();
      expect(confirmations).toBe(1);
      expect(navigations).toBe(1);
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("尚未保存的修改");
      expect(await editor.evaluate(el => [(el as HTMLInputElement).selectionStart, (el as HTMLInputElement).selectionEnd])).toEqual([1, 3]);
      await editor.press("Escape");
      await expect(cell).toBeVisible();
    });
  });
}

test("行侧栏显示所选记录的改动历史，可导出；没有历史的行说明原因", async ({ page }) => {
  await page.goto("/e2e/grid-input.html?row-order&history");
  const items = page.locator(".history > li");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText("张三");
  await expect(items.first()).toContainText("批量更改");
  await expect(items.first().locator("dt")).toHaveText("排序值");
  await expect(items.first().locator("del")).toHaveText("1");
  await expect(items.first().locator("ins")).toHaveText("9");
  await expect(items.nth(1)).toContainText("新增了这条记录");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出这条记录的历史" }).click();
  expect((await download).suggestedFilename()).toBe("改动历史-enterprise_ledger_r1.csv");
  await page.evaluate(() => (window as Window & { __selectRow?: (id: string) => void }).__selectRow?.("enterprise_ledger:r2"));
  await expect(page.getByText("还没有改动记录", { exact: false })).toBeVisible();
});

test.describe("内联关联候选读取恢复", () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } });
  for (const method of ["click", "tap"] as const) {
    test(`重试保留原单元格并显示候选（${method}）`, async ({ page }) => {
      await page.goto("/e2e/grid-input.html?row-order&reference-rows&candidate-retry");
      const row = (number: number) => page.locator("revogr-data .rgRow")
        .filter({ has: page.getByText(`第 ${number} 行`, { exact: true }) });
      const cell = row(1).locator(".rgCell").filter({ has: page.locator(".ref-cell") });
      await cell.dblclick({ position: { x: 4, y: 5 } });
      const picker = page.locator(".record-picker-popover");
      await picker.getByRole("alert").getByRole("button", { name: "重试" })[method]();
      const candidate = picker.getByRole("option", { name: /合成关联乙/ });
      await expect(candidate).toBeVisible();
      await expect(picker.getByRole("alert")).toHaveCount(0);
      await expect(cell).toContainText("合成关联甲");
      await candidate.click();
      await expect(row(1)).toContainText("合成关联乙");
      await expect(row(2)).toContainText("合成关联甲");
    });
  }
});
