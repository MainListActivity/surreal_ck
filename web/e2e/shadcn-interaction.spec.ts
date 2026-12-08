import { expect, test } from "@playwright/test";

// SHADCN 验收行为证据：bits-ui 接管浮层/键盘/Escape/外点/焦点陷阱/scroll-lock，
// 复用点行为等价（选中、占位、禁用、空值），RecordPicker 搜索/选中/已选行为等价。
// 传输层是内存假连接；reference-cache 与搜索裁剪逻辑为真实代码路径。

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/shadcn-harness.html");
  await expect(page.getByTestId("harness")).toBeVisible();
});

test("SelectMenu：占位、选中、禁用项与禁用整体行为等价", async ({ page }) => {
  const basic = page.getByTestId("select-basic");
  const trigger = basic.getByRole("button", { name: "方案选择" });
  // 占位符：值不匹配任何选项时显示 placeholder。
  await expect(trigger).toContainText("选择一个方案");

  // 选中：打开浮层选「甲方案」。
  await trigger.click();
  const option = page.getByRole("option", { name: "甲方案" });
  await expect(option).toBeVisible();
  // icon 渲染（复用点 icon 行为等价）：选项内存在 svg。
  await expect(option.locator("svg").first()).toBeVisible();
  await option.click();
  await expect(trigger).toContainText("甲方案");
  await expect(page.getByTestId("select-result")).toHaveText("alpha");

  // 禁用项带 data-disabled 不可选。
  await trigger.click();
  const disabledOption = page.getByRole("option", { name: "禁用项" });
  await expect(disabledOption).toHaveAttribute("data-disabled");
  await page.keyboard.press("Escape");

  // 整体禁用：trigger 禁用。
  const disabledTrigger = page.getByTestId("select-disabled").getByRole("button", { name: "禁用选择" });
  await expect(disabledTrigger).toBeDisabled();
});

test("SelectMenu：空值清除选项行为等价", async ({ page }) => {
  const host = page.getByTestId("select-empty-clear");
  const trigger = host.getByRole("button", { name: "可清除选择" });
  await expect(trigger).toContainText("乙方案");
  await trigger.click();
  await page.getByRole("option", { name: "清除选择" }).click();
  // 空值选项可回读：bits-ui Select 对空字符串值不回退、不错位（历史 regression 风险点）。
  await expect(trigger).toContainText("清除选择");
});

test("SelectMenu：键盘导航、Escape 与外点关闭由 bits-ui 接管", async ({ page }) => {
  const trigger = page.getByTestId("select-basic").getByRole("button", { name: "方案选择" });

  // 外点接管：basic 打开后，浮层外部的 pointerdown 应由 bits-ui 接管关闭。
  // 说明：无 CSS harness 中浮层与下方 trigger 物理重叠，真实点击落点不确定；
  // 这里用合成 pointerdown 验证 bits-ui 的 outside-interaction 关闭逻辑本身。
  await trigger.click();
  await expect(page.getByRole("listbox")).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(3);
  // bits-ui 的 outside 监听器在浮层打开后异步挂接；轮询重发模拟用户连续外点，消除挂接竞态。
  await expect.poll(async () => {
    await page.evaluate(() => {
      for (const type of ["pointerdown", "pointerup"]) {
        document.body.dispatchEvent(new PointerEvent(type, {
          bubbles: true, composed: true, pointerType: "mouse", isPrimary: true, button: 0,
        }));
      }
    });
    return page.getByRole("listbox").count();
  }, { timeout: 5000, intervals: [150, 300, 500] }).toBe(0);

  // Escape 关闭浮层。
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toBeHidden();

  // 键盘打开 + 高亮 + Enter 选中。
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  const listbox = page.getByRole("listbox");
  await expect(listbox).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("select-result")).not.toHaveText("none");
  await expect(listbox).toBeHidden();
});

test("Dialog：bind:open 开关、焦点陷阱、Escape 与 scroll-lock 由 bits-ui 接管", async ({ page }) => {
  await page.getByTestId("open-dialog").click();
  const content = page.getByTestId("dialog-content");
  await expect(content).toBeVisible();

  // 焦点进入弹窗内部（focus trap 入口）。
  await expect.poll(async () => {
    return page.evaluate(() => {
      const el = document.activeElement;
      return !!el && el !== document.body && !!el.closest("[role='dialog'], [data-testid='dialog-content']");
    });
  }).toBe(true);

  // Tab 循环不逃出弹窗。
  for (let i = 0; i < 6; i += 1) await page.keyboard.press("Tab");
  const focusInside = await page.evaluate(() => {
    const el = document.activeElement;
    return !!el && !!el.closest("[role='dialog'], [data-testid='dialog-content']");
  });
  expect(focusInside).toBe(true);

  // scroll-lock：body 被锁定滚动。
  const scrollLocked = await page.evaluate(() => {
    const style = getComputedStyle(document.body);
    return style.overflow === "hidden" || document.body.hasAttribute("data-scroll-locked");
  });
  expect(scrollLocked).toBe(true);

  // store 驱动关闭：确认按钮把 open 布尔写回 false，弹窗随之关闭（bind:open 接线等价）。
  await page.getByTestId("dialog-confirm").click();
  await expect(content).toBeHidden();

  // Escape 关闭。
  await page.getByTestId("open-dialog").click();
  await expect(content).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(content).toBeHidden();
});

test("AlertDialog：bind:open、取消与动作按钮接线等价", async ({ page }) => {
  await page.getByTestId("open-alert").click();
  const content = page.getByTestId("alert-content");
  await expect(content).toBeVisible();
  await expect(content).toContainText("确认操作");
  // 取消关闭。
  await page.getByTestId("alert-cancel").click();
  await expect(content).toBeHidden();
  // 重开后动作关闭。
  await page.getByTestId("open-alert").click();
  await expect(content).toBeVisible();
  await page.getByTestId("alert-action").click();
  await expect(content).toBeHidden();
});

test("RecordPicker：搜索、选中、显示已选行为等价", async ({ page }) => {
  const host = page.getByTestId("picker-host");
  await host.getByRole("button", { name: "选择债权人" }).click();

  // 空查询列出候选（服务端过滤路径：内存假连接按表过滤）。
  const input = page.getByPlaceholder(/搜索|Search|选择/).first();
  await expect(input).toBeVisible({ timeout: 5000 });
  await expect(page.getByText("甲债权人", { exact: true })).toBeVisible({ timeout: 5000 });

  // 搜索过滤：输入「银行」只剩乙银行。
  await input.fill("银行");
  await expect(page.getByText("乙银行", { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText("甲债权人", { exact: true })).toBeHidden();

  // 选中：写回 RecordId 字符串并显示已选 label。
  await page.getByText("乙银行", { exact: true }).click();
  await expect(page.getByTestId("picker-result")).toHaveText("creditor:c2");
  await expect(host).toContainText("乙银行", { timeout: 5000 });

  // 清除：移除已选徽章后写回 null。
  await host.getByRole("button", { name: "移除" }).click();
  await expect(page.getByTestId("picker-result")).toHaveText("cleared");
  await expect(host).not.toContainText("乙银行");
});
