// M06/M08 的匿名入口前置检查，不验证等候室、登录、媒体或真实邀请。
import { expect, test } from "@playwright/test";

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const path of ["/meeting/guest", "/meeting/roster"] as const) {
  test(`anon-meeting: 无邀请、无 cookie 的 ${path} 返回应用外壳`, async ({ playwright }) => {
    // 独立无凭证的 HTTP 上下文；无浏览器子请求，不读取 QA_BASE_URL 或登录 helper。
    const api = await playwright.request.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const res = await api.get(`https://l.maplayer.top${path}`, { maxRedirects: 0, timeout: 15_000 });
      expect(res.status()).toBe(200);
      expect(res.headers()["content-type"]?.includes("text/html")).toBe(true);
      const html = await res.text();
      expect(/<div\s+id=["']app["']/.test(html) && /<script\b[^>]*type=["']module["']/.test(html)).toBe(true);
    } finally { await api.dispose(); }
  });
}
