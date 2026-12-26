import { expect, test } from "bun:test";
import { formatBeijingMinute } from "./beijing-time-display";
import { formatAllowanceTime } from "./ai-allowance";
import { quotaMessages } from "./i18n/quota";
import { trialFormat } from "./i18n/workspace";

test.each([
  ["2026-12-30T17:26:16.286Z", "2026-12-31 01:26"],
  ["2026-12-31T16:00:00Z", "2027-01-01 00:00"],
  ["2026-03-08T09:59:59Z", "2026-03-08 17:59"],
  ["2026-11-01T08:00:00Z", "2026-11-01 16:00"],
])("customer-facing time %s is minute-precise Beijing time", (value, expected) => {
  for (const language of ["zh", "en"] as const) {
    const label = language === "zh" ? "（北京时间 UTC+8）" : " (Beijing time, UTC+8)";
    const display = expected + label;
    expect(formatBeijingMinute(value, language)).toBe(display);
    expect(formatAllowanceTime(value, language)).toBe(display);
    expect(trialFormat(language).datetime(value)).toBe(display);
    expect(quotaMessages[language].trialDeadline(display)).toContain(display);
    expect(quotaMessages[language].trialTime(display, "1", "2")).toContain(display);
  }
});
test("empty or invalid time is never represented as a real date", () => {
  expect(formatBeijingMinute(null, "zh")).toBe("—");
  expect(formatBeijingMinute("invalid", "en")).toBe("—");
});
