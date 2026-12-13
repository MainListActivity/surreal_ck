// 两种失败形态截图取证（加速模式：改写 sessionStorage 到期点，把续期触发提前，
// 不用等 55 分钟——加速只影响观察节奏，失败路径本身完全真实）：
//
// A. IdP 会话失效：登录后清掉 o.maplayer.top 的会话 cookie → 续期 authorize 拿不到
//    会话 → login_required 回弹 → 应用保全后跳转。截图证明提示与跳转形态。
// B. 第三方 cookie 被拦：路由拦截静默 iframe 对 o.maplayer.top 的请求、剥掉 Cookie 头
//   （模拟浏览器分区/拦截第三方 cookie 的效应）→ 同上失败路径。截图证明不卡死、不循环。
//
// QA_ACCEL_SECONDS：把到期点改写到登录后 N 秒（默认 120——下一个 60s refresh
// 周期即进到期前 5 分钟续期窗口；失败路径本身完全真实）。
import { expect, test } from "@playwright/test";
import { loginWithPassword } from "../../prod-qa/helpers/auth";
import { hasLoginCredentials, qaEnv } from "../../prod-qa/helpers/env";
import { gotoConfiguredWorkspace } from "../../prod-qa/helpers/workspace";
import { attachObserver, flushEvidence, installEmailMask, sample, type SampleRecord } from "../helpers/observe";
import { mkdirSync } from "node:fs";

const EVIDENCE_DIR = "test-results/prod-renewal";

async function accelerateExpiry(page: import("@playwright/test").Page): Promise<void> {
  // 把 sessionStorage oidc.exp 改到「2 分钟后」——下一个 60s refresh 周期即进 5 分钟续期窗口。
  // 注意：不改票据本身，只是让应用提前走续期链；失败路径（authorize → login_required）完全真实。
  const accelSeconds = Number(process.env.QA_ACCEL_SECONDS ?? "120");
  const newExp = Math.floor((Date.now() + accelSeconds * 1000) / 1000);
  await page.evaluate((v) => window.sessionStorage.setItem("oidc.exp", String(v)), newExp);
  console.log(`[accel] 到期点改写为 ${new Date(newExp * 1000).toISOString()}`);
}

