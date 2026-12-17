import { describe, expect, test } from "bun:test";
import { editorZh } from "../../lib/i18n/editor.zh";

const root = import.meta.dir;
const read = (path: string) => Bun.file(`${root}/${path}`).text();

describe("OIP-12 编辑器模板数据表 CSV 导入", () => {
  test("活动数据表工具栏打开导入对话框，对话框走当前运行时并支持仅重试失败记录", async () => {
    const [toolbar, screen, dialog] = await Promise.all([
      read("EditorToolbar.svelte"),
      read("../../screens/EditorScreen.svelte"),
      read("modals/TemplateSheetImportDialog.svelte"),
    ]);

    expect(toolbar).toContain("copy.importFile");
    expect(editorZh.importFile).toBe("导入文件");
    expect(toolbar).toContain("editorUi.showTemplateImport = true");
    expect(screen).toContain("<TemplateSheetImportDialog />");
    expect(dialog).toContain("createTemplateSheetImportController");
    expect(dialog).toContain("editorStore.importCsvRows");
    expect(dialog).toContain("copy.importNoNewStructure");
    expect(editorZh.importNoNewStructure).toContain("映射到当前表的已有字段，不会新建字段");
    expect(editorZh.importNoNewStructure).toContain("自动识别 CSV 列并新建工作簿，请到工作区首页选择「导入文件」");
    expect(dialog).toContain("copy.ignoreColumn");
    expect(editorZh.ignoreColumn).toBe("忽略该列");
    expect(dialog).toContain("copy.retryFailedRecords");
    expect(editorZh.retryFailedRecords).toBe("仅重试失败记录");
    expect(dialog).toContain('accept=".csv,.xls,.xlsx');
    expect(dialog).toContain("/\\.(?:csv|xls|xlsx)$/i");
    expect(dialog).toContain("/\\.(?:xlsx|xls)$/i");
  });
});
