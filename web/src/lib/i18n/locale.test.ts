import { expect, test } from "bun:test";
import { writable } from "svelte/store";
import { localeCookie, localeFromCookie, messageScope, selectLocale, type Locale } from "./locale";

test("切换语言时同步根文档语言", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  const document = { cookie: "", location: { protocol: "https:" }, documentElement: { lang: "" } };
  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
  try {
    selectLocale("en");
    expect(document.documentElement.lang).toBe("en");
    selectLocale("zh");
    expect(document.documentElement.lang).toBe("zh-CN");
  } finally {
    selectLocale("zh");
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("mp_lang 缺失或无效时保留中文，偏好 Cookie 与营销站同名同期限", () => {
  expect(localeFromCookie("mp_region=us; other_lang=en")).toBe("zh");
  expect(localeFromCookie("mp_lang=fr")).toBe("zh");
  expect(localeFromCookie("mp_lang=en=invalid")).toBe("zh");
  expect(localeFromCookie("mp_lang=zh; mp_region=us")).toBe("zh");
  expect(localeFromCookie("mp_region=cn; mp_lang=en")).toBe("en");
  expect(localeCookie("en", true)).toBe("mp_lang=en; Path=/; Max-Age=31536000; SameSite=Lax; Secure");
  expect(localeCookie("zh", false)).toBe("mp_lang=zh; Path=/; Max-Age=31536000; SameSite=Lax");
});

test("英文目录按需加载，等待期间保留中文且切回中文后不被迟到结果覆盖", async () => {
  const preference = writable<Locale>("zh");
  let loads = 0;
  const pending = Promise.withResolvers<string>();
  const scope = messageScope("中文", () => { loads += 1; return pending.promise; }, preference);
  const observed: string[] = [];
  const unsubscribe = scope.subscribe(({ language, messages }) => observed.push(`${language}:${messages}`));

  expect(loads).toBe(0);
  preference.set("en");
  expect(loads).toBe(1);
  expect(observed.at(-1)).toBe("zh:中文");
  preference.set("zh");
  pending.resolve("English");
  await pending.promise;
  expect(observed.every(value => value === "zh:中文")).toBe(true);

  preference.set("en");
  expect(observed.at(-1)).toBe("en:English");
  expect(loads).toBe(1);
  unsubscribe();
});
