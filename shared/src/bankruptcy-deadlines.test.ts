import { expect, test } from "bun:test";
import { bankruptcyCalendarDate, evaluateBankruptcyDeadlines } from "./bankruptcy-deadlines";

test("七项日期按日历推算，月底与闰日向目标月末收敛", () => {
  const entries = evaluateBankruptcyDeadlines({
    procedureType: "reorganization",
    acceptanceDate: "2024-01-31",
    filingDeadline: "2024-03-15",
    firstMeetingDate: "2024-03-01",
    latestClaimsTablePublishedAt: "2024-02-08T17:30:00Z",
    reorgOrderDate: "2024-08-31",
    lastDistributionNoticeDate: "2024-12-31",
    closureDate: "2024-02-29",
    hasOpenLitigationEscrow: true,
    referenceDate: "2024-02-23T16:30:00Z",
  });
  expect(entries.map(({ article, dueDate, daysRemaining, status }) => [article, dueDate, daysRemaining, status]).slice(0, 4)).toEqual([
    ["第14条", "2024-02-25", 1, "urgent"],
    ["第45条", "2024-03-15", 20, "ok"],
    ["第63条", "2024-02-15", -9, "overdue"],
    ["第58条", "2024-02-24", 0, "urgent"],
  ]);
  expect(entries.slice(4).map(({ dueDate }) => dueDate)).toEqual(["2025-02-28", "2025-02-28", "2026-02-28"]);
  expect(entries[3]?.basis).toContain("会议核查结束起算");
});

test("适用程序、法院登记期限、已批准重整计划与提存状态决定计算项目", () => {
  const data = { acceptanceDate: "2026-01-31", closureDate: "2026-09-01", referenceDate: "2026-07-25" } as const;
  expect(evaluateBankruptcyDeadlines({ ...data, procedureType: "reorganization" })).toContainEqual(
    expect.objectContaining({ key: "reorg-plan-draft", dueDate: "2026-07-31", status: "upcoming" }));
  expect(evaluateBankruptcyDeadlines({
    ...data, procedureType: "pre_reorganization", reorgPlanDeadline: "2026-08-05",
  })).toContainEqual(expect.objectContaining({ key: "reorg-plan-draft", dueDate: "2026-08-05", status: "upcoming" }));
  for (const input of [
    { ...data, procedureType: "reorganization", reorgPlanApproved: true },
    { ...data, procedureType: "pre_reorganization" },
    { ...data, procedureType: "liquidation", reorgPlanDeadline: "2026-08-05" },
  ] as const) {
    expect(evaluateBankruptcyDeadlines(input).map((entry) => entry.key)).toEqual(["known-creditors-notice"]);
  }
});

test("无效日历字段不生成期限，无效检查日期显式报错", () => {
  expect(evaluateBankruptcyDeadlines({
    procedureType: "liquidation", acceptanceDate: "2026-02-30", firstMeetingDate: "2026-03-32", referenceDate: "2026-02-03",
  })).toEqual([]);
  expect(() => evaluateBankruptcyDeadlines({ procedureType: "liquidation", referenceDate: "2026-02-29" })).toThrow("检查日期");
});

test("案件日期按案件时区归日，已登记的日历日不随时区移动", () => {
  const instant = "2026-12-02T02:00:00Z";
  const facts = { procedureType: "liquidation", referenceDate: instant, filingDeadline: "2026-12-01" } as const;
  for (const [timeZone, days] of [["America/Phoenix", 0], ["Asia/Shanghai", -1]] as const) {
    expect(evaluateBankruptcyDeadlines({ ...facts, timeZone }).find(item => item.key === "claims-filing"))
      .toMatchObject({ dueDate: "2026-12-01", daysRemaining: days });
  }
  expect(bankruptcyCalendarDate(instant, "America/Phoenix")).toBe("2026-12-01");
  expect(bankruptcyCalendarDate(instant, "Asia/Shanghai")).toBe("2026-12-02");
  expect(bankruptcyCalendarDate("2026-12-02", "America/Phoenix")).toBe("2026-12-02");
});
