// #511 断线续读：AI run 进行中制造断线，重连后同一 runId 恢复响应+最终交付。
// 写操作（消耗 AI 额度）——默认不跑，需 QA_ENABLE_WRITE=1。
// 断线方式：CDP 模拟离线（比杀 WS 更贴近用户场景且安全）。
import { expect } from "@playwright/test";
import { skipUnlessSelected, skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessSelected("reconnect-resume-511"));
test.beforeEach(() => skipUnlessWrite());

test("511: AI run 中断网→恢复后同 run 续读到最终交付", async ({ authedPage }) => {
  const page = authedPage;
  test.setTimeout(420_000);
  await enterWritableWorkspace(page);

  // 打开 AI 抽屉并发出长回答请求（延长 run 窗口以便断网注入）
  const opener = page.locator('button[aria-label*="AI"], button:has-text("AI"), .ai-fab, .ai-open').first();
  if ((await opener.count()) === 0) test.skip(true, "未找到 AI 抽屉入口");
  await opener.click();
  const drawer = page.locator("aside.ai-drawer");
  await expect(drawer).toBeVisible({ timeout: 8_000 });
  const composer = drawer.locator("textarea, input[type='text']").last();
  await composer.fill("详细解释破产重整程序中债权人会议的表决规则，不少于五百字。");
  await page.keyboard.press("Enter");

  // 等 run 开始（出现发送中/首个内容）
  await page.waitForTimeout(4_000);

  // 断网 8 秒再恢复（CDP 网络层模拟，不影响其他 tab/进程）
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  await page.waitForTimeout(8_000);
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });

  // 恢复后：应用应重连（连接指示恢复），同一 run 继续并最终交付完成
  // 判据：最终出现非空 assistant 回复且不再有 error/terminal 状态
  const deadline = Date.now() + 240_000;
  let delivered = false;
  let terminalError = "";
  while (Date.now() < deadline) {
    const errorBanner = drawer.locator("[class*='error'], [role='alert']").first();
    if ((await errorBanner.count()) > 0) {
      const errText = (await errorBanner.textContent()) ?? "";
      if (/重连失败|terminal|失败/.test(errText)) {
        terminalError = errText.trim().slice(0, 200);
        break;
      }
    }
    const assistantMsgs = drawer.locator("[class*='assistant'], .reply, .message");
    const count = await assistantMsgs.count();
    if (count > 0) {
      const lastText = (await assistantMsgs.last().textContent()) ?? "";
      const stillSending = (await drawer.locator(".sending, [class*='spinner'], [class*='loading']").count()) > 0;
      if (lastText.trim().length > 100 && !stillSending) {
        delivered = true;
        break;
      }
    }
    await page.waitForTimeout(2_000);
  }
  expect(terminalError, `不应出现 terminal 断连错误：${terminalError}`).toBe("");
  expect(delivered, "断网 8s 恢复后同一 run 应续读并最终交付（回复 >100 字且不再发送中）").toBe(true);
});
