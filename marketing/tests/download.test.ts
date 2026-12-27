import { describe, expect, test } from "bun:test";
import { assetUrl, detectDownload, downloads } from "../src/data/desktop";

describe("客户端下载", () => {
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
  test("每个平台只对应一个固定的公开下载文件", () => {
    expect(new Set(downloads.map((item) => item.id)).size).toBe(4);
    for (const { asset } of downloads) {
      expect(assetUrl(asset)).toBe(
        `https://github.com/MainListActivity/surreal_ck/releases/download/v0.1.3-ui.1/${asset}`,
      );
    }
  });
});
