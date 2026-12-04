import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { parse } from "svelte/compiler";
import { selectLocale, type Locale } from "./locale";
import { editorCatalog } from "./editor";
import { editorEn } from "./editor.en";
import { dashboardCatalog, dashboardMetricLabel, dashboardTimestamp } from "./dashboard";
import { dashboardEn } from "./dashboard.en";
import { blankBuilderDraft, validateBuilderDraft, widgetFromDraft } from "../../features/dashboard/lib/dashboard-builder";
import { toPieChartModel } from "../../features/dashboard/widgets/model";

const src = new URL("../../", import.meta.url);
const components = [
  "screens/EditorScreen.svelte",
  "components/DatePicker.svelte",
  "components/RecordPicker.svelte",
  "components/ReferenceCard.svelte",
  "components/XlsxImportDialog.svelte",
  ...["features/editor", "features/dashboard"].flatMap((dir) =>
    readdirSync(new URL(dir, src), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".svelte"))
      .map((file) => `${dir}/${file}`),
  ),
];

function chineseLiterals(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(chineseLiterals);
  if (!node || typeof node !== "object") return [];
  const fields = node as Record<string, unknown>;
  const han = /\p{Script=Han}/u;
  const value = fields.type === "Text" ? fields.data
    : fields.type === "Literal" ? fields.value
    : fields.type === "TemplateElement" ? (fields.value as { cooked?: string }).cooked
    : null;
  if (typeof value === "string" && han.test(value)) return [value.trim()];
  return Object.entries(fields)
    .filter(([key]) => key !== "loc" && key !== "metadata" && key !== "comments")
    .flatMap(([, child]) => chineseLiterals(child));
}

describe("editor and dashboard localization", () => {
  test("migrated components keep user-facing copy in their catalogs", () => {
    const violations = components.flatMap((file) => {
      const ast = parse(readFileSync(new URL(file, src), "utf8"), { modern: true });
      return chineseLiterals([ast.instance?.content, ast.module?.content, ast.fragment])
        .map((value) => `${file}: ${value}`);
    });
    expect(violations).toEqual([]);
  });

  test("both mounted scopes switch to English and back to the original Chinese copy", async () => {
    const editor: Array<[Locale, string]> = [];
    const dashboard: Array<[Locale, string]> = [];
    const stopEditor = editorCatalog.subscribe(({ language, messages }) => editor.push([language, messages.importFile]));
    const stopDashboard = dashboardCatalog.subscribe(({ language, messages }) => dashboard.push([language, messages.addChart]));
    try {
      selectLocale("en");
      // Wait for both lazy English chunks before switching back.
      await Promise.all([import("./editor.en"), import("./dashboard.en")]);
      await Promise.resolve();
      expect(editor.at(-1)).toEqual(["en", "Import file"]);
      expect(dashboard.at(-1)).toEqual(["en", "Add chart"]);
      selectLocale("zh");
      expect(editor.at(-1)).toEqual(["zh", "导入文件"]);
      expect(dashboard.at(-1)).toEqual(["zh", "添加图表"]);
    } finally {
      selectLocale("zh");
      stopEditor();
      stopDashboard();
    }
  });

  test("chart validation, generated titles and empty states are localized without changing table labels", () => {
    expect(validateBuilderDraft(blankBuilderDraft(""), dashboardEn)).toBe("Select a data table.");
    const draft = { ...blankBuilderDraft("ent_ledger"), chartType: "kpi" as const };
    const formatMetric = (op: typeof draft.metricOp, field?: string) => dashboardMetricLabel(op, field, dashboardEn);
    expect(widgetFromDraft(draft, { widgets: [], tableLabel: "债权台账" }, formatMetric).title)
      .toBe("债权台账 Record count");
    expect(widgetFromDraft({ ...draft, title: "运营概况" }, { widgets: [] }, formatMetric).title).toBe("运营概况");
    expect(toPieChartModel(undefined, dashboardEn.noData).emptyText).toBe("No data");
    expect(dashboardTimestamp("2026-11-20T03:00:00Z", "en")).toContain("UTC");
  });

  test("undo blockers describe the known failure without translating the record ID", () => {
    expect(editorEn.xlsxUndoBlockers.external_reference("ent_ledger:债权"))
      .toBe("Another record references ent_ledger:债权.");
  });
});
