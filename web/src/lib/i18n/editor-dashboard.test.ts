import { describe, expect, test } from "bun:test";
import { selectLocale, type Locale } from "./locale";
import { clipboardStatusText, editorCatalog } from "./editor";
import { editorZh } from "./editor.zh";
import { editorEn } from "./editor.en";
import { dashboardCatalog, dashboardDraftCopy, dashboardMetricDisplay, dashboardMetricLabel, dashboardTimestamp } from "./dashboard";
import { dashboardEn } from "./dashboard.en";
import { blankBuilderDraft, validateBuilderDraft, widgetFromDraft } from "../../features/dashboard/lib/dashboard-builder";
import { toPieChartModel } from "../../features/dashboard/widgets/model";

describe("editor and dashboard localization", () => {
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
    expect(dashboardTimestamp("2026-11-20T03:00:00Z", "en")).toBe(new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" }).format(new Date("2026-11-20T03:00:00Z")));
  });

  test("undo blockers describe the known failure without translating the record ID", () => {
    expect(editorEn.xlsxUndoBlockers.external_reference("ent_ledger:债权"))
      .toBe("Another record references ent_ledger:债权.");
  });

  test("AI 图表使用生成的指标说明，旧草稿和自定义标签按原值读取", () => {
    const widgetSpec = { baseTable: "claims", sourceTables: ["claims"], metric: { op: "sum" as const, field: "amount" } };
    const legacy = {
      type: "dashboard-draft" as const, title: "运营概况", description: "原始描述", explanation: "历史说明",
      widgetSpec, draft: { title: "运营概况", workspaceId: "fixture", queryMode: "builder" as const,
        viewType: "kpi" as const, resultContract: "single_value" as const },
    };
    expect(dashboardDraftCopy(legacy, dashboardEn)).toEqual({ title: "运营概况", explanation: "历史说明" });
    const generated = dashboardDraftCopy({
      ...legacy, presentation: { tableLabel: "债权台账", metricFieldLabel: "申报金额", trend: false },
    }, dashboardEn);
    expect(generated.title).toBe("债权台账 · Sum: 申报金额");
    expect(dashboardMetricDisplay({ metricLabel: "原指标" }, "kpi", widgetSpec.metric, {
      language: "en", messages: dashboardEn,
    })).toEqual({ metricLabel: "原指标" });
  });
});

test("表格粘贴的同一状态可在切换语言后重新渲染，英文不回显数据库诊断", () => {
  const state = { code: "pasteSaveFailed", detail: "记录未通过字段校验" } as const;
  expect(clipboardStatusText(state, { language: "en", messages: editorEn })).toBe(editorEn.pasteSaveFailed(editorEn.saveFailed));
  expect(clipboardStatusText(state, { language: "zh", messages: editorZh })).toContain(state.detail);
});

test("分享与字段弹窗的图标关闭按钮使用编辑器语言", async () => {
  for (const name of ["ShareModal", "FieldsModal"]) {
    const source = await Bun.file(new URL(`../../features/editor/modals/${name}.svelte`, import.meta.url)).text();
    expect(source).toMatch(/<Dialog\.Content[^>]*closeLabel=\{copy\.close\}/u);
  }
});
