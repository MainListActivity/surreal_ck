// 登录后合成监控：登录 → 进入 QA 工作区 → 打开/新建表 → 写一行 → 刷新可见 → 删除该行 → 退出。
// zh 与 en 各一遍（QA_LOCALE 控制，workflow 跑两次）。写操作限定在 QA 工作区，
// 行内容与工作簿命名带 QA_SYNTH 标记，结束删除该行——不留业务污染。
// 凭据缺失时 skip（待 QA 工作区就绪即启用），断言 console 零错误与关键步骤耗时上限。
import { expect } from "@playwright/test";
import { appendFileSync } from "node:fs";
import { collectConsoleErrors, loginWithPassword } from "../helpers/auth";
import { hasLoginCredentials, qaEnv } from "../helpers/env";
import { test } from "../helpers/session";
import { gotoConfiguredWorkspace } from "../helpers/workspace";
import {
  type GridCounts,
  remainingGridMs,
  waitForGridCount,
} from "../helpers/synth-grid-readiness";
import {
  matchExactWorkbookIndex,
  resolveSynthWorkbookName,
} from "../helpers/synth-workbook";

test.skip(process.env.ITEM === "all-including-write", "登录巡检使用独立工作区和固定工作簿");

const LOCALE = process.env.QA_LOCALE === "en" ? "en" : "zh";
test.use({ locale: LOCALE === "en" ? "en-US" : "zh-CN" });

// 关键步骤耗时上限（毫秒）：生产 p95 留足余量，超了说明真实退化。
const STEP_BUDGET_MS = {
  login: 90_000,
  homeToGrid: 45_000,
  writeVisible: 30_000,
  refreshVisible: 30_000,
  deleteGone: 20_000,
} as const;

interface StepTiming {
  step: string;
  ms: number;
  budgetMs: number;
}

const timings: StepTiming[] = [];

function recordStep(step: string, startedAt: number, budgetMs: number): void {
  const ms = Date.now() - startedAt;
  timings.push({ step, ms, budgetMs });
  expect(
    ms,
    `步骤「${step}」耗时 ${ms}ms 超过上限 ${budgetMs}ms`,
  ).toBeLessThanOrEqual(budgetMs);
}

// 机器可读摘要：workflow 告警文案与报告引用。
function flushSummary(): void {
  const out = process.env.QA_SYNTH_SUMMARY;
  if (!out) return;
  appendFileSync(
    out,
    `${JSON.stringify({ locale: LOCALE, timings, at: new Date().toISOString() })}\n`,
    "utf8",
  );
}

async function shot(page: import("@playwright/test").Page, testInfo: import("@playwright/test").TestInfo, name: string): Promise<void> {
  // 成功路径也留截图：artifact 审查要求中文可读的关键步骤证据。
  // outputPath 落进 test-results（artifact 打包路径），并 attach 进报告。
  const target = testInfo.outputPath(name);
  await page.screenshot({ path: target, fullPage: false });
  await testInfo.attach(name, { path: target, contentType: "image/png" });
}

