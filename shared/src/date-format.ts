import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import utc from "dayjs/plugin/utc";
import { DateTime } from "surrealdb";

dayjs.extend(customParseFormat);
dayjs.extend(utc);

// 缺少元数据的旧列仍使用原日期时间格式；新建日历日显式写入纯日期格式。
export const DEFAULT_DATE_FORMAT = "YYYY-MM-DD HH:mm:ss";
export const CALENDAR_DATE_FORMAT = "YYYY-MM-DD";

export type DateFormatPreset = {
  value: string;
  label: string;
  /** 该格式是否包含时分秒；用于决定单元格 editor / 表单 input 类型。 */
  hasTime: boolean;
};

export const DATE_FORMAT_PRESETS: DateFormatPreset[] = [
  { value: "YYYY-MM-DD HH:mm:ss", label: "2024-01-31 14:30:00", hasTime: true },
  { value: "YYYY-MM-DD HH:mm", label: "2024-01-31 14:30", hasTime: true },
  { value: "YYYY-MM-DD", label: "2024-01-31", hasTime: false },
  { value: "YYYY/MM/DD HH:mm", label: "2024/01/31 14:30", hasTime: true },
  { value: "YYYY/MM/DD", label: "2024/01/31", hasTime: false },
  { value: "MM/DD/YYYY", label: "01/31/2024", hasTime: false },
  { value: "DD/MM/YYYY", label: "31/01/2024", hasTime: false },
  { value: "YYYY年MM月DD日", label: "2024年01月31日", hasTime: false },
  { value: "YYYY年MM月DD日 HH:mm", label: "2024年01月31日 14:30", hasTime: true },
];

const TIME_TOKENS = /[HhmsSAakXxZz]/;
const beijingDateTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function formatBeijingTime(value: string | null | undefined): string {
  const timestamp = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) return "—";
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    beijingDateTime.formatToParts(timestamp).map(({ type, value }) => [type, value]),
  );
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
}

/** 判断格式串里是否含有时间部分。 */
export function dateFormatHasTime(format: string | undefined | null): boolean {
  if (!format?.trim()) return true; // 缺省旧列仍按时刻显示
  return TIME_TOKENS.test(format.replace(/\[[^\]]*\]/gu, ""));
}

export function isCalendarDateFormat(format: string | undefined | null): boolean {
  return !dateFormatHasTime(format);
}

export function resolveDateFormat(format: string | undefined | null): string {
  const trimmed = (format ?? "").trim();
  return trimmed || DEFAULT_DATE_FORMAT;
}

/** 把任意日期值转成 Date；解析失败返回 null。 */
export function toDate(value: unknown): Date | null {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  // SDK 2.x 将数据库 datetime 解码为 DateTime，而非 JS Date。
  if (value instanceof DateTime) {
    const d = value.toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "string") {
    const d = dayjs(value);
    if (d.isValid()) return d.toDate();
    return null;
  }
  return null;
}

/** 普通日历日的储存约定：现有 datetime 表示法中的 UTC 零点。严格校验闰日和月末。 */
export function parseCalendarDateInput(raw: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(y), Number(m) - 1, Number(d));
  if (date.getUTCFullYear() !== Number(y) || date.getUTCMonth() + 1 !== Number(m)
    || date.getUTCDate() !== Number(d)) return null;
  return date;
}

/** 与纯日期格式一律使用 UTC 日历日。对旧非零点值只取显示日，不改写原时刻。 */
export function calendarDateKey(value: unknown): string {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
    ? parseCalendarDateInput(value) : toDate(value);
  return date ? dayjs.utc(date).format(CALENDAR_DATE_FORMAT) : "";
}

/** 把日期值按格式渲染；空/无效返回 ""。 */
export function formatDateValue(value: unknown, format: string | undefined | null): string {
  const resolved = resolveDateFormat(format);
  if (isCalendarDateFormat(resolved)) {
    const key = calendarDateKey(value);
    const date = parseCalendarDateInput(key);
    return date ? dayjs.utc(date).format(resolved) : "";
  }
  const date = toDate(value);
  if (!date) return "";
  return dayjs(date).format(resolved);
}

/**
 * 将 `<input type="datetime-local">` / `<input type="date">` 的值
 * 转回 Date（日期时间使用本地时区，日历日使用 UTC 零点）。空字符串返回 null。
 */
export function parseDateInput(raw: string, hasTime: boolean): Date | null {
  if (!raw) return null;
  if (!hasTime) return parseCalendarDateInput(raw);
  // datetime-local: "2024-01-31T14:30" 或 "2024-01-31T14:30:00"
  // date:           "2024-01-31"
  const fmt = raw.length > 16 ? "YYYY-MM-DDTHH:mm:ss" : "YYYY-MM-DDTHH:mm";
  const d = dayjs(raw, fmt, true);
  if (!d.isValid()) return null;
  return d.toDate();
}

/**
 * 把日期值转成 `<input type="datetime-local">` 期待的字符串
 * （本地时区，"YYYY-MM-DDTHH:mm"）。空值返回 ""。
 */
export function toDateTimeLocalValue(value: unknown): string {
  const d = toDate(value);
  if (!d) return "";
  return dayjs(d).format("YYYY-MM-DDTHH:mm");
}

/** 把日历日转为 `<input type="date">` 的 YYYY-MM-DD，不发生时区偏移。 */
export function toDateInputValue(value: unknown): string {
  return calendarDateKey(value);
}

/**
 * 校验自定义格式串是否合法。dayjs 不会因为格式串错误抛错，
 * 只能通过 format 后再 parse 回来比对。
 */
export function isValidDateFormat(format: string): boolean {
  const sample = dayjs("2024-01-31T14:30:45.000Z");
  try {
    const text = sample.format(format);
    return text.length > 0 && text !== format;
  } catch {
    return false;
  }
}
