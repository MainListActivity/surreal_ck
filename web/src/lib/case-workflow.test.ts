import { expect, test } from "bun:test";
import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
import { caseActionTarget, casePagePath, caseWorkflowSteps, parseCaseStep } from "./case-workflow";

const empty: CreditorCaseProgress = {
  publishedAnnouncements: 0,
  latestFilingDeadline: null,
  rosterSize: 0,
  externalSubmitted: 0,
  needsInfo: 0,
  pendingDecision: 0,
  publishedDecisions: 0,
  rosterMeetingCount: 0,
  openRosterMeetingCount: 0,
  latestOpenMeeting: null,
};

test("空案件只把第一步标为当前，其余待办", () => {
  const steps = caseWorkflowSteps(empty);
  expect(steps.map(({ key }) => key)).toEqual(["roster", "announce", "collect", "review", "meeting"]);
  expect(steps.map(({ state }) => state)).toEqual(["current", "todo", "todo", "todo", "todo"]);
  expect(steps[0]?.primary).toEqual({ action: "import", label: "导入名册" });
});

test("已完成的步骤之后的第一个未完成步骤成为当前步骤", () => {
  const steps = caseWorkflowSteps({
    ...empty,
    rosterSize: 6,
    publishedAnnouncements: 1,
    latestFilingDeadline: "2027-02-20",
    externalSubmitted: 3,
    needsInfo: 1,
  });
  expect(steps.map(({ state }) => state)).toEqual(["done", "done", "current", "todo", "todo"]);
  expect(steps[0]?.metric).toBe("6 位债权人");
  expect(steps[1]?.metric).toBe("1 份 · 截止 2027-02-20");
  expect(steps[2]?.metric).toBe("已提交 3 户 · 待补正 1 笔");
  expect(steps[3]?.secondary?.action).toBe("interest");
});

test("会议开放中不算完成，结束后整条流程完成", () => {
  const base = { ...empty, rosterSize: 1, publishedAnnouncements: 1, externalSubmitted: 1, publishedDecisions: 1 };
  expect(caseWorkflowSteps({ ...base, rosterMeetingCount: 1, openRosterMeetingCount: 1 }).at(-1)?.state).toBe("current");
  const finished = caseWorkflowSteps({ ...base, rosterMeetingCount: 1 });
  expect(finished.every(({ state }) => state === "done")).toBe(true);
  expect(finished.at(-1)?.metric).toBe("已开 1 场");
});

test("工作台步骤参数与首页跳转目标", () => {
  expect(parseCaseStep("review")).toBe("review");
  expect(parseCaseStep("bogus")).toBe("roster");
  expect(parseCaseStep(null)).toBe("roster");
  expect(caseActionTarget("interest")).toEqual({ step: "review", view: "interest" });
  expect(caseActionTarget("tokens")).toEqual({ step: "collect" });
  expect(casePagePath("/w/a/case", { step: "review", view: "interest" })).toBe("/w/a/case?step=review&view=interest");
});
