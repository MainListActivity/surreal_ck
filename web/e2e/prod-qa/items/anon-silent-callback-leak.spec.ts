// 静默回调落地页泄漏面验收（生产真实浏览器）。
// 背景：Cloudflare 默认给 Pages 注入 Web Analytics beacon，其 POST /cdn-cgi/rum
// 的 Referer 携带完整查询串——静默回调的 code/state 会泄给边缘日志。
// 裁决：最终 200 页面必须带强制 CSP（script-src 无外部源 → beacon 脚本被拦，
// connect-src 落 default-src 'none' → POST 被拦）+ no-referrer + no-store,no-transform。
// 本用例断言：加载带合成 code/state 的落地页时，真实浏览器对 /cdn-cgi/rum 零请求、
// 对 static.cloudflareinsights.com 零请求；并断言最终响应头三件套齐全且无重复冲突。
import { expect, test } from "@playwright/test";
import { qaEnv } from "../helpers/env";

test("anon-silent-callback-leak: 最终页零 RUM 请求且安全头齐全", async ({ page }) => {
  test.setTimeout(60_000);
  const env = qaEnv();
  const marker = `probe-${Date.now()}`;
  const rumRequests: string[] = [];
  const beaconRequests: string[] = [];
  const allUrls: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    allUrls.push(url);
    if (url.includes("/cdn-cgi/rum")) rumRequests.push(url);
    if (url.includes("cloudflareinsights.com")) beaconRequests.push(url);
  });

  // 不带 Cookie/会话——code 是合成的，页面本身不消费它，只测头与注入行为。
  const target = `${env.baseUrl}/silent-callback.html?code=${marker}&state=${marker}`;
  const response = await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
  // 等足 beacon 的异步窗口（rum 脚本 usually 在 load 后立即 POST）
  await page.waitForTimeout(4_000);

  expect(response, "落地页无响应").not.toBeNull();
  expect(response!.status(), "落地页必须是最终 200（clean-URL 重定向链应已被 Playwright 跟随）").toBe(200);

  const headers = response!.headers();
  // 注意：playwright headers() 同名头合并为逗号串——出现逗号即重复冲突。
  const referrer = headers["referrer-policy"] ?? "";
  expect(referrer, "Referrer-Policy 必须是单一 no-referrer（重复即冲突）").toBe("no-referrer");
  const cache = headers["cache-control"] ?? "";
  expect(cache).toContain("no-store");
  expect(cache).toContain("no-transform");
  const csp = headers["content-security-policy"] ?? "";
  expect(csp, "最终 200 必须有强制 CSP（report-only 不算）").toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors");

  // 核心断言：真实浏览器对 RUM 端点与 beacon 脚本域零请求。
  expect(rumRequests, `命中 /cdn-cgi/rum（Referer 会带 code）：${rumRequests.join(";")}`).toEqual([]);
  expect(beaconRequests, `命中 beacon 脚本域：${beaconRequests.join(";")}`).toEqual([]);

  // 合成标记泄漏审计：marker 只应出现在导航 URL 本身，
  // 任何后续请求（beacon、子资源、上报）携带 marker 即查询串外泄。
  const leaks = allUrls.filter((u) => u.includes(marker) && u !== target);
  expect(leaks, `合成标记泄到后续请求：${leaks.join(";")}`).toEqual([]);
});
