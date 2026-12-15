import { describe, expect, mock, test } from "bun:test";
import type { GridColumnDef, GridRow, RecordIdString, RecordWriteProposal, RowPatchProposal } from "@surreal-ck/shared/dto";
import {
  buildDrawerContextSnapshot,
  buildDrawerHeaderContextHint,
  buildProposalTargetLabel,
  buildProposalFieldLabels,
  preloadDrawerRowTitles,
  type DrawerEditorState,
} from "./ai-context-source";

type TestEditorState = DrawerEditorState & { columns: GridColumnDef[] };

function editorState(over: Partial<TestEditorState> = {}): TestEditorState {
  const columns: GridColumnDef[] = [
    { key: "customer_name", label: "客户名称", fieldType: "text" },
    { key: "amount", label: "金额", fieldType: "decimal" },
  ];
  const rows: GridRow[] = [
    { id: "ent_customer:abc" as RecordIdString, values: { customer_name: "张三", amount: 100 } },
  ];
  return {
    workbook: { id: "workbook:wb1" as RecordIdString, name: "项目台账" },
    sheets: [
      { id: "sheet:s1" as RecordIdString, label: "客户表", tableName: "ent_customer", columns },
    ],
    activeSheetId: "sheet:s1" as RecordIdString,
    columns,
    rows,
    visibleColumns: columns,
    selectedRowId: null,
    ...over,
  };
}

describe("buildDrawerContextSnapshot", () => {
  test("非 editor 路由：只携带路由与 workspaceSlug，即使传入编辑器状态也不带进快照", () => {
    const snapshot = buildDrawerContextSnapshot({
      workspaceSlug: "acme",
      routeScreen: "dashboard",
      editor: editorState({ selectedRowId: "ent_customer:abc" as RecordIdString }),
    });

    expect(snapshot.workspaceSlug).toBe("acme");
    expect(snapshot.route.screen).toBe("dashboard");
    expect(snapshot.workbook).toBeNull();
    expect(snapshot.sheet).toBeNull();
    expect(snapshot.selectedRow).toBeNull();
  });

  test("editor 路由 + 选中行：快照含 workbook/sheet/记录 id 与可见值，route 带 workbookId/sheetId", () => {
    const snapshot = buildDrawerContextSnapshot({
      workspaceSlug: "acme",
      routeScreen: "editor",
      editor: editorState({ selectedRowId: "ent_customer:abc" as RecordIdString }),
    });

    expect(snapshot.route).toEqual({ screen: "editor", workbookId: "workbook:wb1", sheetId: "sheet:s1" });
    expect(snapshot.workbook).toEqual({ id: "workbook:wb1", name: "项目台账" });
    expect(snapshot.sheet).toEqual({ id: "sheet:s1", label: "客户表", tableName: "ent_customer" });
    expect(snapshot.selectedRow).toEqual({
      id: "ent_customer:abc",
      label: "张三 || ent_customer:abc",
      visibleValues: { customer_name: "张三", amount: 100 },
    });
    expect(snapshot.contextHint).toBe("客户表 / 张三 || ent_customer:abc");
  });

  test("editor 路由 + 未选行：提示为「工作簿 / Sheet」", () => {
    const snapshot = buildDrawerContextSnapshot({
      workspaceSlug: "acme",
      routeScreen: "editor",
      editor: editorState(),
    });

    expect(snapshot.selectedRow).toBeNull();
    expect(snapshot.contextHint).toBe("项目台账 / 客户表");
  });

  test("陈旧 selectedRowId（不在当前行集）：selectedRow 清空，不发送陈旧记录", () => {
    const snapshot = buildDrawerContextSnapshot({
      workspaceSlug: "acme",
      routeScreen: "editor",
      editor: editorState({ selectedRowId: "ent_other:gone" as RecordIdString }),
    });

    expect(snapshot.selectedRow).toBeNull();
    expect(snapshot.contextHint).toBe("项目台账 / 客户表");
  });
});

const claimsSheetId = "sheet:claims";
const creditorSheetId = "sheet:creditors";
const claimId = "ent_claims:claim1";
const otherClaimId = "ent_claims:claim2";
const creditorId = "ent_creditors:huachen";
const otherCreditorId = "ent_creditors:tax";

