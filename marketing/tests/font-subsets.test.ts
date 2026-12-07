import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseUnicodeRange, textInUnicodeRanges, unicodeRangeForText } from "../scripts/generate-font-subsets.mjs";

describe("字体子集 unicode-range", () => {
  test("解析单点、区间与通配符", () => {
    expect(parseUnicodeRange("U+4E00,U+6708-6709,U+??")).toEqual([
      [0x4e00, 0x4e00],
      [0x6708, 0x6709],
      [0x00, 0xff],
    ]);
  });

  test("只保留分片命中的字符", () => {
    expect(textInUnicodeRanges("ab吉cd", parseUnicodeRange("U+41-5A,U+5409"))).toBe("吉");
    expect(textInUnicodeRanges("ab吉cd", parseUnicodeRange("U+61-62"))).toBe("ab");
  });

  test("把字符重新压缩成准确 unicode-range，避免声明字体没有的字形", () => {
    expect(unicodeRangeForText("baac")).toBe("U+61-63");
    expect(unicodeRangeForText("吉吉a")).toBe("U+61,U+5409");
  });
});


describe("字体静态发布配置", () => {
  test("字体文件不经过区域 Worker，并由 Pages 长缓存；CSS 入口保持 no-cache", () => {
    const prepare = readFileSync(fileURLToPath(new URL("../scripts/prepare-sites.mjs", import.meta.url)), "utf8");
    const headers = readFileSync(fileURLToPath(new URL("../public/_headers", import.meta.url)), "utf8");
    expect(prepare).toContain('"/fonts/*"');
    expect(headers).toContain("/fonts/generated/*\n  Cache-Control: public, max-age=31536000, immutable");
    expect(headers).toContain("/fonts/marketing-fonts.*.css\n  Cache-Control: public, max-age=31536000, immutable");
    expect(headers).toContain("/fonts/marketing-fonts.css\n  Cache-Control: no-cache");
  });
});
