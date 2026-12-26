import { currentLocale, type Locale } from "./i18n/locale";

/** UI labels only. Do not change the shared formatter used by saved exports or evidence. */
export function withBeijingZone(text: string, language: Locale = currentLocale.current): string {
  if (!text || text === "—") return text;
  return language === "zh" ? `${text}（北京时间 UTC+8）` : `${text} (Beijing time, UTC+8)`;
}