function claimsEditor(): TestEditorState {
  const columns: GridColumnDef[] = [{
    key: "creditor",
    label: "债权人",
    fieldType: "reference",
    referenceDisplayKey: "creditor_name",
  }];
  return editorState({
    sheets: [
      { id: claimsSheetId, label: "债权申报", tableName: "ent_claims", columns },
      { id: creditorSheetId, label: "债权人", tableName: "ent_creditors", columns: [] },
    ],
    activeSheetId: claimsSheetId,
    selectedRowId: claimId,
    columns,
    visibleColumns: columns,
    rows: [
      { id: claimId, values: { creditor: creditorId } },
      { id: otherClaimId, values: { creditor: otherCreditorId } },
    ],
  });
}

function snapshotFor(editor: DrawerEditorState) {
  return buildDrawerContextSnapshot({ workspaceSlug: "acme", routeScreen: "editor", editor });
}

const emptyCache = { get: () => undefined };
const creditorCache = {
  get: (id: RecordIdString) => id === creditorId ? { primaryLabel: "华辰建设有限公司" } : undefined,
};

describe("抽屉头部上下文", () => {
  test("普通标题列使用编辑器名称", () => {
    const editor = editorState({ selectedRowId: "ent_customer:abc" });

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, emptyCache)).toBe("客户表 / 张三");
  });

  test("引用标题列展示缓存名称，聊天快照保留行和表的标识与原始引用值", () => {
    const editor = claimsEditor();
    const snapshot = snapshotFor(editor);

    expect(buildDrawerHeaderContextHint(snapshot, editor, creditorCache)).toBe("债权申报 / 华辰建设有限公司");
    expect(snapshot.workbook?.id).toBe("workbook:wb1");
    expect(snapshot.sheet?.id).toBe(claimsSheetId);
    expect(snapshot.selectedRow).toEqual({ id: claimId, label: claimId, visibleValues: { creditor: creditorId } });
    expect(snapshot.contextHint).toBe(`债权申报 / ${claimId}`);
  });

  test.each([
    ["引用待查询", undefined],
    ["引用查询中", null],
    ["引用查无名称", { primaryLabel: creditorId }],
    ["引用已删除", { primaryLabel: "已删除的记录", missing: true }],
  ])("%s时提示当前选中记录", (_scenario, preview) => {
    const editor = claimsEditor();

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, { get: () => preview }))
      .toBe("债权申报 / 当前选中记录");
  });

  test("多值引用中显示已解析的名称", () => {
    const editor = claimsEditor();
    editor.rows[0].values.creditor = [otherCreditorId, creditorId];

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, creditorCache)).toBe("债权申报 / 华辰建设有限公司");
  });

  test.each([
    ["空值", "  ", "当前选中记录"],
    ["对象", { name: "华辰建设有限公司" }, "当前选中记录"],
    ["内部标识", "ent_customer:abc", "当前选中记录"],
    ["普通文本", "华辰: 建设部", "华辰: 建设部"],
    ["数字零", 0, "0"],
  ])("标题字段为%s时显示对应文案", (_scenario, value, label) => {
    const editor = editorState({
      selectedRowId: "ent_customer:abc",
      rows: [{ id: "ent_customer:abc", values: { customer_name: value } }],
    });

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, emptyCache)).toBe(`客户表 / ${label}`);
  });

  test("选中行不在当前行集时显示工作簿和数据表", () => {
    const editor = editorState({ selectedRowId: "ent_customer:missing" });

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, emptyCache)).toBe("项目台账 / 客户表");
  });

  test("数据表名称是内部标识时显示中文占位", () => {
    const editor = claimsEditor();
    editor.sheets[0].label = claimsSheetId;
    editor.columns = [];

    expect(buildDrawerHeaderContextHint(snapshotFor(editor), editor, emptyCache)).toBe("当前数据表 / 当前选中记录");
  });

  test("非编辑器入口沿用可读的提醒文案", () => {
    const editor = claimsEditor();
    const context = { ...snapshotFor(editor), route: { screen: "notification" }, contextHint: "项目台账 / 申报提醒" };

    expect(buildDrawerHeaderContextHint(context, editor, emptyCache)).toBe("项目台账 / 申报提醒");
  });
});

