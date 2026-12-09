import { describe, expect, test } from "bun:test";
import { languageDecision, prefersChinese, redirectFor, regionDecision } from "../src/edge/routing";
import worker from "../src/edge/worker";

describe("边缘跳转", () => {
  test("旧中文路径永久跳转到 /zh/，保留查询串", () => {
    expect(redirectFor("/trial/", "?utm_source=x", true)).toEqual({ location: "/zh/trial/?utm_source=x", status: 301 });
    expect(redirectFor("/bankruptcy", "", true)).toEqual({ location: "/zh/bankruptcy/", status: 301 });
    expect(redirectFor("/privacy/index.html", "", true)).toEqual({ location: "/zh/privacy/", status: 301 });
    expect(redirectFor("/terms/", "", true)).toEqual({ location: "/zh/terms/", status: 301 });
  });

  test("英文首页上线前 / 临时跳转到 /zh/，上线后不跳", () => {
    expect(redirectFor("/", "", false)).toEqual({ location: "/zh/", status: 302 });
    expect(redirectFor("/index.html", "?a=1", false)).toEqual({ location: "/zh/?a=1", status: 302 });
    expect(redirectFor("/", "", true)).toBeNull();
  });

  test("其他路径不跳转", () => {
    expect(redirectFor("/zh/", "", false)).toBeNull();
    expect(redirectFor("/zh/trial/", "", false)).toBeNull();
    expect(redirectFor("/_astro/x.css", "", false)).toBeNull();
  });
});

describe("请求区域", () => {
  const request = (country: string | undefined, cookie?: string) =>
    Object.assign(new Request("https://www.maplayer.top/zh/", { headers: cookie ? { cookie } : {} }), { cf: { country } });
  const assets = {
    fetch: async () => new Response("<html><body>Fixture</body></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  };

  test("按 cf.country 判定，Cookie 覆盖", () => {
    const params = new URLSearchParams();
    expect(regionDecision(request("US"), params).region).toBe("us");
    expect(regionDecision(request("DE"), params).region).toBe("eu");
    expect(regionDecision(request("US", "mp_region=cn"), params).region).toBe("cn");
    expect(regionDecision(request(undefined), params).region).toBe("intl");
  });

  test.each(["us", "eu", "cn", "intl"])("?region=%s 覆盖地理与 Cookie，并写入同一偏好 Cookie", async (region) => {
    const override = Object.assign(new Request(`https://www.maplayer.top/pricing/?region=${region}`, {
      headers: { cookie: `mp_region=${region === "eu" ? "cn" : "eu"}` },
    }), { cf: { country: region === "us" ? "DE" : "US" } });
    const response = await worker.fetch(override, { ASSETS: assets });
    expect(await response.text()).toContain(`<html data-site-region="${region}" data-region="${region}">`);
    expect(response.headers.getSetCookie()).toEqual([
      `mp_region=${region}; Path=/; Max-Age=31536000; SameSite=Lax; Secure; HttpOnly`,
    ]);
  });

  test("非法参数保留原 Cookie 或地理判定，不发出 Set-Cookie", async () => {
    const url = "https://www.maplayer.top/pricing/?region=EU";
    const override = Object.assign(new Request(url, { headers: { cookie: "mp_region=cn" } }), { cf: { country: "DE" } });
    const cookieResponse = await worker.fetch(override, { ASSETS: assets });
    expect(await cookieResponse.text()).toContain('<html data-site-region="cn" data-region="cn">');
    expect(cookieResponse.headers.getSetCookie()).toEqual([]);

    const geoResponse = await worker.fetch(Object.assign(new Request(url), { cf: { country: "DE" } }), { ASSETS: assets });
    expect(await geoResponse.text()).toContain('<html data-site-region="eu" data-region="eu">');
    expect(geoResponse.headers.getSetCookie()).toEqual([]);
  });

  test("同一个页面可以同时记住语言和区域", async () => {
    const override = new Request("https://www.maplayer.top/?lang=en&region=eu", { headers: { "accept-language": "zh-CN" } });
    const response = await worker.fetch(override, { ASSETS: assets });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().map((cookie) => cookie.split(";")[0])).toEqual(["mp_lang=en", "mp_region=eu"]);
  });

  test("首页语言跳转保留区域参数，落地页应用并记住该区域", async () => {
    const initial = new Request("https://www.maplayer.top/?region=eu&utm_source=test", {
      headers: { "accept-language": "zh-CN" },
    });
    const redirect = await worker.fetch(initial, { ASSETS: assets });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://www.maplayer.top/zh/?region=eu&utm_source=test");

    const landing = await worker.fetch(new Request(redirect.headers.get("location")!), { ASSETS: assets });
    expect(await landing.text()).toContain('<html data-site-region="eu" data-region="eu">');
    expect(landing.headers.getSetCookie()[0]).toStartWith("mp_region=eu;");
  });
});

describe("安全响应头", () => {
  const assets = {
    fetch: async () => new Response("<html><body>Fixture</body></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
  };

  test("HTML 与跳转都带 HSTS、Permissions-Policy 与营销站 CSP Report-Only", async () => {
    const page = await worker.fetch(new Request("https://www.maplayer.top/"), { ASSETS: assets });
    for (const response of [page, await worker.fetch(new Request("https://www.maplayer.top/trial"), { ASSETS: assets })]) {
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("permissions-policy")).toContain("geolocation=()");
      expect(response.headers.get("content-security-policy-report-only")).toContain("https://cdn.paddle.com");
      expect(response.headers.get("content-security-policy-report-only")).toContain("https://challenges.cloudflare.com");
      expect(response.headers.get("content-security-policy-report-only")).toContain("frame-ancestors 'self'");
    }
  });
});

describe("首页语言跳转", () => {
  test("识别首选中文", () => {
    expect(prefersChinese("zh-CN,zh;q=0.9,en;q=0.8")).toBe(true);
    expect(prefersChinese("zh-Hant-TW")).toBe(true);
    expect(prefersChinese("en-US,en;q=0.9,zh-CN;q=0.8")).toBe(false);
    expect(prefersChinese("en;q=0.5,zh;q=0.9")).toBe(true);
    expect(prefersChinese("")).toBe(false);
    expect(prefersChinese(null)).toBe(false);
  });

  test("首选中文的访客访问 / 跳到 /zh/，保留查询串", () => {
    expect(languageDecision("/", "?utm=a", "zh-CN,zh;q=0.9", null, true)).toEqual({ redirect: { location: "/zh/?utm=a", status: 302 }, setCookie: null });
  });

  test("点 English 链接后不跳并记住选择；已记住英文的访客不跳", () => {
    const chosen = languageDecision("/", "?lang=en", "zh-CN", null, true);
    expect(chosen.redirect).toBeNull();
    expect(chosen.setCookie).toStartWith("mp_lang=en; Path=/;");
    expect(languageDecision("/", "", "zh-CN", "mp_region=us; mp_lang=en", true)).toEqual({ redirect: null, setCookie: null });
  });

  test("英文访客、其他路径、英文站未上线时都不处理", () => {
    expect(languageDecision("/", "", "en-US", null, true)).toEqual({ redirect: null, setCookie: null });
    expect(languageDecision("/pricing/", "", "zh-CN", null, true)).toEqual({ redirect: null, setCookie: null });
    expect(languageDecision("/", "", "zh-CN", null, false)).toEqual({ redirect: null, setCookie: null });
  });
});
