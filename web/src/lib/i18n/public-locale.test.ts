import { expect, test } from "bun:test";
import { publicLocaleUrl, resolvePublicLocale } from "./public-locale";

test("免登录会议优先使用 URL 语言，持久偏好缺省时读取浏览器语言", () => {
  expect(resolvePublicLocale("?lang=en-US", ["zh-CN"], "mp_lang=zh")).toBe("en");
  expect(resolvePublicLocale("?lang=zh-Hans", ["en-GB"], "mp_lang=en")).toBe("zh");
  expect(resolvePublicLocale("", ["ja", "en-GB"])).toBe("en");
  expect(resolvePublicLocale("?lang=unsupported", ["en"], "mp_lang=zh")).toBe("zh");
  expect(resolvePublicLocale("", ["fr"])).toBe("zh");
});

test("会议页切换语言保留路径和其他查询参数", () => {
  const next = publicLocaleUrl("https://example.test/meeting/roster?other=fixture&lang=zh", "en");
  expect(next.pathname).toBe("/meeting/roster");
  expect([...next.searchParams]).toEqual([["other", "fixture"], ["lang", "en"]]);
});
