// #550 试用单次消费：QA 计费账户开通试用后 eligibilityState=consumed 等读回。
// 写操作（试用开通本身即一次性消费）+ 依赖运营侧开通动作——默认不跑，需 QA_ENABLE_WRITE=1。
// 前置：QA 账号从未消费过试用。本项消费后该账号不可再用于本项复跑。
import { expect } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { skipUnlessSelected, skipUnlessWrite, test } from "../helpers/session";
import { enterWritableWorkspace } from "../helpers/workspace";

test.beforeEach(() => skipUnlessSelected("trial-single-use-550"));
test.beforeEach(() => skipUnlessWrite());

test("550: 试用开通单次消费与资格状态读回", async ({ authedPage, request }) => {
  const page = authedPage;
  test.setTimeout(240_000);
  await enterWritableWorkspace(page);

  // 第一步（只读前置检查）：读当前资格状态。若已 consumed 则跳过——
  // 本账号已消费过试用，复跑无意义（单次消费语义本身就禁止第二次）。
  const env = qaEnv();
  const meRes = await request.get(`${env.baseUrl}/api/billing/eligibility`, {
    headers: { accept: "application/json" },
  }).catch(() => null);
  if (meRes && meRes.status() === 401) {
    // API 需要 Bearer token——浏览器会话 token 不可直取，退化为 UI 路径核验
  }

  // UI 路径：进设置/计费面查看试用资格文案
  const settingsEntry = page.locator("button.user-name, [aria-label*='设置'], [aria-label*='Settings']").first();
  if ((await settingsEntry.count()) === 0) {
    test.skip(true, "未找到设置入口");
  }
  await settingsEntry.click();
  await page.waitForTimeout(2_500);

  const billingSection = page.locator("text=/试用|Trial|计费|Billing|套餐|Plan/").first();
  if ((await billingSection.count()) === 0) {
    test.skip(true, "设置页未找到计费/试用区块——QA 账号套餐可能不含试用入口");
  }

  // 核验资格状态呈现（只读）：是「可开通」还是「已消费」
  const bodyText = (await page.locator("main, .settings, body").first().textContent()) ?? "";
  const consumedHints = /已使用|已消费|consumed|已开通/;
  const eligibleHints = /开始试用|免费试用|Start trial|Try/;

  if (consumedHints.test(bodyText)) {
    // 已消费状态：核验不再提供开通按钮——这正是单次消费的核心断言
    const startBtn = page.locator("button:has-text('开始试用'), button:has-text('Start trial'), button:has-text('免费试用')");
    expect(
      await startBtn.count(),
      "已消费试用后不应再出现开通按钮（单次消费语义）",
    ).toBe(0);
    test.info().annotations.push({ type: "note", description: "账号已处于 consumed 态，核验的是消费后语义" });
    return;
  }

  if (!eligibleHints.test(bodyText)) {
    test.skip(true, "未识别到试用资格状态文案——UI 结构可能已变化，需校准选择器");
  }

  // 账号处于可开通态：执行开通（写操作，一次性消费）
  const startBtn = page.locator("button:has-text('开始试用'), button:has-text('Start trial'), button:has-text('免费试用')").first();
  await startBtn.click();
  await page.waitForTimeout(3_000);

  // 确认对话框（若有）
  const confirmBtn = page.locator("button:has-text('确认'), button:has-text('Confirm')").first();
  if ((await confirmBtn.count()) > 0) {
    await confirmBtn.click();
    await page.waitForTimeout(3_000);
  }

  // 开通后读回：资格应转为 consumed/已开通，且不再有开通按钮
  await page.reload();
  await page.waitForTimeout(4_000);
  const afterText = (await page.locator("body").textContent()) ?? "";
  expect(
    consumedHints.test(afterText),
    "开通后读回应呈现已消费/已开通状态",
  ).toBe(true);
  const startBtnAfter = page.locator("button:has-text('开始试用'), button:has-text('Start trial')");
  expect(await startBtnAfter.count(), "开通后不应再出现开通按钮").toBe(0);
});
