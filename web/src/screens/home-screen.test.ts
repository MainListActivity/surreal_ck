import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("案件办理按户展示已提交的债权申报，并按办案顺序渲染步骤", () => {
  const home = readFileSync(new URL("./HomeScreen.svelte", import.meta.url), "utf8");
  const card = readFileSync(new URL("../components/CreditorCaseProgressCard.svelte", import.meta.url), "utf8");
  expect(home).toContain("已提交申报 {caseOverview.externalSubmitted} 户");
  expect(home).toContain("caseWorkflowSteps(caseOverview)");
  const steps = readFileSync(new URL("../features/case/CaseWorkflowSteps.svelte", import.meta.url), "utf8");
  expect(steps).toContain('aria-current={variant === "summary" && step.state === "current" ? "step" : undefined}');
  expect(card).toContain("<dt>外部已提交</dt><dd>{progress.externalSubmitted} 户</dd>");
});
