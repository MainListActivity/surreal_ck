import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { meetingZh } from "../lib/i18n/meeting.zh";
import { homeZh } from "../lib/i18n/home.zh";

test("案件办理按户展示已提交的债权申报，并按办案顺序渲染步骤", () => {
  const home = readFileSync(new URL("./HomeScreen.svelte", import.meta.url), "utf8");
  const card = readFileSync(new URL("../components/CreditorCaseProgressCard.svelte", import.meta.url), "utf8");
  expect(home).toContain("copy.caseSummary(caseOverview.externalSubmitted, caseOverview.openRosterMeetingCount)");
  expect(homeZh.caseSummary(3, 1)).toBe("已提交申报 3 户 · 开放中正式会议 1 场");
  expect(home).toContain('import("../features/case/HomeCaseSteps.svelte")');
  const homeSteps = readFileSync(new URL("../features/case/HomeCaseSteps.svelte", import.meta.url), "utf8");
  expect(homeSteps).toContain("caseWorkflowSteps(caseOverview, undefined, $caseWorkflowCatalog.messages)");
  const steps = readFileSync(new URL("../features/case/CaseWorkflowSteps.svelte", import.meta.url), "utf8");
  expect(steps).toContain('aria-current={variant === "summary" && step.state === "current" ? "step" : undefined}');
  expect(card).toContain('<dt>{copy.external}</dt><dd>{copy.count(progress.externalSubmitted, "filings")}</dd>');
  expect(meetingZh.creditorProgress.count(3, "filings")).toBe("3 户");
});
