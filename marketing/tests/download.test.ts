import { describe, expect, test } from "bun:test";
import { assetUrl, detectDownload, desktopRelease, downloads, formatDesktopReleaseTime, isAppleMobile } from "../src/data/desktop";

describe("客户端下载", () => {
  test("苹果移动设备只展示网页版，普通 Mac 保留下载", () => {
    expect(isAppleMobile("iPhone", 5, "iPhone")).toBe(true);
    expect(isAppleMobile("iPad", 5, "iPad")).toBe(true);
    expect(isAppleMobile("Macintosh", 5, "MacIntel")).toBe(true);
    expect(isAppleMobile("Macintosh", 0, "MacIntel")).toBe(false);
    expect(isAppleMobile("Android", 5, "Linux")).toBe(false);
    expect(isAppleMobile("Linux; Android 14", 5, "MacIntel")).toBe(false);
  });
  const cases = [
    ["Macintosh; Intel Mac OS X 10_15_7", 0, "MacIntel", "macos"],
    ["Windows NT 10.0; Win64; x64", 0, "Win32", "windows"],
    ["X11; Linux x86_64", 0, "Linux x86_64", "linux"],
    ["X11; Linux x86_64", 0, "MacIntel", "linux"],
    ["Windows NT 10.0; Win64; x64", 0, "MacIntel", "windows"],
    ["Linux; Android 14; K", 5, "Linux armv8l", "android"],
    ["Linux; Android 13; x86_64", 5, "Linux x86_64", "android"],
    ["Macintosh; Intel Mac OS X 10_15_7", 5, "MacIntel", undefined],
    ["iPhone; CPU iPhone OS 17 like Mac OS X", 5, "iPhone", undefined],
    ["X11; CrOS x86_64", 0, "Linux x86_64", undefined],
    ["X11; Linux aarch64", 0, "Linux aarch64", undefined],
    ["Windows NT 6.1", 0, "Win32", undefined],
    ["", 0, "", undefined],
  ] as const;
  for (const [ua, touch, platform, expected] of cases) {
    test(`${platform} / ${touch} / ${ua}`, () => {
      expect(detectDownload(ua, touch, platform)).toBe(expected);
    });
  }
  test("四个平台直链和元数据精确匹配 0.1.5 发布资料（不访问尚未公开的文件）", () => {
    expect(new Set(downloads.map((item) => item.id)).size).toBe(4);
    expect(desktopRelease.version).toBe("v0.1.5");
    expect(desktopRelease.releaseUrl).toBe("https://github.com/MainListActivity/surreal_ck/releases/tag/v0.1.5");
    const expected = {
      macos: ["Jiji-macos-universal.dmg", 56148964, "b12ac1e5959c8b1bf6cc038f9d0d53f9a0389a5f41d641dc69e778a0e51717d7"],
      windows: ["Jiji-windows-x64.exe", 67902464, "acbd06b52c93b32120cdea38351f688918595c5d58ace32bc21fafffa907f1a0"],
      linux: ["Jiji-linux-x64.tar.gz", 25759803, "c33054681ef268f22d65d7cc1da9d5ee4948e8de00a6077300e888ccb7d743bc"],
      android: ["Jiji-android.apk", 155519080, "f381ad8e1ac35af94890fc721864912a64002a4e6f4ef4073ccf613ba77a282f"],
    } as const;
    for (const item of downloads) {
      expect([item.asset, item.sizeBytes, item.sha256]).toEqual([...expected[item.id]]);
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(assetUrl(item)).toBe(`https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/${item.asset}`);
    }
  });
  test("真实发布时间未知时不伪造日期", () => {
    expect(desktopRelease.publishedAt).toBeNull();
    expect(formatDesktopReleaseTime(desktopRelease.publishedAt, "zh", "America/Phoenix")).toBeUndefined();
    expect(formatDesktopReleaseTime(desktopRelease.publishedAt, "en", "Asia/Shanghai")).toBeUndefined();
  });
  test("显式合成时刻按访客时区跨午夜显示，缺值和无时区值不显示", () => {
    // 仅为时区算法的合成瞬间，不是 v0.1.5 的发布时间。
    const fixture = "2027-01-01T02:30:00Z";
    const phoenix = formatDesktopReleaseTime(fixture, "en", "America/Phoenix");
    const shanghai = formatDesktopReleaseTime(fixture, "en", "Asia/Shanghai");
    expect(phoenix).toContain("Dec 31, 2026");
    expect(phoenix).toContain("19:30");
    expect(phoenix).toEndWith("(America/Phoenix)");
    expect(shanghai).toContain("Jan 1, 2027");
    expect(shanghai).toContain("10:30");
    expect(shanghai).toEndWith("(Asia/Shanghai)");
    expect(formatDesktopReleaseTime("2026-12-29T20:11:56", "zh")).toBeUndefined();
    expect(formatDesktopReleaseTime("not-a-date", "en")).toBeUndefined();
  });
});
