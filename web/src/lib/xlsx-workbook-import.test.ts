import { describe, expect, test } from "bun:test";
import type { SurrealConn } from "./surreal";
import type { ParsedXlsxSheet } from "./xlsx-import";
import { createWorkbooksStore } from "./workbooks";

function readySheet(
  name: string,
  fields: ParsedXlsxSheet["fields"],
  rows: string[][],
): ParsedXlsxSheet {
  return { name, status: "ready", issue: null, fields, rows, previewRows: rows.slice(0, 20) };
}

function setup(createThrows?: unknown) {
  const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
  let key = 0;
  const conn = {
    query: async (sql: string, bindings?: Record<string, unknown>) => {
      queries.push({ sql, bindings });
      if (createThrows) throw createThrows;
      return [];
    },
  } as unknown as SurrealConn;
  const store = createWorkbooksStore({
    getConn: () => conn,
    generateKey: () => String(++key).padStart(16, "0"),
  });
  return { queries, store };
}

describe("OIP-13 workbooksStore.importXlsxWorkbook", () => {
  test("一个事务原子创建工作簿、多个数据表及各自合法记录", async () => {
    const { queries, store } = setup();
    const result = await store.importXlsxWorkbook({
      workbookName: "历史事项",
      sheets: [
        readySheet("事项", [
          { key: "field_1", label: "负责人", fieldType: "text", sourceIndex: 0 },
          { key: "field_2", label: "登记金额", fieldType: "decimal", sourceIndex: 1 },
        ], [["甲公司", "1,000"], ["乙公司", "待核"]]),
        readySheet("材料", [
          { key: "field_1", label: "材料名称", fieldType: "text", sourceIndex: 0 },
        ], [["事项"], [""]]),
      ],
    });

    expect(result?.workbook).toEqual({
      id: "workbook:0000000000000001",
      name: "历史事项",
      templateRef: undefined,
    });
    expect(result?.sheets).toEqual([
      {
        sheetName: "事项",
        importedCount: 1,
        skippedCount: 1,
        rejected: [{ rowNumber: 3, field: "整条记录", reason: "字段“登记金额”不是有效金额/小数", sourceCells: ["乙公司", "待核"] }],
      },
      {
        sheetName: "材料",
        importedCount: 1,
        skippedCount: 1,
        rejected: [{ rowNumber: 3, field: "整条记录", reason: "空白记录", sourceCells: [""] }],
      },
    ]);
    expect(queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(1);
    expect(queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!.sql).toMatch(/^BEGIN TRANSACTION;/u);
    expect(queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!.sql.match(/DEFINE TABLE IF NOT EXISTS ent_/gu)).toHaveLength(2);
    // Excel 建表与空白/模板建表走同一 DDL 构造器，同样带成员 DML 权限。
    expect(queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!.sql.match(/FOR create, update, delete WHERE fn::workspace_writes_allowed\(\) AND fn::entity_workbook_is_active\("ent_[a-z0-9_]+"\) AND fn::current_user\(\) != NONE/gu)).toHaveLength(2);
    expect(queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!.sql).toMatch(/COMMIT TRANSACTION;$/u);
    const samples = queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!.bindings?.sampleRecords as Array<{ content: Record<string, unknown> }>;
    expect(samples.map((sample) => sample.content)).toEqual([
      { field_1: "甲公司", field_2: 1000 },
      { field_1: "事项" },
    ]);
  });

  test("任一结构创建失败时不暴露半成品工作簿", async () => {
    const { store } = setup(new Error("Not allowed to define table"));
    const result = await store.importXlsxWorkbook({
      workbookName: "历史事项",
      sheets: [readySheet("事项", [
        { key: "field_1", label: "名称", fieldType: "text", sourceIndex: 0 },
      ], [["甲公司"]])],
    });

    expect(result).toBeNull();
    expect(store.workbooks).toEqual([]);
    expect(store.importError).toBe("没有权限执行该操作（仅工作区管理员可修改表结构）");
    expect(store.error).toBeNull();
  });

  test("持久批次的新工作簿在同一原子事务写业务记录与逐行回执", async () => {
    const { queries, store } = setup();
    const result = await store.importXlsxWorkbook({
      workbookName: "历史事项",
      batch: { id: "import_batch:b1" },
      sheets: [readySheet("事项", [
        { key: "field_1", label: "名称", fieldType: "text", sourceIndex: 0 },
        { key: "field_2", label: "金额", fieldType: "decimal", sourceIndex: 1 },
      ], [["甲公司", "100"], ["乙公司", "待核"]])],
    });

    expect(result?.sheets[0]).toMatchObject({ importedCount: 1, skippedCount: 1 });
    const transaction = queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!;
    expect(transaction.sql.match(/INSERT INTO import_batch_row/gu)).toHaveLength(1);
    expect(transaction.sql).toContain("FOR $receipt IN $importReceipts");
    expect(transaction.sql).toContain("ON DUPLICATE KEY UPDATE");
    expect(transaction.sql).toContain("UPDATE import_batch SET workbook = workbook:");
    expect(transaction.sql).toContain("UPDATE import_batch_sheet SET target_sheet = sheet:");
    expect(transaction.bindings).toEqual(expect.objectContaining({
      importBatchWorkbook: expect.anything(),
      importBatchSheetName0: "事项",
      importReceipts: [expect.objectContaining({
        batch: expect.anything(), sheet_name: "事项", source_row_number: 2, status: "success",
      }), expect.objectContaining({
        sheet_name: "事项", source_row_number: 3, status: "rejected", reason: expect.stringContaining("金额"),
      })],
    }));
  });
});
