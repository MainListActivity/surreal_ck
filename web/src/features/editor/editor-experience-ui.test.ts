import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { editorZh } from "../../lib/i18n/editor.zh";

const root = new URL("./", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");

describe("JJI-009 工作表改名与结构变更并发不回退", () => {
  test("侧栏改名走结构队列，失败时保留待提交名称并报错", async () => {
    const nav = await read("EditorWorkbookNav.svelte");
    expect(nav).toContain("renameSheetLabel");
    expect(nav).toContain("sheetDisplayLabel");
    expect(nav).toContain("sheetRenameError");
    expect(nav).toContain("renameError");
    expect(nav).toContain("copy.renameTableFailed");
    expect(editorZh.renameTableFailed).toBe("智能表改名未保存");
    // 名称来自登记表，旧快照不会把界面改回 Sheet 1。
    expect(nav).toContain("sheetDisplayLabel(sheet.id");
  });

  test("改名后重新拉一次工作簿元数据，运行时快照带上新名", async () => {
    const structure = await read("lib/editor-structure.svelte.ts");
    expect(structure).toContain("refreshWorkbookMeta");
    expect(structure).toContain("editorStore.loadWorkbook");
    expect(structure).toContain("labels.commit");
    expect(structure).toContain("labels.fail");
  });

  test("结构变更与写数据操作排队执行", async () => {
    const structure = await read("lib/editor-structure.svelte.ts");
    expect(structure).toContain("runEditorMutation");
    const [grid, fields, fieldManager, formView] = await Promise.all([
      read("views/GridView.svelte"),
      read("modals/FieldsModal.svelte"),
      read("tool-panels/FieldManagerPanel.svelte"),
      read("views/FormView.svelte"),
    ]);
    expect(grid).toContain("runEditorMutation");
    expect(fields).toContain("runEditorMutation");
    expect(fieldManager).toContain("runEditorMutation");
    expect(formView).toContain("runEditorMutation");
  });

  test("行内新增和顶栏返回不依赖弹窗", async () => {
    const grid = await read("views/GridView.svelte");
    const topbar = await read("EditorTopbar.svelte");
    const screen = await read("../../screens/EditorScreen.svelte");
    expect(grid).toContain("onclick={appendRowAtEnd}");
    expect(grid).toContain('tableView.actions.insertBlankRows(null, 1, "end")');
    expect(topbar).toContain("onclick={() => onback?.()}");
    expect(screen).not.toMatch(/AddRecordModal|LeaveDraftModal/);
  });

  test("顶栏在队列未清空时不报「已保存」", async () => {
    const topbar = await read("EditorTopbar.svelte");
    expect(topbar).toContain("editorStructure.busy");
    expect(topbar).toContain("copy.saving");
    expect(editorZh.saving).toBe("保存中…");
    expect(topbar).toContain("titleError");
  });
});

describe("JJI-023 顶栏不出现占位头像", () => {
  test("顶栏头像来自真实工作区成员，没有写死的人名", async () => {
    const topbar = await read("EditorTopbar.svelte");
    expect(topbar).not.toContain("王晓明");
    expect(topbar).not.toContain("李静");
    expect(topbar).not.toContain("quickMembers");
    expect(topbar).toContain("loadEditorCollaborators");
    expect(topbar).toContain("collaboratorTooltip");
    expect(topbar).toContain("copy.workspaceMembers");
    expect(editorZh.workspaceMembers(2)).toContain("工作区成员");
  });

  test("成员为空时不渲染头像容器", async () => {
    const topbar = await read("EditorTopbar.svelte");
    expect(topbar).toContain("{#if collaborators.length}");
  });
});

describe("JJI-024 数字字段空值显示「—」", () => {
  test("看板、画廊和详情标题用统一取值口径", async () => {
    const [kanban, gallery, detail] = await Promise.all([
      read("views/KanbanView.svelte"),
      read("views/GalleryView.svelte"),
      read("panels/DetailPanel.svelte"),
    ]);
    for (const view of [kanban, gallery, detail]) {
      expect(view).toContain("formatColumnValue");
      expect(view).not.toContain('?? "0"');
    }
    for (const view of [kanban, gallery]) {
      expect(view).toContain("formatAmountValue(row.values[cols.amount.key])");
      expect(view).toContain("formatColumnValue(row.values[cols.date.key], cols.date, referenceCache, { tableName, locale: $editorCatalog.language })");
    }
  });

  test("表格单元格空值显示「—」，真实 0 仍显示 0", async () => {
    const grid = await read("views/GridView.svelte");
    expect(grid).toContain("isBlankFieldValue");
    expect(grid).toContain("grid-empty-cell");
    expect(grid).toContain("copy.unfilled");
    expect(editorZh.unfilled).toBe("未填写");
  });
});

describe("JJI-025 卡片和详情标题显示引用名称", () => {
  for (const [label, path, rows] of [
    ["画廊", "views/GalleryView.svelte", "cardRows"],
    ["看板", "views/KanbanView.svelte", "groups.flatMap((group) => group.rows)"],
  ]) {
    test(`${label}批量预加载可见卡片的标题和副标题引用`, async () => {
      const view = await read(path);
      expect(view).toContain("formatColumnValue(row.values[cols.title.key], cols.title, referenceCache, { tableName, locale: $editorCatalog.language })");
      expect(view).toContain("formatColumnValue(row.values[cols.secondary.key], cols.secondary, referenceCache, { tableName, locale: $editorCatalog.language })");
      expect(view).toMatch(/\$effect\(\(\) => \{\s*preloadReferenceFields\(/);
      expect(view).toContain(`preloadReferenceFields(${rows}, [cols.title, cols.secondary], referenceCache)`);
    });
  }

  test("右侧详情面板预加载所选记录的标题引用", async () => {
    const detail = await read("panels/DetailPanel.svelte");
    expect(detail).toContain("formatColumnValue(selectedRow.values[cols.title.key], cols.title, referenceCache, { tableName, locale: $editorCatalog.language })");
    expect(detail).toMatch(/\$effect\(\(\) => \{\s*if \(selectedRow\) preloadReferenceFields\(/);
    expect(detail).toContain("preloadReferenceFields([selectedRow], [cols.title], referenceCache)");
  });
});

describe("JJI-017 数据体检中文状态与分表计数", () => {
  test("界面显示中文状态与各表扫描明细，规则版本移到诊断详情", async () => {
    const dialog = await read("modals/DataCheckDialog.svelte");
    expect(dialog).toContain("dataCheckStatusLabel");
    expect(dialog).toContain("copy.tableScanDetails");
    expect(editorZh.tableScanDetails).toBe("各表扫描明细");
    expect(dialog).toContain("sheetBreakdown");
    expect(dialog).toContain("copy.diagnostics");
    expect(editorZh.diagnostics).toBe("诊断详情");
    expect(dialog).toContain("copy.ruleVersion");
    expect(editorZh.ruleVersion).toContain("规则版本");
    expect(dialog).not.toContain("{result.status}</strong>");
  });
});

describe("JJI-018 专用债权导入的字段要求与列映射", () => {
  test("导入前给出官方字段要求，并支持人工确认列映射", async () => {
    const dialog = await read("../../components/ClaimsImportDialog.svelte");
    expect(dialog).toContain("{importCopy.requiredFields}");
    expect(dialog).toContain("describeClaimsFieldSpec");
    expect(dialog).toContain("{importCopy.confirmMapping}");
    expect(dialog).toContain("{importCopy.confirmImport}");
    expect(dialog).toContain("{importCopy.headerHint}");
  });
});

describe("JJI-019 / JJI-020 公式与导出格式提示", () => {
  test("字段设置写明公式边界", async () => {
    const fields = await read("modals/FieldsModal.svelte");
    expect(fields).toContain("copy.formulaFieldNote");
    expect(fields).toContain("copy.formulaSupport");
    expect(fields).toContain("bind:value={fieldDraft.formula}");
    expect(fields).toContain("editorStore.addField(updatedField)");
    const grid = await read("views/GridView.svelte");
    expect(grid).toContain("editorUi.openNewFieldEditor()");
    expect(grid).toContain('readonly: col.fieldType === "formula"');
  });

  test("两处添加字段入口在打开配置之前提示权限要求", async () => {
    const [grid, manager, topbar] = await Promise.all([
      read("views/GridView.svelte"),
      read("tool-panels/FieldManagerPanel.svelte"),
      read("EditorTopbar.svelte"),
    ]);
    for (const source of [grid, manager]) {
      expect(source).toMatch(/if \(!canWriteSharedStructure\)\s*\{\s*editorStore\.blockAddField\(\);\s*return;\s*\}\s*editorUi.openNewFieldEditor\(\)/);
    }
    expect(topbar).toContain("<WriteIssueNotice issue={editorStore.saveIssue}");
    expect(topbar).not.toContain("writeIssueText(editorStore.saveError");
    expect(editorZh.onlyAdminCanAddFields).toContain("只有管理员能加公式列");
    expect(editorZh.formulaFieldNote).toContain("结果为 NONE（空值，不是 0），表格显示「—」");
  });

  test("工具栏与导出菜单写明可用导出格式", async () => {
    const [toolbar, menu] = await Promise.all([
      read("EditorToolbar.svelte"),
      read("registries/menu.ts"),
    ]);
    expect(toolbar).toContain("copy.importExportFormats");
    expect(editorZh.importExportFormats).toContain("导出仅 CSV");
    expect(toolbar).toContain("copy.importFormat");
    expect(menu).toContain("copy.exportCsvHint");
    expect(editorZh.exportCsvHint).toContain("暂不支持 XLSX 导出");
  });
});

describe("编辑器弹层外部点击判定兼容 SVGElement 图标", () => {
  test("EditorScreen 和 GridView 使用 isInsideEditorPopupTarget 而非 instanceof HTMLElement", async () => {
    const [screen, grid] = await Promise.all([
      read("../../screens/EditorScreen.svelte"),
      read("views/GridView.svelte"),
    ]);
    expect(screen).toContain("isInsideEditorPopupTarget");
    expect(screen).not.toMatch(/target\s+instanceof\s+HTMLElement\s*&&\s*target\.closest\("\.menu-wrap/);
    expect(grid).toContain('isInsideEditorPopupTarget(target, ".row-menu")');
    expect(grid).not.toMatch(/target\s+instanceof\s+HTMLElement\s*&&\s*target\.closest\("\.row-menu"\)/);
  });
});
