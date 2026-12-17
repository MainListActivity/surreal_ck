import { expect, test } from "bun:test";
import { get, writable } from "svelte/store";
import { locale, setPageLocale, localeCookie, localeFromCookie, messageScope, selectLocale, type Locale } from "./locale";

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

test("英文首次订阅和语言切换都同步提供对应词典", () => {
  const preference = writable<Locale>("en");
  const scope = messageScope("中文", "English", preference);
  const observed: string[] = [];
  const unsubscribe = scope.subscribe(({ language, messages }) => observed.push(`${language}:${messages}`));
  preference.set("zh");
  preference.set("en");
  unsubscribe();
  expect(observed).toEqual(["en:English", "zh:中文", "en:English"]);
});

test("延迟功能模块及其词典到达时，五处首帧和后续通知均无中文回退", async () => {
  const original = get(locale);
  const pending = Promise.withResolvers<void>();
  const frames: string[] = [];
  const subscriptions: (() => void)[] = [];
  try {
    setPageLocale("en");
    // The async boundary is the feature import. Capture every store emission,
    // including the initial synchronous value that Svelte renders on mount.
    const mount = pending.promise.then(async () => {
      const [rules, roster, meeting, links, interest] = await Promise.all([
        import("./template-check-rules"), import("./claims-import"), import("./meeting"),
        import("./claims-tokens"), import("./claims-interest"),
      ]);
      subscriptions.push(
        rules.templateCheckRulesCatalog.subscribe(s => frames.push(s.messages.save)),
        roster.claimsImportCatalog.subscribe(s => frames.push(s.messages.title)),
        meeting.meetingCatalog.subscribe(s => frames.push(s.messages.announcements.heading)),
        links.claimsTokensCatalog.subscribe(s => frames.push(s.messages.title)),
        interest.claimsInterestCatalog.subscribe(s => frames.push(s.messages.title)),
      );
    });
    await Promise.resolve();
    expect(frames).toHaveLength(0);
    pending.resolve();
    await mount;
    expect(frames.join(" ")).not.toMatch(/\p{Script=Han}/u);
    expect(frames).toEqual(["Save rules", "Roster and ledger import", "Creditor announcements",
      "Creditor filing links", "Claims reconciliation · Interest recalculation"]);
  } finally {
    subscriptions.forEach(stop => stop());
    setPageLocale(original);
  }
});