for (const mode of ["idp_session_lost", "third_party_cookie_blocked"] as const) {
  test(`失败形态：${mode}`, async ({ page, context }, testInfo) => {
    test.setTimeout(20 * 60 * 1000);
    const env = qaEnv();
    if (!hasLoginCredentials(env)) {
      testInfo.skip(true, "缺少 QA_LOGIN_EMAIL / QA_LOGIN_PASSWORD");
    }
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await installEmailMask(page, env.email!);
    const state = attachObserver(page);
    const samples: SampleRecord[] = [];

    const iframeCallbacks: { t: string; kind: string; errorType: string | null }[] = [];
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) return;
      const url = frame.url();
      if (!url.includes("silent-callback.html")) return;
      try {
        const u = new URL(url);
        iframeCallbacks.push({
          t: new Date().toISOString(),
          kind: u.searchParams.has("error") ? "error" : u.searchParams.has("code") ? "code" : "unknown",
          errorType: u.searchParams.get("error"),
        });
      } catch {
        // ignore
      }
    });

    const renewalConfig = await fetch(`${env.baseUrl}/api/session/renewal-config`, { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { enabled?: boolean } | null;
    expect(renewalConfig?.enabled, "生产 renewal-config 必须为 enabled=true；临时开关由运维在验证窗口内显式打开").toBe(true);

    const loginResult = await loginWithPassword(page, env.email!, env.password!, { timeoutMs: 90_000 });
    expect(loginResult.ok, `IdP 登录失败：${loginResult.detail}`).toBe(true);
    await gotoConfiguredWorkspace(page);
    const wsDeadline = Date.now() + 20_000;
    while (!state.mainWsOpen && Date.now() < wsDeadline) await page.waitForTimeout(500);
    expect(state.mainWsOpen, "失败注入前应先建立真实主数据 WSS，避免把未连接误判成续期失败").toBe(true);

    if (mode === "idp_session_lost") {
      // 清掉 IdP 域 cookie——模拟 IdP 会话失效（过期/被撤）。
      const cookies = await context.cookies();
      const idpCookies = cookies.filter((c) => c.domain.includes("maplayer.top"));
      await context.clearCookies({ domain: "o.maplayer.top" });
      await context.clearCookies({ domain: ".maplayer.top" });
      console.log(`[mode] 已清除 IdP 会话 cookie（涉及域条目 ${idpCookies.length}）`);
    } else {
      // 剥掉 iframe 对 IdP 请求的 Cookie 头——模拟第三方 cookie 被浏览器拦截/分区。
      // 只剥 iframe document 请求（resourceType 无法直接读，用 url+authorize 识别），不动顶层导航。
      await context.route("**/o.maplayer.top/**", async (route) => {
        const req = route.request();
        const headers = { ...req.headers() };
        if (req.url().includes("authorize") && req.url().includes("prompt=none")) {
          delete headers.cookie;
        }
        await route.continue({ headers });
      });
      console.log("[mode] 已挂 cookie 剥离路由（仅 prompt=none 授权请求）");
    }

    await accelerateExpiry(page);
    const t0 = Date.now();
    const shotTarget1 = testInfo.outputPath(`${mode}-10-before-renewal.png`);
    await page.screenshot({ path: shotTarget1 });
    await testInfo.attach(`${mode}-10-before-renewal.png`, { path: shotTarget1, contentType: "image/png" });

    // 观察 12 分钟：续期尝试 → login_required → 应用行为。
    const deadline = Date.now() + 12 * 60_000;
    let jumpedAt: number | null = null;
    while (Date.now() < deadline) {
      const rec = await sample(page, state, {});
      samples.push(rec);
      const onLogin = page.url().includes("/auth/login") || page.url().includes("o.maplayer.top");
      if (onLogin && jumpedAt === null) {
        jumpedAt = Date.now();
        const shotJump = testInfo.outputPath(`${mode}-11-jumped-to-login.png`);
        await page.screenshot({ path: shotJump });
        await testInfo.attach(`${mode}-11-jumped-to-login.png`, { path: shotJump, contentType: "image/png" });
        console.log(`[mode] 跳转登录于 ${Math.round((jumpedAt - t0) / 1000)}s`);
      }
      if (jumpedAt !== null && Date.now() > jumpedAt + 90_000) break;
      await page.waitForTimeout(20_000);
    }

    const shotFinal = testInfo.outputPath(`${mode}-12-final.png`);
    await page.screenshot({ path: shotFinal });
    await testInfo.attach(`${mode}-12-final.png`, { path: shotFinal, contentType: "image/png" });
    flushEvidence(EVIDENCE_DIR, mode, state, samples);

    const errorCallbacks = iframeCallbacks.filter((c) => c.kind === "error");
    const summary = {
      mode,
      authorizeAttempts: state.renewEvents.filter((e) => e.kind === "authorize_iframe").length,
      errorCallbacks: errorCallbacks.length,
      errorTypes: errorCallbacks.map((c) => c.errorType),
      jumpedToLogin: jumpedAt !== null,
    };
    console.log(`[mode] 证据摘要 ${JSON.stringify(summary)}`);

    expect(summary.authorizeAttempts, "应观察到静默授权尝试").toBeGreaterThanOrEqual(1);
    expect(
      errorCallbacks.some((c) => c.errorType === "login_required"),
      `${mode} 应回 login_required（不是交互登录页卡死），实际：${JSON.stringify(summary.errorTypes)}`,
    ).toBe(true);
    expect(jumpedAt !== null, "失败确诊后应跳转登录（不卡死、不循环）").toBe(true);
  });
}