describe("提案卡片目标", () => {
  const update: RowPatchProposal = {
    type: "row-patch-proposal", sheetId: claimsSheetId, recordId: claimId, proposals: [],
  };
  const create: RecordWriteProposal = {
    type: "record-write-proposal", operation: "create", sheetId: claimsSheetId, proposals: [],
  };

  test("导入字段按提案所在表显示中文名；同名列按列序区分，原键不变", () => {
    const editor = editorState();
    editor.columns = [{ key: "field_3", label: "其他表状态", fieldType: "text" }];
    const columns: GridColumnDef[] = [
      { key: "field_2", label: "状态", fieldType: "text" },
      { key: "field_3", label: "状态", fieldType: "text" },
    ];
    editor.sheets = [...editor.sheets, { id: claimsSheetId, label: "进度", tableName: "ent_progress", columns }];
    expect(buildProposalFieldLabels(update, editor).get("field_3")).toBe("状态 · 第 2 列");
    expect(buildProposalFieldLabels({ sheetId: editor.activeSheetId! }, editor).get("field_3")).toBe("其他表状态");
    expect(buildProposalFieldLabels({ sheetId: "sheet:missing" }, editor).size).toBe(0);
    expect(columns[1].key).toBe("field_3");
  });

  test("普通列更新显示数据表和目标行标题", () => {
    const editor = editorState();
    const proposal = { ...update, sheetId: "sheet:s1", recordId: "ent_customer:abc" };

    expect(buildProposalTargetLabel(proposal, editor, emptyCache)).toBe("客户表 · 张三");
  });

  test("引用列更新按提案目标行解析名称", () => {
    const editor = claimsEditor();
    editor.selectedRowId = otherClaimId;
    const recordWrite: RecordWriteProposal = { ...update, type: "record-write-proposal", operation: "update" };

    expect(buildProposalTargetLabel(update, editor, creditorCache)).toBe("债权申报 · 华辰建设有限公司");
    expect(buildProposalTargetLabel(recordWrite, editor, creditorCache)).toBe("债权申报 · 华辰建设有限公司");
    expect(buildProposalTargetLabel(recordWrite, editor, emptyCache)).toBe("债权申报 · 目标记录");
  });

  test("目标行缺失或目标不在当前数据表时显示数据表和占位", () => {
    const editor = claimsEditor();

    expect(buildProposalTargetLabel({ ...update, recordId: "ent_claims:missing" }, editor, creditorCache))
      .toBe("债权申报 · 目标记录");
    expect(buildProposalTargetLabel({ ...update, sheetId: creditorSheetId }, editor, creditorCache))
      .toBe("债权人 · 目标记录");
  });

  test("新建显示目标数据表，缺少表名时按操作显示中文占位", () => {
    const editor = claimsEditor();
    const unknownSheetId = "sheet:unknown";

    expect(buildProposalTargetLabel(create, editor, emptyCache)).toBe("债权申报");
    expect(buildProposalTargetLabel({ ...create, sheetId: creditorSheetId }, editor, emptyCache)).toBe("债权人");
    expect(buildProposalTargetLabel({ ...create, sheetId: unknownSheetId }, editor, emptyCache)).toBe("当前数据表");
    expect(buildProposalTargetLabel({ ...update, sheetId: unknownSheetId }, editor, emptyCache)).toBe("目标记录");
  });

  test("按标题列的展示字段批量预加载选中行和提案目标行", () => {
    const editor = claimsEditor();
    const cache = { ensure: mock(() => {}) };

    preloadDrawerRowTitles(editor, [
      { sheetId: claimsSheetId, recordId: editor.selectedRowId ?? undefined },
      { ...update, recordId: otherClaimId },
      { ...update, sheetId: creditorSheetId },
      create,
    ], cache);

    expect(cache.ensure).toHaveBeenCalledTimes(1);
    expect(cache.ensure).toHaveBeenCalledWith(new Set([creditorId, otherCreditorId]), "creditor_name");
  });
});

describe("抽屉与提案卡片的展示接线", () => {
  test("抽屉头部和空会话使用可读上下文", async () => {
    const drawer = await Bun.file(new URL("../components/AiDrawer.svelte", import.meta.url)).text();

    expect(drawer).not.toContain("{contextHint}");
    expect(drawer).toContain("title={headerContextHint}>{headerContextHint}");
    expect(drawer).toContain("<small>{headerContextHint}</small>");
  });

  test("提案卡片头部显示抽屉传入的目标文案", async () => {
    const card = await Bun.file(new URL("../components/RowPatchCard.svelte", import.meta.url)).text();
    const drawer = await Bun.file(new URL("../components/AiDrawer.svelte", import.meta.url)).text();
    const header = card.match(/<header>[\s\S]*?<\/header>/)?.[0] ?? "";

    expect(header).not.toMatch(/proposal\.(recordId|sheetId)/);
    expect(header).toContain("<small>{targetLabel");
    expect(drawer).toContain("targetLabel={buildProposalTargetLabel(");
    expect(drawer).toContain("fieldLabels={buildProposalFieldLabels(");
  });
});
