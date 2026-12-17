import { derived, fromStore, writable, type Readable } from "svelte/store";

export type Locale = "zh" | "en";

export function preferredLocaleFromCookie(cookie: string): Locale | undefined {
  for (const entry of cookie.split(";")) {
    const separator = entry.indexOf("=");
    if (separator >= 0 && entry.slice(0, separator).trim() === "mp_lang") {
      const selected = entry.slice(separator + 1).trim();
      return selected === "en" || selected === "zh" ? selected : undefined;
    }
  }
}

export function localeFromCookie(cookie: string): Locale {
  return preferredLocaleFromCookie(cookie) ?? "zh";
}

export function localeCookie(language: Locale, secure: boolean): string {
  return `mp_lang=${language}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function localeTag(language: Locale): string {
  return language === "zh" ? "zh-CN" : "en-US";
}

/** 仅使用数据维护者提供的译名。空译名或旧记录沿用原值。 */
export function displayNameFor(language: Locale, original: string | undefined | null, english?: string | null) {
  return (language === "en" && english?.trim()) || original;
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

export function setPageLocale(language: Locale): void {
  preference.set(language);
}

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
  setPageLocale(language);
}

// Both catalogs belong to the feature's module graph. A lazy screen can
// render only after its translations arrive, including on a cold connection.
export function messageScope<Messages>(
  chinese: Messages,
  english: NoInfer<Messages>,
  preference: Readable<Locale> = locale,
): Readable<{ language: Locale; messages: Messages }> {
  return derived(preference, language => ({
    language,
    messages: language === "en" ? english : chinese,
  }));
}
