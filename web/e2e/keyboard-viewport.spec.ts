import { expect, test, type Locator, type Page } from "@playwright/test";

async function installViewport(page: Page) {
  await page.evaluate(() => {
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  });
}

async function simulateKeyboard(page: Page, options: { height?: number; resizeInnerHeight?: boolean } = {}) {
  return page.evaluate(({ height = Math.round(document.documentElement.clientHeight * 0.48), resizeInnerHeight }) => {
    const offsetTop = 24;
    if (resizeInnerHeight) Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    Object.assign(window.visualViewport!, { height, offsetTop });
    window.visualViewport!.dispatchEvent(new Event("resize"));
    return { top: offsetTop, bottom: offsetTop + height };
  }, options);
}

async function expectInsideViewport(locator: Locator, { top, bottom }: { top: number; bottom: number }) {
  await expect.poll(() => locator.evaluate((node, bounds) => {
    const rect = node.getBoundingClientRect();
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  }, { top, bottom })).toBe(true);
}

test("键盘缩小并平移可见视口后，字段弹窗和底部操作仍在可见范围内", async ({ page }) => {
  await page.goto("/e2e/keyboard-viewport.html");
  await installViewport(page);
  await page.getByRole("button", { name: "打开字段设置" }).click();
  const dialog = page.getByRole("dialog");
  const field = dialog.getByRole("textbox", { name: "字段名" });
  await expect(field).toBeFocused();
  const bounds = await simulateKeyboard(page);
  await expectInsideViewport(dialog, bounds);
  await expectInsideViewport(dialog.getByRole("button", { name: "取消" }), bounds);
  await expect.poll(() => field.evaluate((node) => {
    const input = node.getBoundingClientRect();
    const card = node.closest(".field-card")!.getBoundingClientRect();
    return input.top >= card.top - 1 && input.bottom <= card.bottom + 1;
  })).toBe(true);
  await page.evaluate(() => {
    Object.assign(window.visualViewport!, { height: window.innerHeight, offsetTop: 0 });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect.poll(() => dialog.evaluate((node) => node.style.getPropertyValue("--keyboard-viewport-height"))).toBe("");
});

test("键盘打开后，客服弹窗保留标题、关闭按钮和可滚动表单", async ({ page }) => {
  await page.goto("/e2e/keyboard-viewport.html?surface=form");
  await installViewport(page);
  await page.getByRole("button", { name: "吉吉客服" }).click();
  const dialog = page.getByRole("dialog");
  const feedback = dialog.locator("textarea");
  const header = dialog.locator("header");
  const close = header.getByRole("button", { name: "关闭吉吉客服" });
  const submit = dialog.getByRole("button", { name: "发送" });
  await feedback.focus();
  const bounds = await simulateKeyboard(page, { resizeInnerHeight: true });
  await expectInsideViewport(dialog, bounds);
  await expectInsideViewport(header, bounds);
  await expectInsideViewport(close, bounds);
  await expectInsideViewport(feedback, bounds);
  await expectInsideViewport(submit, bounds);
  await expect(feedback).toBeFocused();

  const shortBounds = await simulateKeyboard(page, { height: 210, resizeInnerHeight: true });
  const body = dialog.locator(".support-body");
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expectInsideViewport(header, shortBounds);
  await expectInsideViewport(close, shortBounds);
  await expectInsideViewport(submit, shortBounds);
  await close.click();
  await expect(dialog).toBeHidden();
});

test("触屏参会验证输入不触发 Safari 小字体自动缩放", async ({ page }) => {
  await page.goto("/e2e/keyboard-viewport.html?surface=meeting");
  test.skip(!await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "只检查触屏样式");
  await expect(page.locator(".verify-card input")).toHaveCount(2);
  for (const input of await page.locator(".verify-card input").all()) {
    await expect.poll(() => input.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
  }
});

test("窄屏会议聊天聚焦时，固定控制栏保持在键盘上方", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await page.goto("/e2e/keyboard-viewport.html?surface=room");
  await installViewport(page);
  await page.getByTestId("meeting-create").click();
  await page.getByTestId("prejoin-enter").click();
  await page.getByTestId("meeting-chat-input").focus();
  const bounds = await simulateKeyboard(page);
  await expectInsideViewport(page.getByTestId("room-mic"), bounds);
});
