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
  test("四个平台直链和元数据精确匹配已发布的 0.1.5（本地静态检查）", () => {
    expect(new Set(downloads.map((item) => item.id)).size).toBe(4);
    expect(desktopRelease.version).toBe("v0.1.5");
    expect(desktopRelease.releaseUrl).toBe("https://github.com/MainListActivity/surreal_ck/releases/tag/v0.1.5");
    expect(desktopRelease.checksumsUrl).toBe("https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/SHA256SUMS.txt");
    const expected = {
      macos: ["Jiji-macos-universal.dmg", 56224483, "034b8643c66bf4a0a44ba0c9d89bbec6761677743370b12eaa35c348ca114c0f"],
      windows: ["Jiji-windows-x64.exe", 68039168, "190fd4af58453afa950a1d7e409d78900ba74bb434786d6e66748e36069c072c"],
      linux: ["Jiji-linux-x64.tar.gz", 25788538, "33b9e7bc1fe93b2c3a66599974b33afbb1c10b50139fe4249bcdd0a16a120a5e"],
      android: ["Jiji-android.apk", 156244072, "53393eed278052d7f883344aec0f50bf21148384c2bae41c8e7926472148cc78"],
    } as const;
    for (const item of downloads) {
      expect([item.asset, item.sizeBytes, item.sha256]).toEqual([...expected[item.id]]);
      expect(item.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(assetUrl(item)).toBe(`https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.5/${item.asset}`);
    }
  });
  test("正式发布时间按访客设备时区显示", () => {
    expect(desktopRelease.publishedAt).toBe("2027-01-01T11:50:24Z");
    const phoenix = formatDesktopReleaseTime(desktopRelease.publishedAt, "zh", "America/Phoenix");
    const shanghai = formatDesktopReleaseTime(desktopRelease.publishedAt, "en", "Asia/Shanghai");
    expect(phoenix).toContain("2027年1月1日");
    expect(phoenix).toContain("04:50");
    expect(phoenix).toEndWith("(America/Phoenix)");
    expect(shanghai).toContain("Jan 1, 2027");
    expect(shanghai).toContain("19:50");
    expect(shanghai).toEndWith("(Asia/Shanghai)");
    expect(formatDesktopReleaseTime(null, "en", "Asia/Shanghai")).toBeUndefined();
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
