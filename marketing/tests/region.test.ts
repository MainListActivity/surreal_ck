import { describe, expect, test } from "bun:test";
import { regionForCountry, regionOverrideFromCookie, regionProfiles, resolveRegion } from "../src/regions/region";

describe("区域判定", () => {
  test("按国家归到 us / eu / cn / intl", () => {
    expect(regionForCountry("US")).toBe("us");
    expect(regionForCountry("cn")).toBe("cn");
    expect(regionForCountry("DE")).toBe("eu");
    expect(regionForCountry("PL")).toBe("eu");
    expect(regionForCountry("GB")).toBe("eu");
    expect(regionForCountry("NO")).toBe("eu");
    expect(regionForCountry("JP")).toBe("intl");
    expect(regionForCountry("HK")).toBe("intl");
    expect(regionForCountry(undefined)).toBe("intl");
    expect(regionForCountry("T1")).toBe("intl");
  });

  test("访客显式选择优先于地理判定，非法值忽略", () => {
    expect(resolveRegion("US", "cn")).toBe("cn");
    expect(resolveRegion("US", "mars")).toBe("us");
    expect(resolveRegion("FR", null)).toBe("eu");
  });

  test("从 Cookie 请求头读取区域偏好", () => {
    expect(regionOverrideFromCookie("a=1; mp_region=eu; b=2")).toBe("eu");
    expect(regionOverrideFromCookie("mp_region=xx")).toBeNull();
    expect(regionOverrideFromCookie("other=us")).toBeNull();
    expect(regionOverrideFromCookie(null)).toBeNull();
  });

  test("欧盟在指定欧盟代表之前不展示托管版；intl 与 us 共用法律文本", () => {
    expect(regionProfiles.eu.modules.hosted).toBe(false);
    expect(regionProfiles.eu.modules.privateCloud).toBe(true);
    expect(regionProfiles.intl.legalSet).toBe("us");
    expect(regionProfiles.cn.modules.bankruptcyCn).toBe(true);
    expect(regionProfiles.us.modules.bankruptcyCn).toBe(false);
  });
});
