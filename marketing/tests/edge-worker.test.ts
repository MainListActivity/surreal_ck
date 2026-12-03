import { describe, expect, test } from "bun:test";
import { languageDecision, prefersChinese, redirectFor, requestRegion } from "../src/edge/routing";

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

  test("按 cf.country 判定，Cookie 覆盖", () => {
    expect(requestRegion(request("US"))).toBe("us");
    expect(requestRegion(request("DE"))).toBe("eu");
    expect(requestRegion(request("US", "mp_region=cn"))).toBe("cn");
    expect(requestRegion(request(undefined))).toBe("intl");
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
