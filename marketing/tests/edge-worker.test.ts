import { describe, expect, test } from "bun:test";
import { redirectFor, requestRegion } from "../src/edge/routing";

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
