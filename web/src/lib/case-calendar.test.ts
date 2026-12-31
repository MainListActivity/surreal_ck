import { expect, test } from "bun:test";
import { calendarConfirmation, caseZone, filingCutoff } from "./case-calendar";

test("同一公告在两地午夜相差十五小时，旧案沿用上海，夏令时按截止当日换算", () => {
  const day = "2026-12-30";
  const notice = [{ notice: "creditor_announcement:first", deadline: day }];
  expect(calendarConfirmation(undefined, "Asia/Shanghai", notice)).toBeUndefined();
  expect(calendarConfirmation(undefined, "America/Phoenix", notice)?.previous).toBe("Asia/Shanghai");
  expect(filingCutoff(day, "America/Phoenix") - filingCutoff(day, "Asia/Shanghai")).toBe(15 * 3600000);
  expect(new Date(filingCutoff("2026-03-08", "America/New_York")).toISOString()).toBe("2026-03-09T04:00:00.000Z");
  expect(() => caseZone("Invalid/Zone")).toThrow();
});
