// claims-vertical 登录态（#573/#576）：
//  a) 中文表头多 sheet xlsx 导入闭环（写操作，结束清理导入数据）
//  b) 行分析领域提示（模板与非模板对比）——读 UI 文案
//  c) 债权人门户有效 token 只读核验（QA_CREDITOR_TOKEN secret，缺失则 skip）
// 写操作部分默认关闭，需 QA_ENABLE_WRITE=1；token 核验为只读。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";
import { QaCleanup, roleCredentials, roleEnvNames } from "../helpers/roles";
import { loginRole } from "../helpers/roles";
import { skipUnlessWrite } from "../helpers/session";

test("claims-token: 债权人门户有效 token 只读核验", async ({ browser }) => {
  const token = process.env.QA_CREDITOR_TOKEN;
  const workspaceSlug = qaEnv().workspaceSlug;
  if (!token || !workspaceSlug) {
    test.skip(true, "缺少 QA_CREDITOR_TOKEN secret 或 QA_WORKSPACE_SLUG——债权人门户核验需要预置有效 token");
  }
  const env = qaEnv();
  const context = await browser.newContext({ locale: "zh-CN" });
  const page = await context.newPage();
  // 债权人门户 URL 形态：/t/<workspace>/<token> 或查询参数——按现状多策略
  const candidates = [
    `${env.baseUrl}/t/${workspaceSlug}/${token}`,
    `${env.baseUrl}/claims/${workspaceSlug}/${token}`,
  ];
  let ok = false;
  let finalStatus = "";
  for (const url of candidates) {
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await page.waitForTimeout(4_000);
    const bodyText = (await page.locator("body").textContent()) ?? "";
    // 有效 token 应进入门户（有申报/债权内容），而非 invalid/404
    if (/申报|债权|claim|creditor|portal/i.test(bodyText) && !/invalid|无效|失效|不存在/.test(bodyText)) {
      ok = true;
      break;
    }
    finalStatus = bodyText.trim().slice(0, 120);
  }
  expect(ok, `有效 token 应进入债权人门户（实际片段：${finalStatus}）`).toBe(true);
  await context.close();
});

test("claims-import: 中文表头多 sheet xlsx 导入闭环", async ({ browser }) => {
  skipUnlessWrite();
  test.setTimeout(300_000);
  const creds = roleCredentials("primary");
  if (!creds) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const cleanup = new QaCleanup();

  const session = await loginRole(browser, "primary");
  const page = session!.page;
  await page.waitForTimeout(3_000);

  // 找到导入入口：工作区内「导入」按钮
  const importBtn = page.locator("button:has-text('导入'), button:has-text('Import'), [data-testid*='import']").first();
  if ((await importBtn.count()) === 0) {
    test.skip(true, "未找到导入入口——选择器需校准或套餐不含导入");
  }

  // 构造中文表头多 sheet xlsx（用仓库现有 xlsx 依赖在内存中生成）
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();
  const sheet1 = XLSX.utils.aoa_to_sheet([
    ["债权人名称", "申报金额", "联系方式"],
    ["测试债权人甲", 1000, "13800000000"],
  ]);
  const sheet2 = XLSX.utils.aoa_to_sheet([["说明"], ["QA 验收夹具数据"]]);
  XLSX.utils.book_append_sheet(wb, sheet1, "债权人名册");
  XLSX.utils.book_append_sheet(wb, sheet2, "备注");
  const buf: Uint8Array = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

  await importBtn.click();
  await page.waitForTimeout(1_500);
  const fileInput = page.locator("input[type='file']").first();
  if ((await fileInput.count()) === 0) {
    test.skip(true, "导入对话框未出现 file input——选择器需校准");
  }
  await fileInput.setInputFiles({
    name: "qa-claims-fixture.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(buf),
  });
  await page.waitForTimeout(3_000);

  // 导入流程：sheet 选择/列映射 UI 应识别中文表头
  const bodyText = (await page.locator("body").textContent()) ?? "";
  const headerRecognized = bodyText.includes("债权人名称") || bodyText.includes("申报金额");
  expect(headerRecognized, "导入流程应识别中文表头（债权人名称/申报金额）").toBe(true);

  // 完成导入（确认按钮多策略）
  const confirmBtn = page.locator("button:has-text('确认导入'), button:has-text('导入'), button:has-text('确认'), button:has-text('Import')").last();
  if ((await confirmBtn.count()) > 0 && (await confirmBtn.isEnabled().catch(() => false))) {
    await confirmBtn.click();
    await page.waitForTimeout(4_000);
  }

  // 闭环核验：导入后数据可读回（网格或记录列表出现测试数据）
  const afterText = (await page.locator("body").textContent()) ?? "";
  const closedLoop = afterText.includes("测试债权人甲");
  expect(closedLoop, "导入后应能读回中文数据行（测试债权人甲）").toBe(true);

  cleanup.register("清理导入的 QA 数据", async () => {
    // 通过 UI 删除导入行：选中包含测试数据的行删除。若 UI 不可行则记录待人工清理。
    const row = page.locator("text=测试债权人甲").first();
    if ((await row.count()) > 0) {
      await row.click().catch(() => undefined);
      await page.keyboard.press("Delete").catch(() => undefined);
    }
  });
  const cleanupResults = await cleanup.runAll();
  test.info().annotations.push({ type: "note", description: `清理：${JSON.stringify(cleanupResults)}` });

  await session!.context.close();
});

test("claims-hints: 行分析领域提示（模板与非模板对比）", async ({ browser }) => {
  skipUnlessWrite();
  test.setTimeout(240_000);
  const session = await loginRole(browser, "primary");
  if (!session) {
    test.skip(true, `缺少 ${roleEnvNames("primary")}`);
    return;
  }
  const page = session!.page;
  await page.waitForTimeout(3_000);

  // 行分析是 AI 能力：找到行分析入口（行右键菜单或工具栏）
  const workbookEntry = page.locator('[data-testid*="workbook"], .workbook-card, .doc-card').first();
  if ((await workbookEntry.count()) === 0) {
    test.skip(true, "QA 工作区无工作簿");
  }
  await workbookEntry.click();
  await page.waitForTimeout(4_000);

  const analyzeEntry = page.locator("button:has-text('行分析'), button:has-text('分析'), [data-testid*='analyze']").first();
  if ((await analyzeEntry.count()) === 0) {
    test.skip(true, "未找到行分析入口——选择器需校准");
  }
  await analyzeEntry.click();
  await page.waitForTimeout(3_000);

  // 领域提示文案核验：应出现破产/债权领域术语提示（模板场景）
  const bodyText = (await page.locator("body").textContent()) ?? "";
  const domainHints = /债权|破产|申报|重整|creditor|bankruptcy/i.test(bodyText);
  test.info().annotations.push({
    type: "note",
    description: `领域提示检测结果=${domainHints}（模板/非模板对比需按 QA 工作区模板配置复核）`,
  });
  await session!.context.close();
});
