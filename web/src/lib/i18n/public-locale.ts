import { preferredLocaleFromCookie, selectLocale, setPageLocale, type Locale } from "./locale";

function supportedLanguage(value: string): Locale | undefined {
  const language = value.toLowerCase().split("-")[0];
  return language === "en" || language === "zh" ? language : undefined;
}

export function resolvePublicLocale(search: string, browserLanguages: readonly string[], cookie = ""): Locale {
  const requested = new URLSearchParams(search).get("lang");
  const explicit = requested ? supportedLanguage(requested) : undefined;
  if (explicit) return explicit;
  const saved = preferredLocaleFromCookie(cookie);
  if (saved) return saved;
  for (const candidate of browserLanguages) {
    const language = supportedLanguage(candidate);
    if (language) return language;
  }
  return "zh";
}

export function rememberLoginLocale(search: string, browserLanguages: readonly string[], cookie: string): void {
  selectLocale(resolvePublicLocale(search, browserLanguages, cookie));
}

export function publicLocaleUrl(href: string, language: Locale): URL {
  const url = new URL(href);
  url.searchParams.set("lang", language);
  return url;
}

export function selectPublicLocale(language: Locale): void {
  history.replaceState(history.state, "", publicLocaleUrl(location.href, language));
  setPageLocale(language);
}
