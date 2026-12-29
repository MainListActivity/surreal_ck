import { describe, expect, test } from "bun:test";
import { assetUrl, detectDownload, desktopRelease, downloads, isAppleMobile } from "../src/data/desktop";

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
  test("桌面端升级至 v0.1.4，Android 保留 v0.1.3 和对应的校验清单", () => {
    expect(new Set(downloads.map((item) => item.id)).size).toBe(4);
    expect(desktopRelease.releaseUrl).toEndWith("/tag/v0.1.4");
    expect(desktopRelease.checksumUrl).toEndWith("/download/v0.1.4/SHA256SUMS.txt");
    expect(desktopRelease.androidChecksumUrl).toEndWith("/download/v0.1.3/SHA256SUMS.txt");
    for (const item of downloads) {
      const version = item.id === "android" ? "v0.1.3" : "v0.1.4";
      expect(assetUrl(item)).toBe(`https://github.com/MainListActivity/surreal_ck/releases/download/${version}/${item.asset}`);
    }
  });
});
