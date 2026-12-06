import { writable } from "svelte/store";
import { preferredLocaleFromCookie, type Locale } from "./locale";

function supportedLanguage(value: string): Locale | undefined {
  const language = value.toLowerCase().split("-")[0];
  return language === "en" || language === "zh" ? language : undefined;
}

export function resolveClaimsPortalLocale(search: string, browserLanguages: readonly string[], cookie = ""): Locale {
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

export const claimsPortalLocale = writable<Locale>("zh");
