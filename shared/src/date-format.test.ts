import { describe, expect, test } from "bun:test";
import { DateTime } from "surrealdb";
import {
  CALENDAR_DATE_FORMAT,
  displayTimeZone, documentTime,
  CALENDAR_DATE_REVIEW, CALENDAR_DATE_EMPTY, calendarDateGroupKey, calendarDateReviewValue,
  DEFAULT_DATE_FORMAT,
  isCalendarDateFormat,
  parseCalendarDateInput,
  parseDateInput,
  formatDateValue,
  toDate,
  toDateInputValue,
  toDateTimeLocalValue,
} from "./date-format";

describe("日期值转换（D9 SDK DateTime 回归）", () => {
  const iso = "2026-06-02T12:30:45.123Z";

  test("SDK DateTime 转为有效 JS Date，保留毫秒", () => {
    const value = new DateTime(iso);
    expect(value instanceof Date).toBe(false);
    expect(toDate(value)?.toISOString()).toBe(iso);
  });

  test("网格与日期输入对 SDK、ISO 字符串及 JSON 传输结果显示一致", () => {
    for (const day of ["2026-06-02", "2026-06-15"]) {
      // 用本地中午避免测试进程时区影响预期日期。
      const date = new Date(`${day}T12:30:45`);
      const value = new DateTime(date);
      const serialized: unknown = JSON.parse(JSON.stringify(value));
      expect(typeof serialized).toBe("string");
      for (const input of [value, date.toISOString(), serialized]) {
        expect(formatDateValue(input, "YYYY-MM-DD", "待核对")).toBe("[待核对] " + date.toISOString());
        expect(formatDateValue(input, "YYYY/MM/DD HH:mm")).toBe(`${day.replaceAll("-", "/")} 12:30`);
        expect(formatDateValue(input, null)).toBe(`${day} 12:30:45`);
        expect(toDateInputValue(input)).toBe("");
        expect(toDateTimeLocalValue(input)).toBe(`${day}T12:30`);
      }
    }
  });

  test("原有 Date、ISO 字符串、毫秒数及零时间戳语义保留", () => {
    const date = new Date(iso);
    expect(toDate(date)).toBe(date);
    expect(toDate(iso)?.toISOString()).toBe(iso);
    expect(toDate(date.getTime())?.toISOString()).toBe(iso);
    expect(toDate(0)?.getTime()).toBe(0);
  });

  test("空值、无效值及超过 JS Date 范围的 SDK DateTime 返回 null / 空串", () => {
    for (const input of [
      undefined, null, "", "not-a-date", new Date(NaN), NaN, Infinity,
      new DateTime(8_640_000_000_001n), false, {}, [], { toDate: "invalid" },
    ]) {
      expect(toDate(input)).toBeNull();
      expect(formatDateValue(input, "YYYY-MM-DD")).toBe("");
      expect(toDateInputValue(input)).toBe("");
      expect(toDateTimeLocalValue(input)).toBe("");
    }
  });
});

describe("日历日与真实日期时间契约", () => {
  test("真实模块在 UTC/山区时间/北京时间隔离进程中同日显示，UTC时刻维持本地时间", () => {
    const days = ["2024-02-29", "2026-03-08", "2026-03-31", "2026-11-01", "2026-12-25", "2026-12-31", "2027-01-01"];
    for (const [zone, expected] of [
      ["UTC", "2026-12-25 00:00:00"], ["America/Denver", "2026-12-24 17:00:00"],
      ["Asia/Shanghai", "2026-12-25 08:00:00"],
    ]) {
      const source = `
        import { DateTime } from "surrealdb";
        import { formatDateValue, parseDateInput, toDateInputValue } from ${JSON.stringify(new URL("./date-format.ts", import.meta.url).pathname)};
        const days = ${JSON.stringify(days)};
        const samples = days.map(day => {
          const iso = day + "T00:00:00.000Z";
          return {
            stored: parseDateInput(day, false)?.toISOString(),
            read: [new DateTime(iso), iso, day, new Date(iso)].map(input => [
              formatDateValue(input, "YYYY-MM-DD"), formatDateValue(input, "YYYY年MM月DD日"), toDateInputValue(input),
            ]),
          };
        });
        const original = new DateTime("2026-12-25T00:00:00Z");
        console.log(JSON.stringify({ samples, time: formatDateValue(original, "YYYY-MM-DD HH:mm:ss"),
          legacy: formatDateValue(original, undefined), stored: original.toDate().toISOString() }));
      `;
      const result = Bun.spawnSync([process.execPath, "-e", source], {
        env: { ...process.env, TZ: zone }, cwd: new URL("..", import.meta.url).pathname,
      });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.toString());
      expect(output.time).toBe(expected);
      expect(output.legacy).toBe(expected);
      expect(output.stored).toBe("2026-12-25T00:00:00.000Z");
      for (const [index, day] of days.entries()) {
        const parts = day.split("-");
        const label = `${parts[0]}年${parts[1]}月${parts[2]}日`;
        expect(output.samples[index]).toEqual({
          stored: `${day}T00:00:00.000Z`,
          read: Array.from({ length: 4 }, () => [day, label, day]),
        });
      }
    }
  });

  test("仅显式不含时间格式进入日历日语义，严格拒绝无效日期", () => {
    expect(isCalendarDateFormat(undefined)).toBe(false);
    expect(isCalendarDateFormat(DEFAULT_DATE_FORMAT)).toBe(false);
    expect(isCalendarDateFormat("YYYY-MM-DD [date]")).toBe(true);
    expect(isCalendarDateFormat("YYYY-MM-DD HH:mm")).toBe(false);
    expect(parseCalendarDateInput("2026-02-29")).toBeNull();
    expect(parseCalendarDateInput("2026-04-31")).toBeNull();
    expect(formatDateValue("2026-04-31", CALENDAR_DATE_FORMAT)).toBe("");
    expect(parseDateInput("2026-12-25", false)?.toISOString()).toBe("2026-12-25T00:00:00.000Z");
  });
});

describe("纯日期历史非零点不归日", () => {
  test("精确纳秒、日期时间及空值分离，旧时刻在UTC或当地时区均不丢", () => {
    const midnight = new DateTime("2026-12-25T00:00:00Z");
    const old = new DateTime("2026-12-24T16:00:00Z");
    const nanos = new DateTime("2026-12-25T00:00:00.000000001Z");
    expect(calendarDateGroupKey(midnight)).toBe("2026-12-25");
    expect(calendarDateGroupKey(undefined)).toBe(CALENDAR_DATE_EMPTY);
    for (const value of [old, nanos]) {
      expect(calendarDateReviewValue(value)).toBe(value.toISOString());
      expect(calendarDateGroupKey(value)).toBe(CALENDAR_DATE_REVIEW);
      expect(calendarDateGroupKey(value.toISOString())).toBe(CALENDAR_DATE_REVIEW);
      expect(formatDateValue(value, CALENDAR_DATE_FORMAT, "待核对")).toBe("[待核对] " + value.toISOString());
      expect(toDateInputValue(value)).toBe("");
    }
  });
});

test("新文书按请求时区跨日、夏令时并标明偏移", () => {
  expect(displayTimeZone("invalid/zone")).toBeUndefined();
  expect(displayTimeZone("America/Phoenix")).toBe("America/Phoenix");
  const show = documentTime("America/Los_Angeles");
  expect(show("2026-12-30T02:00:00Z")).toBe("2026-12-29 18:00:00 (GMT-08:00)");
  expect(show("2026-07-30T02:00:00Z")).toBe("2026-07-29 19:00:00 (GMT-07:00)");
  expect(show(null)).toBe("—");
});
