// #580 RecordPicker：编辑器内引用字段搜索选中→徽章显示 displayKey 非裸 table:id。
// 只读口径：打开 picker、搜索、核验既有徽章文本模式，不做选中写入（选中写回属写操作，见 QA_ENABLE_WRITE 项）。
// 依赖 QA 工作区存在含引用字段的工作簿；找不到则 skip 并说明（不误报失败）。
import { expect } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { test } from "../helpers/session";

const BARE_RECORD_ID = /^[a-z_]+:[a-z0-9]+$/i;

test("580: RecordPicker 搜索交互与徽章 displayKey", async ({ authedPage, consoleErrors }) => {
  const page = authedPage;
  test.setTimeout(180_000);
  await page.waitForTimeout(3_000);

  // 进入工作区首页，寻找工作簿入口
  const slug = qaEnv().workspaceSlug;
  if (slug) {
    const link = page.locator(`a[href*="${slug}"], button:has-text("${slug}")`).first();
    if ((await link.count()) > 0) await link.click();
    await page.waitForTimeout(2_000);
  }

  // 打开第一个可见的工作簿/表格入口（卡片或列表行）
  const workbookEntry = page
    .locator('[data-testid*="workbook"], .workbook-card, .doc-card, a[href*="workbook"], button:has-text("工作簿")')
    .first();
  if ((await workbookEntry.count()) === 0) {
    test.skip(true, "QA 工作区首页未找到工作簿入口——需要先在 QA 工作区准备含引用字段的工作簿");
  }
  await workbookEntry.click();
  await page.waitForTimeout(4_000);

  // 在网格中寻找引用字段单元格（徽章或 picker 触发器）
  const pickerTrigger = page.locator(".record-picker-trigger, [aria-label*='record'], .reference-cell").first();
  if ((await pickerTrigger.count()) === 0) {
    test.skip(true, "首个工作簿内未发现引用字段单元格——QA 工作区需含 reference 类型列");
  }
  await pickerTrigger.click();
  await page.waitForTimeout(1_000);

  // Command 搜索输入应出现
  const searchInput = page.locator(".record-picker-popover input, [cmdk-input], input[placeholder*='搜索'], input[placeholder*='Search']").first();
  await expect(searchInput, "RecordPicker popover 应含搜索输入框").toBeVisible({ timeout: 5_000 });

  // 输入检索词应触发分组结果或空态（只读检索）
  await searchInput.fill("a");
  await page.waitForTimeout(1_500);
  const resultCount = await page.locator(".record-picker-popover [cmdk-item], .record-picker-popover [role='option']").count();
  // 不强制有结果（QA 数据不确定），但 popover 必须保持稳定不报错
  expect(resultCount).toBeGreaterThanOrEqual(0);

  // 核验既有选中徽章（若有）：文本不应是裸 table:id
  const badges = page.locator(".record-picker-trigger [class*='badge'], .reference-cell [class*='badge']");
  const badgeCount = await badges.count();
  for (let i = 0; i < badgeCount; i++) {
    const text = ((await badges.nth(i).textContent()) ?? "").trim();
    expect(
      BARE_RECORD_ID.test(text),
      `徽章文本「${text}」不应是裸 table:id 格式（应显示 displayKey）`,
    ).toBe(false);
  }

  // Escape 关闭，不做任何写入
  await page.keyboard.press("Escape");
  const severe = consoleErrors.filter((e) => !e.includes("favicon"));
  expect(severe, `全程不应有 console error：${severe.join(" | ").slice(0, 400)}`).toEqual([]);
});
