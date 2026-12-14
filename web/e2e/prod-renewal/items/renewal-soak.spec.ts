// 生产静默续期真实时间验收（happy path）：
// 登录 → 表格未保存编辑 → 会议开着（best-effort）→ 等票据真实自然到期 →
// 断言：无整页跳转、未保存内容不丢、主 WSS 零断连、续期确实走过 iframe 静默链。
//
// 前置：网页密码登录 TTL=3600（T+55min 触发续期、T+60min 旧票到期）。
// 环境变量：QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD / QA_WORKSPACE_SLUG（与巡检同一套约定），
// QA_RENEW_MEETING=0 可关会议腿（默认开），QA_SOAK_MARGIN_MIN 控制到期后观察余量（默认 8 分钟）。
import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../../prod-qa/helpers/auth";
import { hasLoginCredentials, qaEnv } from "../../prod-qa/helpers/env";
import { gotoConfiguredWorkspace } from "../../prod-qa/helpers/workspace";
import { attachObserver, flushEvidence, installEmailMask, readStoredExpiryMs, sample, type SampleRecord } from "../helpers/observe";
import { mkdirSync } from "node:fs";

const EVIDENCE_DIR = "test-results/prod-renewal";

async function shot(page: import("@playwright/test").Page, testInfo: import("@playwright/test").TestInfo, name: string): Promise<void> {
  const target = testInfo.outputPath(name);
  await page.screenshot({ path: target, fullPage: false });
  await testInfo.attach(name, { path: target, contentType: "image/png" });
}

