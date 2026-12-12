// 停用账号后的续期拒绝验收（真实时间）：
// 登录 → 表格未保存编辑 → 操作员在票据续期窗口前停用账号（外部协调步骤）→
// 续期触发时 IdP 应回 login_required（不是停在登录页）→ 应用行为取证。
//
// 关键观测（dot 验收口径）：
// - 静默 iframe 回调必须带 error=login_required（不是加载出交互登录页 HTML）
// - 应用给明确提示并跳转登录（跳转是对的），而不是静默卡死或反复循环
// - 跳转前 runSessionPreservers 已跑（保全钩子），如实记录注册覆盖情况
//
// 协调：spec 每 30s 采样并把状态写进 samples；操作员在 T+30~50min 之间执行停用。
// 环境变量同 soak。QA_REJECT_OBSERVE_MIN 控制到期后额外观察分钟数（默认 15）。
import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../../prod-qa/helpers/auth";
import { hasLoginCredentials, qaEnv } from "../../prod-qa/helpers/env";
import { attachObserver, flushEvidence, installEmailMask, readStoredExpiryMs, sample, type SampleRecord } from "../helpers/observe";
import { mkdirSync } from "node:fs";

const EVIDENCE_DIR = "test-results/prod-renewal";

test("停用账号：续期拒绝与明确提示", async ({ page }, testInfo) => {
  test.setTimeout(110 * 60 * 1000);
  const env = qaEnv();
  if (!hasLoginCredentials(env)) {
    testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD");
  }
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await installEmailMask(page, env.email!);
  const state = attachObserver(page);
  const samples: SampleRecord[] = [];
  const observeMin = Number(process.env.QA_REJECT_OBSERVE_MIN ?? "15");
  // QA_ACCEL_REJECT=1：授权窗口用加速模式。只改浏览器到期秒提前触发真实 authorize；
  // 停用/拒绝/跳转全是生产真实行为。操作员看到「加速模式已就绪」日志后立即停用主体。
  const accelReject = process.env.QA_ACCEL_REJECT === "1";

  // 观察 iframe 回调帧导航——login_required 回弹 vs 登录页 HTML 的决定性证据。
  const iframeCallbacks: { t: string; kind: "error" | "code" | "unknown"; errorType: string | null }[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) return;
    const url = frame.url();
    if (!url.includes("silent-callback.html")) return;
    let kind: "error" | "code" | "unknown" = "unknown";
    let errorType: string | null = null;
    try {
      const u = new URL(url);
      // 只记参数名与 error 值，绝不记 code/state（一次性凭据，仍需最小化暴露）。
      if (u.searchParams.has("error")) {
        kind = "error";
        errorType = u.searchParams.get("error");
      } else if (u.searchParams.has("code")) {
        kind = "code";
      }
    } catch {
      // ignore
    }
    iframeCallbacks.push({ t: new Date().toISOString(), kind, errorType });
  });

  const renewalConfig = await fetch(`${env.baseUrl}/api/session/renewal-config`, { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { enabled?: boolean } | null;
  expect(renewalConfig?.enabled, "生产 renewal-config 必须为 enabled=true；临时开关由运维在验证窗口内显式打开").toBe(true);

  const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: 90_000 });
  expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
  const t0 = Date.now();
  const storedExpiryMs = await readStoredExpiryMs(page);
  if (storedExpiryMs === null) throw new Error("登录后 sessionStorage 应有 Unix 秒形式的 oidc.exp");
  const expiresAtMs = storedExpiryMs;
  expect(expiresAtMs).toBeGreaterThan(Date.now());
  console.log(`[reject] 票据到期 ${new Date(expiresAtMs).toISOString()}——请在此前 5-30 分钟执行账号停用`);

  // 打开网格 + 未保存草稿（与 soak 同法）
  await page.waitForTimeout(3_000);
  const workbookEntry = page.locator('[data-testid*="workbook"], .workbook-card, .doc-card, a[href*="workbook"]').first();
  await page.waitForTimeout(4_000);
  if ((await workbookEntry.count()) === 0) {
    await page.locator("button.qa-brand").click();
  } else {
    await workbookEntry.click();
  }
  const addRow = page.locator("button.grid-footer");
  await expect(addRow, "网格应渲染").toBeVisible({ timeout: 30_000 });
  const rowNumLocator = page.locator(".grid-row-head__num");
  const rowsBefore = await rowNumLocator.count();
  await addRow.click();
  await expect(rowNumLocator, "追加后行数应增加（空表也必须有一行可编辑）").toHaveCount(rowsBefore + 1, { timeout: 15_000 });
  const dataRows = page.locator('.rgRow:has(.rgCell:not(.disabled))');
  await dataRows.last().locator('.rgCell:not(.disabled)').first().dblclick();
  await page.waitForTimeout(500);
  const editor = page.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first();
  await expect(editor).toBeVisible({ timeout: 5_000 });
  const draft = `停用验收草稿_${t0}`;
  await editor.fill(draft);

  const editorProbe = async (): Promise<boolean> => {
    const ed = page.locator("revogr-data input, revogr-data textarea, revo-grid input, revo-grid textarea").first();
    if ((await ed.count()) === 0) return false;
    return (await ed.inputValue().catch(() => "")) === draft;
  };

  let observedExpiryMs = expiresAtMs;
  if (accelReject) {
    const accelSeconds = Number(process.env.QA_ACCEL_REJECT_SECONDS ?? "120");
    const acceleratedExpSec = Math.floor((Date.now() + accelSeconds * 1000) / 1000);
    await page.evaluate((v) => window.sessionStorage.setItem("oidc.exp", String(v)), acceleratedExpSec);
    observedExpiryMs = acceleratedExpSec * 1000;
    console.log(`[reject] 加速模式已就绪：到期秒 ${new Date(observedExpiryMs).toISOString()}——现在停用测试主体`);
  }

  // 观察到「到期 + observeMin」或整页跳转登录后再多取 3 分钟证据。
  const endAt = accelReject ? Date.now() + 12 * 60_000 : observedExpiryMs + observeMin * 60_000;
  let jumpShotTaken = false;
  let jumpedAt: number | null = null;
  while (Date.now() < endAt) {
    const rec = await sample(page, state, { editorProbe });
    samples.push(rec);
    const onLoginPage = page.url().includes("/auth/login") || page.url().includes("o.maplayer.top");
    if (onLoginPage && jumpedAt === null) {
      jumpedAt = Date.now();
      console.log(`[reject] 整页跳转登录发生在 ${Math.round((jumpedAt - t0) / 60_000)}min`);
      if (!jumpShotTaken) {
        jumpShotTaken = true;
        const target = testInfo.outputPath("10-after-jump-login.png");
        await page.screenshot({ path: target });
        await testInfo.attach("10-after-jump-login.png", { path: target, contentType: "image/png" });
      }
      // 跳了之后再观察 3 分钟就收尾——证提示明确、无循环跳回。
      if (Date.now() > jumpedAt + 3 * 60_000) break;
    }
    if (jumpedAt !== null && Date.now() > jumpedAt + 3 * 60_000) break;
    if (!onLoginPage && samples.length % 5 === 1) {
      console.log(`[reject] ${rec.elapsedMin}min renew=${rec.renewCount} editor=${rec.editorIntact} iframeErr=${iframeCallbacks.filter((c) => c.kind === "error").length}`);
    }
    await page.waitForTimeout(30_000);
  }

  const finalTarget = testInfo.outputPath("11-final.png");
  await page.screenshot({ path: finalTarget });
  await testInfo.attach("11-final.png", { path: finalTarget, contentType: "image/png" });
  flushEvidence(EVIDENCE_DIR, "reject", state, samples);

  const errorCallbacks = iframeCallbacks.filter((c) => c.kind === "error");
  const summary = {
    iframeCallbacks: iframeCallbacks.length,
    errorCallbacks: errorCallbacks.length,
    errorTypes: errorCallbacks.map((c) => c.errorType),
    authorizeAttempts: state.renewEvents.filter((e) => e.kind === "authorize_iframe").length,
    jumpedToLogin: jumpedAt !== null,
    jumpAfterMin: jumpedAt ? Math.round((jumpedAt - t0) / 60_000) : null,
  };
  console.log(`[reject] 证据摘要 ${JSON.stringify(summary)}`);

  // dot 验收口径：必须见到 login_required 错误回弹（不是交互登录页卡死）。
  expect(
    errorCallbacks.length,
    `iframe 回调应带 error=login_required——若为零说明停在登录页 HTML（#52 未生效）。全部回调：${JSON.stringify(iframeCallbacks)}`,
  ).toBeGreaterThanOrEqual(1);
  expect(
    errorCallbacks.some((c) => c.errorType === "login_required"),
    `error 类型应为 login_required，实际：${JSON.stringify(summary.errorTypes)}`,
  ).toBe(true);
  // 不允许静默卡死：要么跳转登录，要么应用内有明确提示（跳转证据为主）。
  expect(summary.jumpedToLogin, "续期被拒后应整页跳转登录（保全后），不应停留在原页卡死").toBe(true);
});
