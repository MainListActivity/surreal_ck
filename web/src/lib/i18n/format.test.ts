import { expect, test } from "bun:test";
import { formatFor } from "./format";

test("日期和时间默认按本地时区，也可按指定时区跨日展示同一时间点", () => {
  const en = formatFor("en");
  const utc = "2026-12-04T00:15:00Z";
  expect(en.datetime(utc)).toBe(en.datetime(utc, Intl.DateTimeFormat().resolvedOptions().timeZone));
  expect(en.datetime(utc, "UTC")).toMatch(/^Dec 4, 2026(?:,| at) 12:15 AM UTC$/u);
  expect(en.datetime(new Date(utc), "America/Los_Angeles")).toMatch(/^Dec 3, 2026(?:,| at) 4:15 PM PST$/u);
  expect(en.date(Date.parse(utc), "America/Los_Angeles")).toMatch(/^Dec 3, 2026(?:,| at) PST$/u);
  expect(en.date("2026-12-04")).toMatch(/^Dec 4, 2026(?:,| at) UTC$/u);
  expect(formatFor("zh").datetime("2026-12-04T08:15:00+08:00", "Asia/Shanghai")).toBe("2026年12月4日 GMT+8 08:15");
});

test("币种由业务传入，不随语言改变，也不换汇", () => {
  const en = formatFor("en");
  const zh = formatFor("zh");
  expect(en.currency(1234.5, "CNY")).toBe("CNY\u00a01,234.50");
  expect(zh.currency(1234.5, "USD")).toBe("USD\u00a01,234.50");
  expect(en.currency(1234, "JPY")).toBe("JPY\u00a01,234");
  expect(en.currency(0, "USD")).toBe("USD\u00a00.00");
});

test("数字和列表按语言展示，空列表仍为空", () => {
  const en = formatFor("en");
  const zh = formatFor("zh");
  expect(en.number(1234.5)).toBe("1,234.5");
  expect(zh.number(1234.5)).toBe("1,234.5");
  expect(en.list(["A", "B", "C"])).toBe("A, B, and C");
  expect(zh.list(["A", "B", "C"])).toBe("A、B和C");
  expect(zh.list([])).toBe("");
});

test("拒绝无时区时间戳、无效日期、时区和币种", () => {
  const en = formatFor("en");
  expect(() => en.datetime("2026-12-04T00:15:00")).toThrow(RangeError);
  expect(() => en.date("")).toThrow(RangeError);
  expect(() => en.date("2026-12-04", "Invalid/Zone")).toThrow(RangeError);
  expect(() => en.currency(1, "")).toThrow(RangeError);
});
