// 静默回调落地页泄漏面验收（生产真实浏览器）。
// 背景：Cloudflare 默认给 Pages 注入 Web Analytics beacon，其 POST /cdn-cgi/rum
// 的 Referer 携带完整查询串——静默回调的 code/state 会泄给边缘日志。
// dot 复核口径（2026-12-11）：
// - 重定向白名单只放行「同源 + 两条精确回调路径」的导航；子资源与上报请求一律不放行
// - 泄漏判定要看后续请求的 Referer 头，不能只查 URL
// - 失败只报类别与计数——泄出的查询串本身不能再进 CI 日志
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";

const CALLBACK_PATHS = new Set(["/silent-callback.html", "/silent-callback"]);

test("anon-silent-callback-leak: 最终页零 RUM 请求且安全头齐全", async ({ page }) => {
  test.setTimeout(60_000);
  const env = qaEnv();
  const appOrigin = new URL(env.baseUrl).origin;
  const marker = `probe-${Date.now()}`;

  // 请求审计：不存完整 URL（可能带 marker），只存类别化事实。
  interface RequestFact {
    url: string;
    isNavigation: boolean;
    sameOrigin: boolean;
    path: string;
    referer: string | null;
    urlHasMarker: boolean;
    refererHasMarker: boolean;
  }
  const facts: RequestFact[] = [];
  page.on("request", (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url());
    } catch {
      return;
    }
    const referer = request.headers()["referer"] ?? null;
    facts.push({
      url: request.url(),
      isNavigation: request.isNavigationRequest(),
      sameOrigin: parsed.origin === appOrigin,
      path: parsed.pathname,
      referer,
      urlHasMarker: request.url().includes(marker),
      refererHasMarker: referer !== null && referer.includes(marker),
    });
  });

  // 不带 Cookie/会话——code 是合成的，页面本身不消费它，只测头与注入行为。
  const target = `${env.baseUrl}/silent-callback.html?code=${marker}&state=${marker}`;
  const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
  // 等足 beacon 的异步窗口（rum 脚本通常在 load 后立即 POST）。
  await page.waitForTimeout(4_000);

  expect(response, "落地页无响应").not.toBeNull();
  expect(response!.status(), "落地页必须是最终 200").toBe(200);

  const headers = response!.headers();
  const referrer = headers["referrer-policy"] ?? "";
  expect(referrer, "Referrer-Policy 必须是单一 no-referrer（重复即冲突）").toBe("no-referrer");
  const cache = headers["cache-control"] ?? "";
  expect(cache).toContain("no-store");
  expect(cache).toContain("no-transform");
  const csp = headers["content-security-policy"] ?? "";
  expect(csp, "最终 200 必须有强制 CSP（report-only 不算）").toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors");

  // ---- 泄漏审计（dot 口径）----
  // 1) 带 marker 的请求：只允许「同源 + 精确回调路径 + 导航请求」这一白名单
  //    （.html → 无扩展名的 308 是服务端导航重定向，Playwright 记为独立导航请求）。
  const whitelistOk = (f: RequestFact) =>
    f.sameOrigin && f.isNavigation && CALLBACK_PATHS.has(f.path);
  const urlLeaks = facts.filter((f) => f.urlHasMarker && !whitelistOk(f));
  const refererLeaks = facts.filter((f) => f.refererHasMarker && !whitelistOk(f));

  // 2) 失败只报类别与计数——绝不把带 marker 的 URL/Referer 打进日志。
  const summarize = (leaks: RequestFact[]) => {
    const categories = new Map<string, number>();
    for (const leak of leaks) {
      const category = leak.url.includes("/cdn-cgi/rum")
        ? "cdn-cgi-rum"
        : leak.url.includes("cloudflareinsights.com")
          ? "beacon-script"
          : leak.sameOrigin
            ? `same-origin-${leak.isNavigation ? "navigation" : "subresource"}`
            : `cross-origin-${leak.isNavigation ? "navigation" : "subresource"}`;
      categories.set(category, (categories.get(category) ?? 0) + 1);
    }
    return [...categories.entries()].map(([k, n]) => `${k}×${n}`).join(",") || "none";
  };

  expect(
    urlLeaks.length,
    `marker 出现在非白名单请求 URL：${urlLeaks.length} 次（类别 ${summarize(urlLeaks)}）`,
  ).toBe(0);
  expect(
    refererLeaks.length,
    `marker 出现在非白名单请求 Referer：${refererLeaks.length} 次（类别 ${summarize(refererLeaks)}）`,
  ).toBe(0);

  // 3) RUM/beacon 零请求（类别计数，不含 URL）。
  const rumCount = facts.filter((f) => f.url.includes("/cdn-cgi/rum")).length;
  const beaconCount = facts.filter((f) => f.url.includes("cloudflareinsights.com")).length;
  expect(rumCount, `/cdn-cgi/rum 请求 ${rumCount} 次`).toBe(0);
  expect(beaconCount, `cloudflareinsights 请求 ${beaconCount} 次`).toBe(0);
});
