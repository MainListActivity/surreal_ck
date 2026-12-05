import { derived, fromStore, writable, type Readable } from "svelte/store";

export type Locale = "zh" | "en";

export function localeFromCookie(cookie: string): Locale {
  for (const entry of cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator >= 0 && entry.slice(0, separator).trim() === "mp_lang") {
      return entry.slice(separator + 1).trim() === "en" ? "en" : "zh";
    }
  }
  return "zh";
}

export function localeCookie(language: Locale, secure: boolean): string {
  return `mp_lang=${language}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function localeTag(language: Locale): string {
  return language === "zh" ? "zh-CN" : "en-US";
}

function initialLocale(): Locale {
  try {
    return typeof document === "undefined" ? "zh" : localeFromCookie(document.cookie);
  } catch {
    return "zh";
  }
}

const preference = writable<Locale>(initialLocale());
export const locale: Readable<Locale> = { subscribe: preference.subscribe };
export const currentLocale = fromStore(locale);

locale.subscribe((language) => {
  if (typeof document !== "undefined") {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  }
});

export function selectLocale(language: Locale): void {
  try {
    document.cookie = localeCookie(language, document.location.protocol === "https:");
  } catch {
    // 浏览器不允许写 Cookie 时，当前页仍可切换。
  }
  preference.set(language);
}

export function messageScope<Messages>(
  chinese: Messages,
  loadEnglish: () => Promise<Messages>,
  preference: Readable<Locale> = locale,
): Readable<{ language: Locale; messages: Messages }> {
  const fallback: { language: Locale; messages: Messages } = { language: "zh", messages: chinese };
  let english: Messages | undefined;
  return derived(preference, (language, set) => {
    if (language === "zh") {
      set(fallback);
      return;
    }
    if (english !== undefined) {
      set({ language, messages: english });
      return;
    }

    let active = true;
    set(fallback);
    void loadEnglish().then((messages) => {
      english = messages;
      if (active) set({ language, messages });
    }, () => {
      if (active) set(fallback);
    });
    return () => { active = false; };
  }, fallback);
}
