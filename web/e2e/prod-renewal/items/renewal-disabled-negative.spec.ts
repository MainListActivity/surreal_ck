// 关窗负例：/etc/surreal-ck/silent-renew.enabled 删除后，客户端必须实时回到
// 「不启用静默续期」。加速改写浏览器到期秒只用于把普通会话过期路径提前；
// 断言关闭态下没有 prompt=none iframe、没有 renew-scope，且到期后回到正常登录页。
import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../../prod-qa/helpers/auth";
import { hasLoginCredentials, qaEnv } from "../../prod-qa/helpers/env";
import { gotoConfiguredWorkspace } from "../../prod-qa/helpers/workspace";
import { attachObserver, flushEvidence, installEmailMask, sample, type SampleRecord } from "../helpers/observe";
import { mkdirSync } from "node:fs";

const EVIDENCE_DIR = "test-results/prod-renewal";

test("关窗负例：disabled 不走静默链，过期后正常跳登录", async ({ page, context }, testInfo) => {
  test.setTimeout(8 * 60 * 1000);
  const env = qaEnv();
  if (!hasLoginCredentials(env)) {
    testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD");
  }
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await installEmailMask(page, env.email!);
  const state = attachObserver(page);
  const samples: SampleRecord[] = [];

  const renewalConfig = await fetch(`${env.baseUrl}/api/session/renewal-config`, { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { enabled?: boolean } | null;
  expect(renewalConfig?.enabled, "关窗负例必须在 renewal-config enabled=false 后运行").toBe(false);

  const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: 90_000 });
  expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
  await gotoConfiguredWorkspace(page);
  const wsDeadline = Date.now() + 20_000;
  while (!state.mainWsOpen && Date.now() < wsDeadline) await page.waitForTimeout(500);
  expect(state.mainWsOpen, "关窗负例应先建立真实主数据 WSS，避免把未连接误判成未静默续期").toBe(true);

  // 关闭态本身不要求 IdP 会话失效；这里清掉 IdP cookie 只是让「普通重新登录」
  // 停在被真实渲染的登录表单，而不是借仍存在的 IdP 会话自动跳回应用。
  await context.clearCookies({ domain: "o.maplayer.top" });
  await context.clearCookies({ domain: "auth.maplayer.top" });
  await context.clearCookies({ domain: ".maplayer.top" });

  const accelSeconds = Number(process.env.QA_ACCEL_DISABLED_SECONDS ?? "120");
  const acceleratedExpSec = Math.floor((Date.now() + accelSeconds * 1000) / 1000);
  await page.evaluate((v) => window.sessionStorage.setItem("oidc.exp", String(v)), acceleratedExpSec);
  const accelAt = Date.now();
  console.log(`[disabled-negative] 到期点改写为 ${new Date(acceleratedExpSec * 1000).toISOString()}`);

  const beforeShot = testInfo.outputPath("disabled-negative-10-before-expiry.png");
  await page.screenshot({ path: beforeShot });
  await testInfo.attach("disabled-negative-10-before-expiry.png", { path: beforeShot, contentType: "image/png" });

  const deadline = Date.now() + 5 * 60_000;
  let jumpedAt: number | null = null;
  while (Date.now() < deadline) {
    const rec = await sample(page, state, {});
    samples.push(rec);
    const onLogin = page.url().includes("/auth/login") || page.url().includes("o.maplayer.top") || page.url().includes("auth.maplayer.top/login");
    if (onLogin && jumpedAt === null) {
      jumpedAt = Date.now();
      const jumpShot = testInfo.outputPath("disabled-negative-11-jumped-to-login.png");
      await page.screenshot({ path: jumpShot });
      await testInfo.attach("disabled-negative-11-jumped-to-login.png", { path: jumpShot, contentType: "image/png" });
      console.log(`[disabled-negative] 跳转登录于 ${Math.round((jumpedAt - accelAt) / 1000)}s`);
    }
    if (jumpedAt !== null && Date.now() > jumpedAt + 45_000) break;
    await page.waitForTimeout(10_000);
  }

  const finalShot = testInfo.outputPath("disabled-negative-12-final.png");
  await page.screenshot({ path: finalShot });
  await testInfo.attach("disabled-negative-12-final.png", { path: finalShot, contentType: "image/png" });
  flushEvidence(EVIDENCE_DIR, "disabled-negative", state, samples);

  const afterAccel = state.renewEvents.filter((event) => Date.parse(event.t) >= accelAt - 1000);
  const summary = {
    authorizeAttempts: afterAccel.filter((event) => event.kind === "authorize_iframe").length,
    tokenExchangeAttempts: afterAccel.filter((event) => event.kind === "token_exchange").length,
    renewScopeAttempts: afterAccel.filter((event) => event.kind === "renew_scope").length,
    renewScopeStatuses: afterAccel.filter((event) => event.kind === "renew_scope_status").map((event) => event.status),
    jumpedToLogin: jumpedAt !== null,
    finalUrlPath: (() => {
      try { return new URL(page.url()).pathname; } catch { return "unparseable"; }
    })(),
  };
  console.log(`[disabled-negative] 证据摘要 ${JSON.stringify(summary)}`);

  expect(summary.authorizeAttempts, "关闭后不得发起 prompt=none 静默授权").toBe(0);
  expect(summary.tokenExchangeAttempts, "关闭后到期路径不得再发生授权码换票").toBe(0);
  expect(summary.renewScopeAttempts, "关闭后不得发起 /api/session/renew-scope").toBe(0);
  expect(jumpedAt !== null, "本地票据到期后应回正常登录链路").toBe(true);

  const renderedTextLength = await page.evaluate(() => document.body?.innerText.trim().length ?? 0).catch(() => 0);
  const inputCount = await page.locator("input").count().catch(() => 0);
  expect(
    renderedTextLength > 20 || inputCount > 0,
    `登录链路终态不得白屏（text=${renderedTextLength}, inputs=${inputCount}）`,
  ).toBe(true);
});
