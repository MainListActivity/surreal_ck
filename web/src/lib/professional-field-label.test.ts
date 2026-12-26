import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { professionalOptionLabel, professionalEntryOptions, professionalEntryValue, parseCreditorSubjectType, professionalFilterOptionLabel } from "./professional-field-label";
import { settingsZh } from "./i18n/settings.zh";
import { settingsEn } from "./i18n/settings.en";
import { homeZh } from "./i18n/home.zh";
import { homeEn } from "./i18n/home.en";
import { workbookCardPresentation } from "./workbook-home";
import { compileDashboardWidgetQuery } from "./dashboard-query";

test("名册的三个既有主体编码统一为两个显示名，普通表和用户文本不变", () => {
  const values = ["enterprise", "person", "individual"];
  expect(values.map(value => professionalOptionLabel("creditor_roster", "subject_type", value, "zh"))).toEqual(["企业", "个人", "个人"]);
  expect(values.map(value => professionalOptionLabel("creditor_roster", "subject_type", value, "en"))).toEqual(["Organization", "Person", "Person"]);
  for (const value of values) {
    expect(professionalOptionLabel("ent_custom", "subject_type", value, "zh")).toBe(value);
    expect(professionalOptionLabel("creditor_roster", "name", value, "zh")).toBe(value);
  }
  expect(professionalOptionLabel("creditor_roster", "subject_type", "unknown", "zh")).toBe("unknown");
});

test("本金汇总使用列名并维持同一个只读聚合表达式", () => {
  const spec = { sourceTables: ["enterprise_ledger"], baseTable: "enterprise_ledger", metric: { op: "sum" as const, field: "principal" } };
  const columns = [{ key: "principal", label: "本金", fieldType: "decimal" }];
  const before = compileDashboardWidgetQuery(spec);
  const after = compileDashboardWidgetQuery(spec, columns);
  expect(after.sql).toBe(before.sql);
  expect(after.bindings).toEqual(before.bindings);
  expect(after.displaySpec.metricLabel).toBe("本金 总和");
});

test("中文工作区标识与无模板工作簿标签不再泄漏内部代号或暗示没有数据", () => {
  expect(settingsZh.workspace.workspaceIdentifier).toBe("工作区标识");
  expect(settingsEn.workspace.workspaceIdentifier).toBe("Workspace identifier");
  expect(workbookCardPresentation(undefined, homeZh).templateLabel).toBe("自建工作簿");
  expect(workbookCardPresentation(undefined, homeEn).templateLabel).toBe("Custom workbook");
  expect(homeZh.blank).toBe("空白工作簿");
});

test("名册选项显示走统一词条，纸质代录回执连接实际进度重新加载", () => {
  for (const path of [
    "../features/editor/views/GridView.svelte", "../features/editor/components/RecordForm.svelte",
    "../features/editor/views/GalleryView.svelte",
    "../features/editor/views/KanbanView.svelte", "../features/editor/panels/DetailPanel.svelte",
  ]) {
    expect(readFileSync(new URL(path, import.meta.url), "utf8")).toContain("professionalOptionLabel(");
  }
  expect(readFileSync(new URL("../features/editor/tool-panels/FilterPanel.svelte", import.meta.url), "utf8")).toContain("professionalFilterOptionLabel(");
  const paper = readFileSync(new URL("../components/PaperClaim.svelte", import.meta.url), "utf8");
  expect(paper.indexOf("onsubmitted?.()")).toBeGreaterThan(paper.indexOf("receipt = result.receipt;"));
  expect(readFileSync(new URL("../components/ClaimsTokenDialog.svelte", import.meta.url), "utf8")).toContain("onsubmitted={onupdated}");
  expect(readFileSync(new URL("../features/case/CaseWorkbenchScreen.svelte", import.meta.url), "utf8")).toContain('ClaimsTokenDialog layout="page" onupdated={() => reloadTick++}');
});

test("新录入只有两个选项；历史个人选择保留原值；普通表不变", () => {
  const options = ["enterprise", "person", "individual"];
  expect(professionalEntryOptions("creditor_roster", "subject_type", options)).toEqual(["enterprise", "person"]);
  expect(professionalEntryValue("creditor_roster", "subject_type", "individual")).toBe("person");
  expect(options).toEqual(["enterprise", "person", "individual"]);
  expect(professionalEntryOptions("ent_custom", "subject_type", options)).toEqual(options);
  expect(professionalEntryValue("ent_custom", "subject_type", "individual")).toBe("individual");
  expect(professionalFilterOptionLabel("creditor_roster", "subject_type", "individual", "zh")).toBe("个人（历史值）");
  for (const value of ["个人", "自然人", "Person", "Individual", "Natural person"]) expect(parseCreditorSubjectType(value)).toBe("person");
  for (const value of ["企业", "Organization", "Enterprise"]) expect(parseCreditorSubjectType(value)).toBe("enterprise");
  expect(parseCreditorSubjectType("other")).toBeNull();
});
