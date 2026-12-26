// AI 慢模型静默期：发送消息后到首个 token 之间应有进度/思考中 UI，不得死寂。
// 写操作（消耗 QA 账号 AI 额度）——默认不跑，需 QA_ENABLE_WRITE=1。
import { expect } from "@playwright/test";
import { skipUnlessSelected, skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessSelected("ai-silent-period"));
test.beforeEach(() => skipUnlessWrite());

test("ai-silent: 发送后静默期内有进度反馈，最终有回复", async ({ authedPage }) => {
  const page = authedPage;
  test.setTimeout(300_000);
  await enterWritableWorkspace(page);

  // 打开 AI 抽屉：多策略（aria-label / 文案 / 浮动按钮）
  const openers = [
    page.locator('button[aria-label*="AI"], button[aria-label*="ai"]').first(),
    page.locator("button:has-text('AI')").first(),
    page.locator(".ai-fab, .ai-open, [data-testid*='ai-open']").first(),
  ];
  let opened = false;
  for (const opener of openers) {
    if ((await opener.count()) > 0 && (await opener.isVisible().catch(() => false))) {
      await opener.click();
      opened = true;
      break;
    }
  }
  if (!opened) {
    test.skip(true, "未找到 AI 抽屉入口按钮——需确认 QA 工作区套餐含 AI");
  }
  const drawer = page.locator("aside.ai-drawer");
  await expect(drawer, "AI 抽屉应打开").toBeVisible({ timeout: 8_000 });

  const composer = drawer.locator("textarea, input[type='text']").last();
  await expect(composer, "抽屉应有输入框").toBeVisible();
  await composer.fill("用一句话介绍你自己。");
  await page.keyboard.press("Enter");

  // 静默期进度反馈：发送后 5s 内应出现发送中/思考中指示（pending 态、spinner、进度文案任一）
  const progressIndicators = [
    drawer.locator(".sending, .thinking, .progress, [class*='spinner'], [class*='loading']"),
    drawer.locator("text=/正在|思考|处理中|Thinking|Working/"),
  ];
  let progressSeen = false;
  const probeDeadline = Date.now() + 5_000;
  while (Date.now() < probeDeadline && !progressSeen) {
    for (const ind of progressIndicators) {
      if ((await ind.count()) > 0) {
        progressSeen = true;
        break;
      }
    }
    if (!progressSeen) await page.waitForTimeout(200);
  }
  expect(progressSeen, "发送后 5s 内应出现进度/思考中指示（静默期不得无任何反馈）").toBe(true);

  // 最终回复：120s 内出现 assistant 消息内容
  const replyDeadline = Date.now() + 120_000;
  let replied = false;
  while (Date.now() < replyDeadline) {
    const assistantMsgs = drawer.locator(".message.assistant, [class*='assistant'], .reply");
    if ((await assistantMsgs.count()) > 0) {
      const text = await assistantMsgs.last().textContent();
      if (text && text.trim().length > 5) {
        replied = true;
        break;
      }
    }
    await page.waitForTimeout(1_000);
  }
  expect(replied, "120s 内应收到 AI 回复").toBe(true);
});
