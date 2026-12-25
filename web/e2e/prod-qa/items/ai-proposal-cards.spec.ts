// AI-006/007：提案卡（proposed workspace patch）与快照。写操作（触发 AI 提案+可能确认写入）——
// 默认不跑，需 QA_ENABLE_WRITE=1。提案确认会写 QA 工作区数据。
import { expect } from "@playwright/test";
import { skipUnlessSelected, skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessSelected("ai-proposal-cards"));
test.beforeEach(() => skipUnlessWrite());

test("ai-proposals: 触发结构提案→提案卡渲染→快照/diff 可见", async ({ authedPage }) => {
  const page = authedPage;
  test.setTimeout(300_000);
  await enterWritableWorkspace(page);

  // 打开 AI 抽屉
  const opener = page.locator('button[aria-label*="AI"], button:has-text("AI"), .ai-fab, .ai-open').first();
  if ((await opener.count()) === 0) {
    test.skip(true, "未找到 AI 抽屉入口");
  }
  await opener.click();
  const drawer = page.locator("aside.ai-drawer");
  await expect(drawer).toBeVisible({ timeout: 8_000 });

  // 发出会产生结构提案的请求
  const composer = drawer.locator("textarea, input[type='text']").last();
  await composer.fill("新建一张表，名字叫 QA验收提案测试，包含一个文本字段「标题」。");
  await page.keyboard.press("Enter");

  // 等待提案卡：pending intent / proposal card / 确认按钮
  const deadline = Date.now() + 150_000;
  let proposalFound = false;
  let snapshotVisible = false;
  while (Date.now() < deadline) {
    const confirmBtn = drawer.locator("button:has-text('确认'), button:has-text('Confirm'), button:has-text('应用'), button:has-text('Apply')");
    const card = drawer.locator("[class*='proposal'], [class*='pending'], [class*='patch']");
    if ((await confirmBtn.count()) > 0 || (await card.count()) > 0) {
      proposalFound = true;
      // 快照/diff：提案卡应展示变更内容（表名或字段名可见）
      const cardText = (await card.first().textContent()) ?? (await confirmBtn.first().locator("xpath=ancestor::*[3]").textContent().catch(() => "")) ?? "";
      if (cardText.includes("QA验收提案测试") || cardText.includes("标题")) snapshotVisible = true;
      break;
    }
    await page.waitForTimeout(1_500);
  }
  expect(proposalFound, "150s 内应出现提案卡（含确认/应用按钮）").toBe(true);
  expect(snapshotVisible, "提案卡应展示快照/diff 内容（拟建表名或字段名）").toBe(true);
  // 不点确认——避免写 QA 工作区结构；提案卡渲染核验即完成。留待人工或后续显式写项。
});
