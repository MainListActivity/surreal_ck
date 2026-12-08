import { DateTime } from "surrealdb";
import { expect, test } from "bun:test";
import type { CreditorCaseProgress } from "@surreal-ck/shared/creditor-announcements";
import { caseActionTarget, casePagePath, caseWorkflowSteps, parseCaseStep, resolveCaseStep, type CaseWorkflowDetails } from "./case-workflow";
import { caseWorkflowEn } from "./i18n/case-workflow.en";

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

test("英文首页案件步骤翻译标题、计数、操作和提示，不改变步骤状态", () => {
  const progress = { ...empty, rosterSize: 1, externalSubmitted: 2, needsInfo: 1 };
  const steps = caseWorkflowSteps(progress, undefined, caseWorkflowEn);
  expect(steps.map(({ key, state }) => [key, state])).toEqual(
    caseWorkflowSteps(progress).map(({ key, state }) => [key, state]),
  );
  expect(steps[0]).toMatchObject({ title: "Import creditor roster", metric: "1 creditor", primary: { label: "Import more" } });
  expect(steps[1]?.hint).toContain("Publish the case and filing notice");
  expect(steps[2]?.metric).toBe("2 submitted · 1 need more information");
  expect(steps[3]?.secondary?.label).toBe("Recalculate interest");
});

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


test("重整、预重整与和解保留共同进度，批准重整后开放监督步骤，清算可进入归档", () => {
  const progress = { ...empty, rosterSize: 3, publishedAnnouncements: 2, externalSubmitted: 2, publishedDecisions: 2 };
  const details: CaseWorkflowDetails = {
    caseRecord: {
      case_name: "测试案件", case_number: "测试案号", acceptance_date: "2026-01-01",
      reorg_plan_deadline: "2026-07-01", procedure_type: "reorganization",
      updated_at: new DateTime("2026-01-01T00:00:00Z"),
    },
    employees: 2, publicized: 2, assets: 2, resolvedAssets: 1,
    openObjections: 1, batchItems: 0, pendingPayouts: 0, rulings: [],
  };
  const initial = caseWorkflowSteps(progress, details);
  expect(initial.map(({ key }) => key)).toEqual(["case", "roster", "announce", "review", "claim-table", "assets", "meeting", "outcome"]);
  expect(initial[6]?.title).toContain("第82/84条");
  expect(initial[4]).toMatchObject({ state: "current", metric: "1 笔异议或诉讼未决" });
  const english = caseWorkflowSteps(progress, details, caseWorkflowEn);
  expect(english.map(({ key, state }) => [key, state])).toEqual(initial.map(({ key, state }) => [key, state]));
  expect(english[0]?.title).toBe("Case record and reorganization deadlines");
  expect(english[6]?.title).toContain("Articles 82 and 84");
  expect(JSON.stringify(english)).not.toMatch(/\p{Script=Han}/u);
  const preReorg = caseWorkflowSteps(progress, { ...details, caseRecord: { ...details.caseRecord!, procedure_type: "pre_reorganization" } });
  expect(preReorg).toEqual(initial);
  const approved = caseWorkflowSteps(progress, { ...details, rulings: ["reorg_cramdown"] });
  expect(approved.slice(-2).map(({ key }) => key)).toEqual(["distribution", "payout"]);
  const conciliation = caseWorkflowSteps(progress, { ...details, caseRecord: { ...details.caseRecord!, procedure_type: "conciliation" } });
  expect(conciliation).toHaveLength(8);
  expect(conciliation[6]?.title).toContain("第97条");
  expect(conciliation.at(-1)?.title).toContain("转清算");
  const liquidation = caseWorkflowSteps(progress, {
    ...details,
    caseRecord: { ...details.caseRecord!, procedure_type: "liquidation" },
    rulings: ["reorg_to_liquidation"],
  });
  expect(liquidation.map(({ key }) => key)).toEqual(["roster", "announce", "review", "claim-table", "meeting", "assets", "distribution", "payout", "outcome"]);
  expect(liquidation[0]?.metric).toBe(initial[1]?.metric);
  expect(liquidation[3]?.metric).toBe(initial[4]?.metric);
  expect(resolveCaseStep(liquidation, "outcome")).toBe("outcome");
  expect(resolveCaseStep(initial, "collect")).toBe("announce");
  expect(resolveCaseStep(initial, null)).toBe("case");
});