test("续期 happy path：表格+会议跨真实到期", async ({ page, context }, testInfo) => {
  test.setTimeout(110 * 60 * 1000);
  const env = qaEnv();
  if (!hasLoginCredentials(env)) {
    testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD");
  }
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await installEmailMask(page, env.email!);
  const state = attachObserver(page);
  const samples: SampleRecord[] = [];
  const marginMin = Number(process.env.QA_SOAK_MARGIN_MIN ?? "8");
  // QA_ACCEL_SOAK=1 是 ≤30 分钟授权窗口用的正例加速模式：只改写浏览器里的到期秒，
  // 让真实 iframe/换票/重签/WSS authenticate 链路提前触发；不伪造任何服务端响应。
  const accelSoak = process.env.QA_ACCEL_SOAK === "1";

  // ---------- 运行期开关前置 ----------
  // #793 后静默续期由 /etc/surreal-ck/silent-renew.enabled 显式放开；关闭时不进 iframe。
  // 生产验收必须失败得响亮，不能把「开关关闭导致零续期」当产品通过/跳过。
  const renewalConfig = await fetch(`${env.baseUrl}/api/session/renewal-config`, { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { enabled?: boolean } | null;
  expect(renewalConfig?.enabled, "生产 renewal-config 必须为 enabled=true；临时开关由运维在验证窗口内显式打开").toBe(true);

  // ---------- 登录 ----------
  const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: 90_000 });
  expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
  // 工作区 rescope 前先读 IdP 原始 access token：TTL 验收要求 exp-iat 精确等于配置值。
  const initialTokenTtlSeconds = await page.evaluate(() => {
    const token = window.sessionStorage.getItem("oidc.access_token");
    if (!token) return null;
    try {
      const part = token.split(".")[1];
      const base64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
      const payload = JSON.parse(atob(base64)) as { exp?: unknown; iat?: unknown };
      if (typeof payload.exp !== "number" || typeof payload.iat !== "number") return null;
      return payload.exp - payload.iat;
    } catch {
      return null;
    }
  });
  console.log(`[soak] 初始 IdP access token exp-iat=${initialTokenTtlSeconds ?? "unknown"}s`);
  const expectedTtlSeconds = Number(process.env.QA_EXPECT_TOKEN_TTL_SECONDS ?? "0");
  if (expectedTtlSeconds > 0) {
    expect(initialTokenTtlSeconds, "新签发 IdP access token 的 exp-iat 必须等于目标 TTL").toBe(expectedTtlSeconds);
  }
  await gotoConfiguredWorkspace(page);
  const t0 = Date.now();

  // 登录后读真实到期时刻——一切时间轴以它为准而非 3600 假设值。
  const storedExpiryMs = await readStoredExpiryMs(page);
  if (storedExpiryMs === null) throw new Error("登录后 sessionStorage 应有 Unix 秒形式的 oidc.exp");
  const expiresAtMs = storedExpiryMs;
  expect(expiresAtMs, "登录后 oidc.exp 应在未来").toBeGreaterThan(Date.now());
  const expiryIso = new Date(expiresAtMs).toISOString();
  console.log(`[soak] 票据到期时刻 ${expiryIso}（${Math.round((expiresAtMs - t0) / 1000)}s 后）`);

  // ---------- 会议腿（best-effort，失败不阻断 soak，证据降级如实记录） ----------
  let meetingStatus = "not_attempted";
  if (process.env.QA_RENEW_MEETING !== "0") {
    try {
      const meetingPage = await context.newPage();
      await meetingPage.goto(`${env.baseUrl}/`, { waitUntil: "domcontentloaded" });
      // 新标签无 sessionStorage 会话——靠 IdP 会话免密回签（本身就是被测链路的顺带证据）。
      await meetingPage.waitForTimeout(8_000);
      // 进会议模块：工作区导航里的会议入口。
      const meetingNav = meetingPage.locator('[data-testid*="meeting"], nav a:has-text("会议"), nav button:has-text("会议")').first();
      await expect(meetingNav, "工作区应有会议入口").toBeVisible({ timeout: 20_000 });
      await meetingNav.click();
      const createBtn = meetingPage.locator('[data-testid="meeting-create"]');
      await expect(createBtn, "会议大堂应有发起按钮").toBeVisible({ timeout: 20_000 });
      await createBtn.click();
      // prejoin：直接进会（默认设备配置）。
      const joinBtn = meetingPage.locator('[data-testid="prejoin-enter"], [data-testid="prejoin-join"], [data-testid="meeting-join"]').first();
      await expect(joinBtn, "prejoin 应有入会按钮").toBeVisible({ timeout: 15_000 });
      await joinBtn.click();
      await meetingPage.waitForTimeout(5_000);
      const meetingShot = testInfo.outputPath("02-meeting-joined.png");
      await meetingPage.screenshot({ path: meetingShot });
      await testInfo.attach("02-meeting-joined.png", { path: meetingShot, contentType: "image/png" });
      meetingStatus = "joined";
      // 会议页保持开着——soak 期间它产生真实的 SFU/信令活动。
    } catch (err) {
      meetingStatus = `degraded: ${String(err).slice(0, 200)}`;
      console.log(`[soak] 会议腿降级（不阻断主线）：${meetingStatus}`);
    }
  }

  // ---------- 表格：会议页开好后再制造未保存编辑（避免切页 blur 提前提交/关闭编辑器） ----------
  // 明确把主工作页拉回前台：后台 tab 的 60s refresh 定时器会被浏览器节流，
  // 编辑器焦点语义也不再代表真实用户正在编辑。
  await page.bringToFront();
  await page.waitForTimeout(3_000);
  const workbookEntry = page
    .locator('[data-testid*="workbook"], .workbook-card, .doc-card, a[href*="workbook"]')
    .first();
  await page.waitForTimeout(4_000);
  if ((await workbookEntry.count()) === 0) {
    const createBlank = page.locator("button.qa-brand");
    await expect(createBlank, "首页应有「新建空白工作簿」按钮").toBeVisible({ timeout: 15_000 });
    await createBlank.click();
  } else {
    await workbookEntry.click();
  }
  const addRow = page.locator("button.grid-footer");
  await expect(addRow, "网格应渲染").toBeVisible({ timeout: 30_000 });

  // 未保存内容：进入编辑态输入标记串，不提交（不按 Enter、不转移焦点）。
  const rowNumLocator = page.locator(".grid-row-head__num");
  const rowsBefore = await rowNumLocator.count();
  await addRow.click();
  await expect(rowNumLocator, "追加后行数应增加（空表也必须有一行可编辑）").toHaveCount(rowsBefore + 1, { timeout: 15_000 });
  const dataRows = page.locator('.rgRow:has(.rgCell:not(.disabled))');
  const firstCell = dataRows.last().locator('.rgCell:not(.disabled)').first();
  await firstCell.dblclick();
  await page.waitForTimeout(500);
  const editor = page.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first();
  await expect(editor, "首格应进入编辑态").toBeVisible({ timeout: 5_000 });
  const draft = `未保存草稿_${t0}`;
  await editor.fill("");
  await editor.fill(draft);
  await editor.evaluate((el) => {
    (window as unknown as { __renewalEditorNode?: Element }).__renewalEditorNode = el;
  });
  const editorProbe = async (): Promise<boolean> => await page.evaluate((expected) => {
    const ed = document.querySelector("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea");
    if (!(ed instanceof HTMLInputElement) && !(ed instanceof HTMLTextAreaElement)) return false;
    return (window as unknown as { __renewalEditorNode?: Element }).__renewalEditorNode === ed && ed.value === expected;
  }, draft);
  expect(await editorProbe(), "进入浸泡前必须钉住真实编辑器 DOM 节点").toBe(true);
  await shot(page, testInfo, "01-grid-unsaved-draft.png");

  // ---------- 浸泡：跨过真实到期；授权窗口模式则加速触发同一真实续期链 ----------
  // 自然时间轴：T+expiry-5min 续期触发；T+expiry 旧票耗尽；观察到 expiry+margin。
  // 加速时间轴：只改 sessionStorage 的 Unix 秒到期点，服务端与 IdP 全无 mock。
  let observedExpiryMs = expiresAtMs;
  const originalAccessToken = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
  if (accelSoak) {
    const accelSeconds = Number(process.env.QA_ACCEL_SOAK_SECONDS ?? "120");
    const acceleratedExpSec = Math.floor((Date.now() + accelSeconds * 1000) / 1000);
    await page.evaluate((v) => window.sessionStorage.setItem("oidc.exp", String(v)), acceleratedExpSec);
    observedExpiryMs = acceleratedExpSec * 1000;
    console.log(`[soak] 加速模式：到期秒改写为 ${new Date(observedExpiryMs).toISOString()}（真实签发票据未改）`);
  }
  const endAt = accelSoak ? Date.now() + 15 * 60_000 : observedExpiryMs + marginMin * 60_000;
  let renewalObservedAt: number | null = null;
  let postExpiryShotTaken = false;
  let preExpiryShotTaken = false;

  while (Date.now() < endAt) {
    const rec = await sample(page, state, { editorProbe });
    samples.push(rec);
    if (samples.length % 5 === 1) {
      console.log(
        `[soak] ${rec.elapsedMin}min url=${new URL(rec.url).pathname} ws=${rec.mainWsOpen} wsClose=${rec.mainWsCloseCount} renew=${rec.renewCount} editor=${rec.editorIntact} expIn=${rec.secondsToExpiry}s`,
      );
    }

    if (!preExpiryShotTaken && rec.secondsToExpiry !== null && rec.secondsToExpiry < 400 && rec.secondsToExpiry > 0) {
      preExpiryShotTaken = true;
      await shot(page, testInfo, "03-before-expiry.png");
    }
    if (renewalObservedAt === null && state.renewEvents.some((e) => e.kind === "renew_scope_status" && e.status === 200)) {
      renewalObservedAt = Date.now();
      console.log(`[soak] 静默续期完成（${Math.round((renewalObservedAt - t0) / 60_000)}min 处）`);
      await shot(page, testInfo, "04-after-renewal.png");
    }
    if (!postExpiryShotTaken && Date.now() > observedExpiryMs + 60_000) {
      postExpiryShotTaken = true;
      await shot(page, testInfo, accelSoak ? "05-after-accelerated-expiry.png" : "05-after-original-expiry.png");
    }
    if (accelSoak && renewalObservedAt !== null && Date.now() > renewalObservedAt + 3 * 60_000) {
      console.log("[soak] 加速正例已在续期成功后观察 3 分钟——收尾");
      break;
    }

    // 硬失败早退：整页跳去登录/IdP——续期链已失败，没必要继续泡。
    const topNavs = state.navEvents.filter((e) => Date.parse(e.t) >= t0 - 1000).map((e) => e.url);
    const jumped = topNavs.some(
      (u) => u.includes("o.maplayer.top") || (u.includes("/auth/login") && !u.startsWith("blob:") && topNavs.indexOf(u) > 0),
    );
    if (jumped && Date.now() > t0 + 5 * 60_000) {
      console.log("[soak] 检测到整页跳转——续期链失败，提前结束浸泡取证");
      break;
    }
    await page.waitForTimeout(30_000);
  }

  // ---------- 终态取证与断言 ----------
  const finalRec = await sample(page, state, { editorProbe, note: "final" });
  samples.push(finalRec);
  await shot(page, testInfo, "06-final-state.png");
  flushEvidence(EVIDENCE_DIR, "soak", state, samples);
  // 恢复条只作为诊断证据记录；验收严格要求同一个编辑器 DOM 节点存活。
  const draftRecoveryVisible = await page.locator(".draft-restore-item .draft-text").filter({ hasText: draft }).count() > 0;

  const topNavsAfterLogin = state.navEvents.filter((e) => Date.parse(e.t) >= t0 - 1000).map((e) => e.url);
  const fullPageJump = topNavsAfterLogin.filter(
    (u) => u.includes("o.maplayer.top") || u.includes("/auth/login"),
  );

  const finalAccessToken = await page.evaluate(() => window.sessionStorage.getItem("oidc.access_token"));
  const finalExpiryMs = await readStoredExpiryMs(page);
  const evidence = {
    mode: accelSoak ? "accelerated-positive" : "natural-soak",
    meetingStatus,
    initialTokenTtlSeconds,
    expiryIso,
    observedExpiryIso: new Date(observedExpiryMs).toISOString(),
    accessTokenRotated: Boolean(originalAccessToken && finalAccessToken && originalAccessToken !== finalAccessToken),
    expiryAdvancedAfterRenewal: Boolean(finalExpiryMs && finalExpiryMs > observedExpiryMs),
    renewalObservedMin: renewalObservedAt ? Math.round((renewalObservedAt - t0) / 60_000) : null,
    silentRenewCount: state.renewEvents.filter((e) => e.kind === "authorize_iframe").length,
    tokenExchange200: state.renewEvents.filter((e) => e.kind === "token_exchange_status" && e.status === 200).length,
    renewScope200: state.renewEvents.filter((e) => e.kind === "renew_scope_status" && e.status === 200).length,
    mainWsCloseCount: state.mainWsCloseCount,
    finalEditorIntact: finalRec.editorIntact,
    draftRecoveryVisible,
    fullPageJumpCount: fullPageJump.length,
    framesPerMinuteTail: state.framesReceivedPerMinute.slice(-10),
  };
  console.log(`[soak] 证据摘要 ${JSON.stringify(evidence)}`);

  expect(evidence.accessTokenRotated, "续期成功后会话票据必须轮换（不打印票据本体）").toBe(true);
  expect(evidence.expiryAdvancedAfterRenewal, "续期成功后 oidc.exp 必须推进到新的真实到期点").toBe(true);
  expect(evidence.silentRenewCount, "应观察到至少一次 iframe 静默授权（prompt=none）").toBeGreaterThanOrEqual(1);
  expect(evidence.tokenExchange200, "静默续期授权码换票应成功（200）").toBeGreaterThanOrEqual(1);
  expect(evidence.renewScope200, "候选票必须经 /api/session/renew-scope 按当前工作区重签成功（200）").toBeGreaterThanOrEqual(1);
  expect(evidence.fullPageJumpCount, `整页不应跳转登录/IdP，实际跳转：${JSON.stringify(fullPageJump)}`).toBe(0);
  expect(evidence.mainWsCloseCount, "主数据 WSS 在全程（含续期边界）不应断连").toBe(0);
  expect(evidence.finalEditorIntact, "续期不得销毁正在编辑的 DOM 节点；恢复条只能兜底不能算通过").toBe(true);
  expect(
    state.framesReceivedPerMinute.slice(-5).some((n) => n > 0),
    "到期后 WSS 应仍有帧流动（连接活跃）",
  ).toBe(true);
});
