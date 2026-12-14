import { expect, test } from "@playwright/test";

test("VO04 浏览器覆盖 snapshot/LIVE 竞态、断线重连、快速 workspace 切换、生命周期动作与资源清理", async ({ page }) => {
  await page.goto("/e2e/office-runtime.html");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const result = await page.evaluate(() => window.officeRuntimeAcceptance?.());
  expect(result?.ok).toBe(true);
  expect(result?.passed).toEqual([
    "snapshot-live-race-and-cleanup",
    "reconnect-recovery",
    "fast-workspace-switch",
    "lifecycle-and-office-request",
  ]);
});

test("VO04 办公室 UI 展示花名册/状态并支持任务与报告钻取", async ({ page }) => {
  await page.goto("/e2e/office-ui.html?case=loaded");
  await expect(page.getByText("完成年度债权申报")).toBeVisible();
  await expect(page.getByText("项目经理").first()).toBeVisible();
  await expect(page.getByText("在岗")).toBeVisible();
  await expect(page.getByText("实时")).toBeVisible();
  await expect(page.getByRole("button", { name: /暂停/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /退休/ })).toBeVisible();

  await page.locator(".activity-card").filter({ hasText: "整理债权申报材料" }).locator(".activity-summary").click();
  await expect(page.getByText("相关消息")).toBeVisible();
  await expect(page.locator(".drilldown").getByText("已开始检查材料")).toBeVisible();
  await expect(page.getByText("相关报告")).toBeVisible();
  await page.locator(".thread-link").click();
  await expect(page.getByText("第一份真实库报告").last()).toBeVisible();
  await expect(page.getByText("补充签收单")).toBeVisible();
});

test("VO04 办公室 UI 明确覆盖加载、错误、空状态和连接恢复状态；普通成员无生命周期动作", async ({ page }) => {
  await page.goto("/e2e/office-ui.html?case=loading");
  await expect(page.getByText("正在连接办公室…")).toBeVisible();

  await page.goto("/e2e/office-ui.html?case=error");
  await expect(page.getByText(/办公室数据加载失败/)).toBeVisible();

  await page.goto("/e2e/office-ui.html?case=empty");
  await expect(page.getByText(/还没有虚拟员工/)).toBeVisible();
  await expect(page.getByText("办公室还没有活动。")).toBeVisible();

  await page.goto("/e2e/office-ui.html?case=reconnecting");
  await expect(page.getByText("重连中")).toBeVisible();

  await page.goto("/e2e/office-ui.html?case=loaded&admin=0");
  await expect(page.getByText("项目经理").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /暂停/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /退休/ })).toHaveCount(0);
});

test("English office empty state has no untranslated UI", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "mp_lang", value: "en", url: baseURL! }]);
  await page.goto("/e2e/office-ui.html?case=empty");
  const office = page.locator(".office-screen");
  await expect(office).toHaveAttribute("lang", "en-US");
  await expect(office).toContainText("No virtual employees");
  expect(await office.innerText()).not.toMatch(/\p{Script=Han}/u);
});