test(`synth: 登录后写读删全链路（${LOCALE}）`, async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const env = qaEnv();
  if (!hasLoginCredentials(env)) {
    testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD（运行时环境变量，不入库）");
  }
  const consoleErrors = collectConsoleErrors(page);
  const t0 = Date.now();

  // 截图打码账号邮箱：artifact 对仓库协作者可见。init script 在每次导航后重建
  // MutationObserver，把文本节点里的邮箱与 @ 前本地部分（含个人身份前缀）替换为打码占位——
  // 成功截图与失败自动截图都不含邮箱明文。input 的 value 不是文本节点，不影响登录输入。
  const emailSecret = env.email!;
  const emailLocal = emailSecret.split("@")[0]!;
  // 反转传入、浏览器端复原：addInitScript 的参数会序列化进 trace 元数据，
  // 明文传入等于把邮箱写进 trace。反转后全文不以连续形式出现。
  const reversed = (s: string) => [...s].reverse().join("");
  await page.context().addInitScript(
    ({ fullRev, localRev }: { fullRev: string; localRev: string }) => {
      const unreverse = (s: string) => [...s].reverse().join("");
      const full = unreverse(fullRev);
      const local = unreverse(localRev);
      const MASK = "qa-synth·已打码";
      const scrub = (root: Node) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        let n = walker.nextNode();
        while (n) {
          nodes.push(n as Text);
          n = walker.nextNode();
        }
        for (const t of nodes) {
          if (t.data.includes(full) || t.data.includes(local)) {
            t.data = t.data.split(full).join(MASK).split(local).join(MASK);
          }
        }
      };
      const install = () => {
        scrub(document.documentElement);
        new MutationObserver((muts) => {
          for (const m of muts) for (const node of Array.from(m.addedNodes)) scrub(node);
        }).observe(document.documentElement, { childList: true, subtree: true });
      };
      if (document.documentElement) install();
      else document.addEventListener("DOMContentLoaded", install, { once: true });
    },
    { fullRev: reversed(emailSecret), localRev: reversed(emailLocal) },
  );

  // en 走 cookie 偏好（应用语言由 mp_lang cookie 决定，默认 zh）——登录前就设置，整遍流程都是英文。
  if (LOCALE === "en") {
    await page.context().addCookies([
      { name: "mp_lang", value: "en", url: env.baseUrl },
    ]);
  }

  // 登录（含耗时断言在 loginWithPassword 超时上限内；这里再记一次预算）
  const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: STEP_BUDGET_MS.login });
  expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
  recordStep("login", t0, STEP_BUDGET_MS.login);

  // 登录会恢复上次离开的工作区；显式进入配置的 QA 工作区，避免跨轮夹具污染。
  await gotoConfiguredWorkspace(page);
  await page.waitForTimeout(3_000);
  const gridStepStart = Date.now();

  // 只打开巡检自己固定的工作簿（默认 Untitled workbook，可通过 QA_SYNTH_WORKBOOK_NAME 覆盖）。
  // 绝不盲点首个卡片，防止其他测试遗留工作簿被误打开；找不到或重名时直接明确报错。
  const targetWorkbookName = resolveSynthWorkbookName(process.env.QA_SYNTH_WORKBOOK_NAME);
  const workbookCards = page.locator(".workbook-card, .doc-card, [data-testid*=\"workbook\"]");
  await expect(
    workbookCards.first(),
    `工作区首页应加载工作簿列表以定位固定巡检工作簿「${targetWorkbookName}」`,
  ).toBeVisible({ timeout: 20_000 });
  const cardCount = await workbookCards.count();
  const cardNames: string[] = [];
  for (let i = 0; i < cardCount; i += 1) {
    const card = workbookCards.nth(i);
    const heading = card.locator("h3").first();
    const label = (await heading.count()) > 0
      ? ((await heading.getAttribute("title")) ?? (await heading.innerText()))
      : await card.innerText();
    cardNames.push(label.trim());
  }
  const targetIndex = matchExactWorkbookIndex(cardNames, targetWorkbookName);
  const targetCard = workbookCards.nth(targetIndex);
  const cardMain = targetCard.locator("button.card-main");
  if ((await cardMain.count()) > 0) {
    await cardMain.first().click();
  } else {
    await targetCard.click();
  }

  // 网格出现：锚定网格底部「添加新记录」按钮（它在网格挂载后才渲染）。
  // 注意 RevoGrid 的 revogr-data 是自定义元素而非 class；行头格带 .disabled，
  // 数据行用 :has(.rgCell:not(.disabled)) 区分；行数以行头编号单元格计。
  const gridShell = page.locator(".grid-shell");
  const addRow = page.locator("button.grid-footer");
  await expect(addRow, "工作簿打开后应渲染网格（底部「添加新记录」按钮可见）").toBeVisible({ timeout: 30_000 });
  const openedTitle = page.locator("strong button").first();
  await expect(
    openedTitle,
    `打开的工作簿标题必须精确匹配固定巡检工作簿「${targetWorkbookName}」`,
  ).toHaveText(targetWorkbookName, { timeout: 10_000 });
  recordStep("homeToGrid", gridStepStart, STEP_BUDGET_MS.homeToGrid);
  await shot(page, testInfo, `01-grid-opened-${LOCALE}.png`);

  // 写一行：底部「添加新记录」追加空行，然后在首行数据单元格写入标记值
  const marker = `QA_SYNTH_${Date.now()}`;
  const rowNumLocator = page.locator(".grid-row-head__num");
  const writeStart = Date.now();
  const countStart = performance.now();
  // 基数就绪、单次点击、追加后严格 +1 共用原有 15 秒，不增加等待预算。
  const countDeadline = countStart + 15_000;
  const countTrace = testInfo.outputPath("synth-grid-readiness.jsonl");
  let lastObservation = "";
  const reportCount = (phase: "before-append" | "after-append", expectedRows?: number) =>
    (counts: GridCounts) => {
      const observation = { locale: LOCALE, phase, expectedRows: expectedRows ?? null, ...counts };
      const key = JSON.stringify(observation);
      if (key === lastObservation) return;
      lastObservation = key;
      appendFileSync(countTrace, `${JSON.stringify({
        ...observation,
        at: new Date().toISOString(),
        elapsedMs: Math.round(performance.now() - countStart),
      })}
`, "utf8");
    };
  const rowsBefore = await waitForGridCount(gridShell, countDeadline, reportCount("before-append"));
  await addRow.click({ timeout: remainingGridMs(countDeadline) });

  // 不再误把异步行号模板尚未绘制当作 0 行；真实源与 DOM 都必须严格 +1。
  await waitForGridCount(gridShell, countDeadline, reportCount("after-append", rowsBefore + 1), rowsBefore + 1);
  await expect(
    rowNumLocator,
    `追加后行数应从 ${rowsBefore} 增加`,
  ).toHaveCount(rowsBefore + 1, { timeout: remainingGridMs(countDeadline) });
  const dataRows = page.locator('.rgRow:has(.rgCell:not(.disabled))');
  const newRowCell = dataRows.last().locator('.rgCell:not(.disabled)').first();
  await newRowCell.dblclick();
  await page.waitForTimeout(500);
  const editor = page.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first();
  await expect(editor, "新行首格应进入编辑态").toBeVisible({ timeout: 5_000 });
  await editor.fill(marker);
  await page.keyboard.press("Enter");

  // 网格内可见
  await expect(
    gridShell.locator(`text=${marker}`).first(),
    `写入的标记值「${marker}」应在网格中可见`,
  ).toBeVisible({ timeout: 15_000 });
  // 新行先以本地草稿渲染；「可见」不等于已持久化。刷新前必须等顶部
  // 未保存草稿徽章消失，否则 reload 会 abort in-flight 保存并造成假失败。
  await expect(
    page.locator(".draft-hint"),
    "刷新前应没有未保存草稿（顶部 draft-hint 消失）",
  ).toHaveCount(0, { timeout: 20_000 });
  recordStep("writeVisible", writeStart, STEP_BUDGET_MS.writeVisible);
  await shot(page, testInfo, `02-row-written-${LOCALE}.png`);

  // 刷新后仍可见（持久化实证）
  const refreshStart = Date.now();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("button.grid-footer"), "刷新后网格应重新渲染").toBeVisible({ timeout: 30_000 });
  await expect(
    gridShell.locator(`text=${marker}`).first(),
    `刷新后标记值「${marker}」应仍然可见（已持久化）`,
  ).toBeVisible({ timeout: 20_000 });
  recordStep("refreshVisible", refreshStart, STEP_BUDGET_MS.refreshVisible);
  await shot(page, testInfo, `03-after-refresh-${LOCALE}.png`);

  // 删除该行：右键行内单元格 → 菜单「删除记录」
  const deleteStart = Date.now();
  const markerCell = gridShell.locator(`.rgCell:has-text("${marker}")`).first();
  await markerCell.click({ button: "right" });
  const menuDelete = page.locator('.row-menu [role="menuitem"].danger, .row-menu button.danger');
  await expect(menuDelete, "右键菜单应有删除项").toBeVisible({ timeout: 5_000 });
  await menuDelete.click();
  await expect(
    gridShell.locator(`text=${marker}`),
    "删除后标记行应消失",
  ).toHaveCount(0, { timeout: 15_000 });
  recordStep("deleteGone", deleteStart, STEP_BUDGET_MS.deleteGone);
  await shot(page, testInfo, `04-row-deleted-${LOCALE}.png`);

  // 噪声过滤：favicon；以及实时连接终止竞争（logout/导航/in-flight 请求撞断线，
  // 自动化高频操作比真人更容易触发；断线续读本身由 reconnect-resume 验收项覆盖）。
  const isNoise = (e: string) =>
    e.includes("favicon") || e.includes("CallTerminatedError") || e.includes("connection was closed") || e.includes("加载工作簿列表失败");
  const preLogoutCount = consoleErrors.length;
  const preLogoutErrors = consoleErrors.filter((e) => !isNoise(e));

  // 退出登录：回首页点「退出登录/Sign out」
  await page.goto(`${env.baseUrl}/`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2_000);
  const logoutButton = page.locator(".account-actions button").last();
  await expect(logoutButton, "首页账号区应有退出按钮").toBeVisible({ timeout: 15_000 });
  await logoutButton.click();
  await page.waitForTimeout(2_000);

  expect(
    preLogoutErrors,
    `退出前业务路径不应有 console error：${preLogoutErrors.join(" | ").slice(0, 400)}`,
  ).toEqual([]);
  const postLogout = consoleErrors.slice(preLogoutCount).filter((e) => !isNoise(e));
  expect(postLogout, `退出后除连接终止噪声外不应有 console error：${postLogout.join(" | ").slice(0, 400)}`).toEqual([]);

  flushSummary();
});
