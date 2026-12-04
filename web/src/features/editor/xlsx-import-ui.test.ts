import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { editorZh } from "../../lib/i18n/editor.zh";

describe("OIP-13 XLSX 多 Sheet 导入向导 UI", () => {
  test("首页通过 Worker 解析 XLSX，并打开支持逐 Sheet 配置、预览和汇总的向导", () => {
    const home = readFileSync(new URL("../../screens/HomeScreen.svelte", import.meta.url), "utf8");
    const dialog = readFileSync(new URL("../../components/XlsxImportDialog.svelte", import.meta.url), "utf8");
    const editorDialog = readFileSync(new URL("./modals/TemplateSheetImportDialog.svelte", import.meta.url), "utf8");

    expect(home).toContain('accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"');
    expect(home).toContain("/\\.(?:csv|xls|xlsx)$/iu");
    expect(home).toContain("/\\.(?:xlsx|xls)$/iu");
    expect(home).toContain("createXlsxParseTask(file)");
    expect(home).toContain("<XlsxImportDialog");
    expect(dialog).toContain("xlsxConfigureSheets");
    expect(editorZh.xlsxConfigureSheets).toBe("逐 Sheet 设置");
    expect(dialog).toContain('value="ignore"');
    expect(dialog).toContain('value="new-sheet"');
    expect(dialog).toContain("xlsxDataPreview");
    expect(editorZh.xlsxDataPreview).toContain("数据预览");
    expect(dialog).toContain("xlsxFieldMapping");
    expect(editorZh.xlsxFieldMapping).toContain("字段映射");
    expect(dialog).toContain("setFieldMapping");
    expect(dialog).toContain("xlsxPreviewUndo");
    expect(editorZh.xlsxPreviewUndo).toBe("撤销预检");
    expect(dialog).toContain("xlsxConfirmUndo");
    expect(editorZh.xlsxConfirmUndo).toBe("确认撤销本批次");
    expect(dialog).toContain("xlsxUndoConflict");
    expect(editorZh.xlsxUndoConflict).toContain("记录在确认前发生变化");
    expect(dialog).toContain("xlsxSourceRowNumber");
    expect(editorZh.xlsxSourceRowNumber).toBe("原始行号");
    expect(dialog).toContain("previewCell");
    expect(dialog).toContain("workbooksStore.importXlsxWorkbook");
    expect(dialog).toContain("xlsxSuccessfulRecords");
    expect(editorZh.xlsxSuccessfulRecords).toBe("成功记录");
    expect(dialog).toContain("xlsxSkippedRecords");
    expect(editorZh.xlsxSkippedRecords).toBe("跳过记录");
    expect(dialog).toContain("xlsxResultsBySheet");
    expect(editorZh.xlsxResultsBySheet).toBe("逐 Sheet 结果");
    expect(editorDialog).toContain('accept=".csv,.xls,.xlsx');
    expect(editorDialog).toContain("newWorkbookAllowed={false}");
    expect(editorDialog).toContain("importXlsxSheetIntoTemplate");
  });

  test("OIP-14 模板导入完成页可打开首个成功数据表或刷新后的默认仪表盘", () => {
    const dialog = readFileSync(new URL("../../components/XlsxImportDialog.svelte", import.meta.url), "utf8");
    const editorDialog = readFileSync(new URL("./modals/TemplateSheetImportDialog.svelte", import.meta.url), "utf8");

    expect(dialog).toContain("xlsxViewTable");
    expect(editorZh.xlsxViewTable).toBe("查看数据表");
    expect(dialog).toContain("xlsxViewDashboard");
    expect(editorZh.xlsxViewDashboard).toBe("查看仪表盘");
    expect(dialog).toContain("view.firstImportedTargetId");
    expect(editorDialog).toContain("dashboardStore.refresh()");
    expect(editorDialog).toContain("onopenDataTable");
    expect(editorDialog).toContain("onopenDashboard");
  });
});
