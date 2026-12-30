import { describe, expect, test } from "bun:test";
import { dateImportHasTime, dateImportPreviewValue, dateImportTimeHint } from "./date-import-preview";
import { parseImportedDate } from "./csv-import";
import { localInputDate, localMinute, localTimestamp } from "./local-time";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";

describe("导入预览不截断时刻", () => {
  test("纯日期与明确午夜区分；有时区偏移的时刻完整显示 UTC", () => {
    const day = "2026-12-25";
    const midnight = day + "T00:00:00";
    const offset = day + "T12:34:56+08:00";
    expect(dateImportHasTime([[day]])).toBe(false);
    expect(dateImportHasTime([[day], [midnight]])).toBe(true);
    expect(dateImportPreviewValue(day, parseImportedDate(day), "YYYY-MM-DD")).toBe(day);
    expect(dateImportPreviewValue(midnight, parseImportedDate(midnight), "YYYY-MM-DD HH:mm:ss"))
      .toBe(new Date(2026, 11, 25, 0, 0, 0).toISOString());
    expect(dateImportPreviewValue(offset, parseImportedDate(offset), "YYYY-MM-DD HH:mm:ss"))
      .toBe("2026-12-25T04:34:56.000Z");
    expect(dateImportPreviewValue(offset, parseImportedDate(offset), undefined)).toBe("2026-12-25T04:34:56.000Z");
    expect(dateImportTimeHint("zh")).toContain("浏览器当地时区");
    expect(dateImportTimeHint("en", false, "America/Denver")).toContain("browser’s local time zone (America/Denver)");
    expect(dateImportTimeHint("zh", true)).toContain("原有规则");
  });
});

test("本地输入、时间显示与文书原格式分离", () => {
  const date = new Date(2026, 11, 24, 16, 10);
  expect(localMinute(date)).toBe("2026-12-24T16:10");
  expect(localInputDate(localMinute(date))).toEqual(date);
  expect(localTimestamp(date.toISOString())).toMatch(/^2026-12-24 16:10:00 UTC[+-]\d{2}:\d{2}$/u);
  expect(localTimestamp(null)).toBe("—");
  expect(formatBeijingTime("2026-12-24T16:00:00Z")).toBe("2026-12-25 00:00:00");
});
