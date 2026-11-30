import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("案件阶段进度按户展示已提交的债权申报", () => {
  const home = readFileSync(new URL("./HomeScreen.svelte", import.meta.url), "utf8");
  const card = readFileSync(new URL("../components/CreditorCaseProgressCard.svelte", import.meta.url), "utf8");
  expect(home).toContain("<dt>已提交申报</dt><dd>{caseOverview.externalSubmitted} 户</dd>");
  expect(card).toContain("<dt>外部已提交</dt><dd>{progress.externalSubmitted} 户</dd>");
});
