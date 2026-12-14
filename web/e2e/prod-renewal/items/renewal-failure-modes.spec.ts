// 两种失败形态截图取证（加速模式：改写 sessionStorage 到期点，把续期触发提前，
// 不用等 55 分钟——加速只影响观察节奏，失败路径本身完全真实）：
//
// A. IdP 会话失效：登录后清掉 o.maplayer.top 的会话 cookie → 续期 authorize 拿不到
//    会话 → login_required 回弹 → 应用保全后跳转。截图证明提示与跳转形态。
// B. 第三方 cookie 被拦：静默 iframe 对 IdP 的授权请求改经无 cookie 通道发出
//   （模拟浏览器分区/拦截第三方 cookie 的效应）→ 同上失败路径。截图证明不卡死、不循环。
//
// QA_ACCEL_SECONDS：把到期点改写到登录后 N 秒（默认 120——下一个 60s refresh
// 周期即进到期前 5 分钟续期窗口；失败路径本身完全真实）。
import { expect, request as playwrightRequest, test } from "@playwright/test";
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
      await context.clearCookies({ domain: "auth.maplayer.top" });
      await context.clearCookies({ domain: ".maplayer.top" });
      console.log(`[mode] 已清除 IdP 会话 cookie（涉及域条目 ${idpCookies.length}）`);
    } else {
      // 剥掉 iframe 对 IdP 请求的 Cookie 头——模拟第三方 cookie 被浏览器拦截/分区。
      // route.continue/route.fetch 直改 headers 都会被浏览器 cookie jar 重新补上；
      // 因此用无 cookie 的 APIRequestContext 逐跳请求真实 IdP，确认 auth 的最终
      // 302 目标后，让浏览器直接落到该静默回调。IdP 侧看到的是真实无 Cookie 请求，
      // 应用侧仍走真实 callback/postMessage/跳转链。
      const appOrigin = new URL(env.baseUrl).origin;
      const cookieless = await playwrightRequest.newContext();
      const idpOrigins = new Set(["https://o.maplayer.top", "https://auth.maplayer.top"]);
      const stripSilentCookie = async (route: import("@playwright/test").Route): Promise<void> => {
        const req = route.request();
        if (!req.url().includes("authorize") || !req.url().includes("prompt=none")) {
          await route.continue();
          return;
        }
        const forwardHeaders = Object.fromEntries(
          Object.entries(req.headers()).filter(([name]) => !["cookie", "host"].includes(name.toLowerCase())),
        );
        let target = req.url();
        let response = await cookieless.get(target, { headers: forwardHeaders, maxRedirects: 0 });
        for (let hops = 0; hops < 4; hops += 1) {
          const location = response.headers().location;
          if (response.status() < 300 || response.status() >= 400 || !location) break;
          const next = new URL(location, target);
          if (next.origin === appOrigin && next.pathname.startsWith("/silent-callback")) {
            await route.fulfill({ status: 302, headers: { location: next.toString() }, body: "" });
            return;
          }
          if (!idpOrigins.has(next.origin)) break;
          target = next.toString();
          response = await cookieless.get(target, { headers: forwardHeaders, maxRedirects: 0 });
        }
        await route.fulfill({ response });
      };
      await context.route("**/o.maplayer.top/**", stripSilentCookie);
      await context.route("**/auth.maplayer.top/**", stripSilentCookie);
      console.log("[mode] 已挂 cookie 剥离路由（仅 prompt=none 授权请求）");
    }

    await accelerateExpiry(page);
    const t0 = Date.now();
    const shotTarget1 = testInfo.outputPath(`${mode}-10-before-renewal.png`);
    await page.screenshot({ path: shotTarget1 });
    await testInfo.attach(`${mode}-10-before-renewal.png`, { path: shotTarget1, contentType: "image/png" });

    // 观察 12 分钟：续期尝试 → login_required → 应用行为。第三方 cookie 被拦时，
    // 顶层交互登录仍是第一方上下文，可能凭既有 IdP 会话在几百毫秒内自动 SSO 回
    // 工作区；20s 轮询 page.url 会错过这个瞬态，必须以 navEvents 判定回退链。
    const deadline = Date.now() + 12 * 60_000;
    let fallbackAt: number | null = null;
    const loginRequiredEvent = () => state.renewEvents.find((e) => e.kind === "silent_callback" && e.outcome === "error" && e.errorType === "login_required");
    const fallbackNavSeen = () => {
      const firstError = loginRequiredEvent();
      if (!firstError) return false;
      return state.navEvents.some((e) => e.t >= firstError.t && (e.url.includes("/auth/login") || e.url.includes("auth.maplayer.top/login")));
    };
    while (Date.now() < deadline) {
      const rec = await sample(page, state, {});
      samples.push(rec);
      if (fallbackNavSeen() && fallbackAt === null) {
        fallbackAt = Date.now();
        const shotFallback = testInfo.outputPath(`${mode}-11-fallback.png`);
        await page.screenshot({ path: shotFallback });
        await testInfo.attach(`${mode}-11-fallback.png`, { path: shotFallback, contentType: "image/png" });
        console.log(`[mode] 失败回退链于 ${Math.round((fallbackAt - t0) / 1000)}s 确认`);
      }
      if (fallbackAt !== null && Date.now() > fallbackAt + 90_000) break;
      await page.waitForTimeout(20_000);
    }

    const shotFinal = testInfo.outputPath(`${mode}-12-final.png`);
    await page.screenshot({ path: shotFinal });
    await testInfo.attach(`${mode}-12-final.png`, { path: shotFinal, contentType: "image/png" });
    flushEvidence(EVIDENCE_DIR, mode, state, samples);

    const errorCallbacks = state.renewEvents.filter((e) => e.kind === "silent_callback" && e.outcome === "error");
    const firstErrorAt = loginRequiredEvent()?.t ?? null;
    const postFailureToken200 = firstErrorAt !== null && state.renewEvents.some((e) => e.kind === "token_exchange_status" && e.status === 200 && e.t >= firstErrorAt);
    const summary = {
      mode,
      authorizeAttempts: state.renewEvents.filter((e) => e.kind === "authorize_iframe").length,
      errorCallbacks: errorCallbacks.length,
      errorTypes: errorCallbacks.map((c) => c.errorType ?? null),
      fallbackObserved: fallbackAt !== null,
      postFailureToken200,
      finalUrlPath: new URL(page.url()).pathname,
    };
    console.log(`[mode] 证据摘要 ${JSON.stringify(summary)}`);

    expect(summary.authorizeAttempts, "应观察到静默授权尝试").toBeGreaterThanOrEqual(1);
    expect(
      errorCallbacks.some((c) => c.errorType === "login_required"),
      `${mode} 应回 login_required（不是交互登录页卡死），实际：${JSON.stringify(summary.errorTypes)}`,
    ).toBe(true);
    expect(fallbackAt !== null, "失败确诊后应进入交互登录回退链（不卡死、不循环）").toBe(true);
    if (mode === "idp_session_lost") {
      expect(page.url(), "IdP 会话失效后应停在真实登录表单").toContain("auth.maplayer.top/login");
    } else {
      expect(postFailureToken200, "第三方 cookie 被拦后应经顶层第一方 SSO 自动恢复会话").toBe(true);
      expect(page.url(), "第三方 cookie 被拦后应恢复工作区而不是白屏/卡死").toContain("/w/");
    }
  });
}
