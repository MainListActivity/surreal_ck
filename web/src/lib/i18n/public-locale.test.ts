import { expect, test } from "bun:test";
import { publicLocaleUrl, rememberLoginLocale, resolvePublicLocale } from "./public-locale";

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

test("登录显式选择中文写入持久偏好，英文浏览器回调仍解析为中文", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  const document = { cookie: "mp_lang=en", location: { protocol: "https:" }, documentElement: { lang: "" } };
  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
  try {
    rememberLoginLocale("?lang=en", ["en-US"], document.cookie);
    rememberLoginLocale("?lang=zh", ["en-US"], document.cookie);
    expect(document.cookie).toBe("mp_lang=zh; Path=/; Max-Age=31536000; SameSite=Lax; Secure");
    expect(resolvePublicLocale("", ["en-US"], document.cookie)).toBe("zh");
    expect(document.documentElement.lang).toBe("zh-CN");
    rememberLoginLocale("?lang=en", ["zh-CN"], document.cookie);
    expect(resolvePublicLocale("", ["zh-CN"], document.cookie)).toBe("en");
  } finally {
    rememberLoginLocale("?lang=zh", ["zh-CN"], document.cookie);
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
