import { currentLocale, type Locale } from "./i18n/locale";

/** UI labels only. Do not change the shared formatter used by saved exports or evidence. */
export function withBeijingZone(text: string, language: Locale = currentLocale.current): string {
  if (!text || text === "—") return text;
  return language === "zh" ? `${text}（北京时间 UTC+8）` : `${text} (Beijing time, UTC+8)`;
}

/** Display-only timestamps for customer plans and billing, minute precision. */
export function formatBeijingMinute(value: string | null | undefined, language: Locale = currentLocale.current): string {
  const timestamp = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return "—";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(timestamp);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return withBeijingZone(`${year}-${month}-${day} ${hour}:${minute}`, language);
}
