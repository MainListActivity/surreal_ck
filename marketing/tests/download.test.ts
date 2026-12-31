import { describe, expect, test } from "bun:test";
import { assetUrl, detectDownload, desktopRelease, downloads, formatDesktopReleaseTime, isAppleMobile, upcomingDesktopRelease } from "../src/data/desktop";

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
  test("四个平台直链均指向已验收的工作区版本", () => {
    expect(new Set(downloads.map((item) => item.id)).size).toBe(4);
    expect(desktopRelease.version).toBe("v0.1.4");
    expect(desktopRelease.publishedAt).toBe("2026-12-29T20:11:56Z");
    expect(desktopRelease.releaseUrl).toEndWith("/tag/v0.1.4");
    expect(desktopRelease.checksumUrl).toEndWith("/download/v0.1.4/SHA256SUMS.txt");
    for (const item of downloads) {
      expect(assetUrl(item)).toBe(`https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.4/${item.asset}`);
    }
  });
  test("下一版草稿没有发布数据，不参与现行下载", () => {
    expect(upcomingDesktopRelease.version).toBeNull();
    expect(upcomingDesktopRelease.publishedAt).toBeNull();
    expect(Object.keys(upcomingDesktopRelease.assets).sort()).toEqual(downloads.map(({ id }) => id).sort());
    for (const { sizeBytes, sha256 } of Object.values(upcomingDesktopRelease.assets)) {
      expect(sizeBytes).toBeNull();
      expect(sha256).toBeNull();
    }
    expect(formatDesktopReleaseTime(upcomingDesktopRelease.publishedAt, "zh", "America/Phoenix")).toBeUndefined();
  });
  test("已发布时刻按访客时区跨午夜显示，缺值和无时区值不显示", () => {
    const phoenix = formatDesktopReleaseTime(desktopRelease.publishedAt, "en", "America/Phoenix");
    const shanghai = formatDesktopReleaseTime(desktopRelease.publishedAt, "en", "Asia/Shanghai");
    expect(phoenix).toContain("Dec 29, 2026");
    expect(phoenix).toContain("13:11");
    expect(phoenix).toEndWith("(America/Phoenix)");
    expect(shanghai).toContain("Dec 30, 2026");
    expect(shanghai).toContain("04:11");
    expect(shanghai).toEndWith("(Asia/Shanghai)");
    expect(formatDesktopReleaseTime("2026-12-29T20:11:56", "zh")).toBeUndefined();
    expect(formatDesktopReleaseTime("not-a-date", "en")).toBeUndefined();
  });
});
