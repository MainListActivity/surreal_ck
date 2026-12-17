import { describe, expect, test } from "bun:test";
import type { SurrealConn } from "./surreal";
import { parseCsvImport } from "./csv-import";
import type { ParsedXlsxSheet } from "./xlsx-import";
import { createWorkbooksStore, type CsvImportCheck } from "./workbooks";
import { CallTerminatedError } from "surrealdb";
import { csvCommitStore } from "./import-write-ack";

const KEYS = Array.from({ length: 8 }, (_, index) => `000000000000000${index + 1}`.slice(-16));

function setup() {
  const keys = [...KEYS];
  const flags = { failRead: false, failWrite: false };
  const queries: string[] = [];
  const conn = {
    query: async (sql: string) => {
      queries.push(sql);
      if (flags.failRead && /SELECT \* FROM workbook/i.test(sql)) throw new Error("列表读取失败");
      if (flags.failWrite && /BEGIN TRANSACTION/i.test(sql)) throw new Error("IAM error: Not allowed to define table");
      return [];
    },
  } as unknown as SurrealConn;
  const store = createWorkbooksStore({
    getConn: () => conn,
    generateKey: () => keys.shift()!,
  });
  return { flags, queries, store };
}

const PERMISSION_MESSAGE = "没有权限执行该操作（仅工作区管理员可修改表结构）";

describe("导入错误归属向导作用域", () => {
  test("建表权限拒绝只写 importError，首页 error 与列表不变", async () => {
    const { flags, store } = setup();
    flags.failRead = true;
    await store.load();
    const pageError = store.error;
    expect(pageError).toBe("工作簿列表加载失败。");

    flags.failWrite = true;
    const parsed = parseCsvImport("姓名\n张三", "成员.csv");
    const result = await store.importCsvWorkbook({
      workbookName: parsed.workbookName,
      sheetLabel: "成员",
      fields: parsed.fields,
      rows: parsed.rows,
    });

    expect(result).toBeNull();
    expect(store.importError).toBe(PERMISSION_MESSAGE);
    expect(store.error).toBe(pageError);
    expect(store.workbooks).toEqual([]);
  });

  test("关闭向导只清 importError，不抹掉页面已有错误", async () => {
    const { flags, store } = setup();
    flags.failRead = true;
    await store.load();
    const pageError = store.error;

    flags.failWrite = true;
    const parsed = parseCsvImport("姓名\n张三", "成员.csv");
    await store.importCsvWorkbook({
      workbookName: parsed.workbookName,
      sheetLabel: "成员",
      fields: parsed.fields,
      rows: parsed.rows,
    });
    expect(store.importError).toBe(PERMISSION_MESSAGE);

    store.clearImportError();

    expect(store.importError).toBeNull();
    expect(store.error).toBe(pageError);
    expect(store.writeIssue).toEqual({ code: "structure-denied" });
  });

  test("参数校验失败同样落向导作用域，下一次导入成功后清空", async () => {
    const { flags, store } = setup();
    const parsed = parseCsvImport("姓名\n张三", "成员.csv");

    const invalid = await store.importCsvWorkbook({
      workbookName: "   ",
      sheetLabel: "成员",
      fields: parsed.fields,
      rows: parsed.rows,
    });
    expect(invalid).toBeNull();
    expect(store.importError).toBe("工作簿名称不能为空");
    expect(store.error).toBeNull();

    flags.failWrite = true;
    await store.importCsvWorkbook({
      workbookName: parsed.workbookName,
      sheetLabel: "成员",
      fields: parsed.fields,
      rows: parsed.rows,
    });
    expect(store.importError).toBe(PERMISSION_MESSAGE);

    flags.failWrite = false;
    const success = await store.importCsvWorkbook({
      workbookName: parsed.workbookName,
      sheetLabel: "成员",
      fields: parsed.fields,
      rows: parsed.rows,
    });
    expect(success).not.toBeNull();
    expect(store.importError).toBeNull();
  });

  test("XLSX 新建工作簿失败也落 importError", async () => {
    const { flags, store } = setup();
    flags.failWrite = true;
    const sheet: ParsedXlsxSheet = {
      name: "成员",
      status: "ready",
      issue: null,
      fields: [{ key: "field_1", label: "姓名", sourceIndex: 0, fieldType: "text" }],
      rows: [["张三"]],
      previewRows: [["张三"]],
    };

    const result = await store.importXlsxWorkbook({ workbookName: "成员", sheets: [sheet] });

    expect(result).toBeNull();
    expect(store.importError).toBe(PERMISSION_MESSAGE);
    expect(store.error).toBeNull();
  });
});
test("CSV recovers a lost COMMIT ACK by original workbook ID, without reissuing any write", async () => {
  const parsed = parseCsvImport("姓名\n张三\n李四", "合成.csv");
  const expected = "workbook:0000000000000001";
  let writes = 0;
  let commitVisible = false;
  let captured: CsvImportCheck | undefined;
  const readIds: string[] = [];
  const original = {
    status: "connected",
    async query(sql: string, bindings?: Record<string, unknown>) {
      if (/BEGIN TRANSACTION/.test(sql)) {
        writes++;
        expect(sql).toContain("CREATE " + expected);
        throw new CallTerminatedError();
      }
      if (sql === "SELECT * FROM $wb") {
        readIds.push(String(bindings?.wb));
        return commitVisible ? [{ id: expected, name: parsed.workbookName }] : [];
      }
      return [];
    },
  } as unknown as SurrealConn;
  const other = {
    status: "connected", query: () => { throw new Error("different-scope-read"); },
  } as unknown as SurrealConn;
  let active = original;
  const keys = [...KEYS];
  const store = createWorkbooksStore({
    getConn: () => active,
    generateKey: () => keys.shift()!,
    importReadbackDelays: [0],
  });
  const input = { ...parsed, sheetLabel: "合成", onChecking: (check: CsvImportCheck) => { captured = check; } };
  expect(await store.importCsvWorkbook(input)).toBeNull();
  expect(writes).toBe(1);
  expect(readIds).toEqual([expected]);
  expect(store.importError).toContain("尚未确认");
  // Reopening the wizard without changing connection still only checks the original, even for different input.
  expect(await store.importCsvWorkbook({ ...input, workbookName: "不应写入" })).toBeNull();
  expect(writes).toBe(1);
  expect(captured).toBeDefined();

  active = other;
  expect(await captured!()).toBeNull();
  expect(readIds).toEqual([expected, expected]);
  active = original;
  commitVisible = true;
  const result = await captured!();
  expect(result?.importedCount).toBe(2);
  expect(String(result?.workbook.id)).toBe(expected);
  expect(readIds).toEqual([expected, expected, expected]);
  expect(writes).toBe(1);
  expect(store.workbooks).toHaveLength(1);
  expect(store.importError).toBeNull();
});

test("CSV refresh restores an opaque marker only in the same subject and workspace", async () => {
  const slots = new Map<string, string>();
  const storage = {
    getItem: (key: string) => slots.get(key) ?? null,
    setItem: (key: string, value: string) => slots.set(key, value),
    removeItem: (key: string) => slots.delete(key),
  } as Storage;
  const expected = "workbook:0000000000000001";
  const parsed = parseCsvImport("姓名\n合成数据", "合成文件.csv");
  const input = { ...parsed, sheetLabel: "合成字段" };
  let writes = 0;
  let visible = false;
  function fresh(scope: string, subject = "synthetic") {
    const keys = [...KEYS];
    const conn = {
      status: "connected",
      async query(sql: string, bindings?: Record<string, unknown>) {
        if (/BEGIN TRANSACTION/.test(sql)) {
          expect(storage.getItem('sck.pending-csv:' + JSON.stringify([subject, scope]))).toContain(expected);
          writes++;
          throw new CallTerminatedError();
        }
        if (sql === "SELECT * FROM $wb" && visible && String(bindings?.wb) === expected) {
          return [{ id: expected, name: "已提交的原工作簿" }];
        }
        return [];
      },
    } as unknown as SurrealConn;
    return createWorkbooksStore({
      getConn: () => conn, generateKey: () => keys.shift()!,
      importReadbackDelays: [0],
      csvCommitStore: () => csvCommitStore(storage, subject, scope),
    });
  }
  const original = fresh("ws_a");
  expect(await original.importCsvWorkbook(input)).toBeNull();
  expect(writes).toBe(1);
  const marker = csvCommitStore(storage, "synthetic", "ws_a").read();
  expect(marker).toEqual({ workbookId: expected, importedCount: 1, skippedCount: 0, fieldCount: 1 });
  expect(JSON.stringify(marker)).not.toContain("合成");
  expect(csvCommitStore(storage, "synthetic", "ws_b").read()).toBeNull();
  expect(csvCommitStore(storage, "other", "ws_a").read()).toBeNull();

  const restored = fresh("ws_a");
  expect(await restored.importCsvWorkbook(input)).toBeNull();
  expect(writes).toBe(1);
  visible = true;
  const confirmed = await restored.importCsvWorkbook(input);
  expect(String(confirmed?.workbook.id)).toBe(expected);
  expect(confirmed?.importedCount).toBe(1);
  expect(confirmed?.fields).toEqual([]);
  expect(writes).toBe(1);
  expect(csvCommitStore(storage, "synthetic", "ws_a").read()).toBeNull();
});

test("CSV with lost ACK keeps LIVE muted through original-ID reconciliation", async () => {
  let muted = false;
  const parsed = parseCsvImport("号\n" + Array.from({ length: 16 }, (_, i) => String(i + 1)).join("\n"), "合成.csv");
  let writes = 0;
  const conn = {
    status: "connected",
    withBulkWrites: async (run: () => Promise<unknown>) => {
      muted = true;
      try { return await run(); } finally { muted = false; }
    },
    async query(sql: string, bindings?: Record<string, unknown>) {
      if (/BEGIN TRANSACTION/.test(sql)) {
        writes++;
        expect(muted).toBe(true);
        throw new CallTerminatedError();
      }
      if (sql === "SELECT * FROM $wb") {
        expect(muted).toBe(true);
        return [{ id: String(bindings?.wb), name: "原工作簿" }];
      }
      return [];
    },
  } as unknown as SurrealConn;
  const store = createWorkbooksStore({ getConn: () => conn, importReadbackDelays: [0] });
  expect((await store.importCsvWorkbook({ ...parsed, sheetLabel: "合成" }))?.importedCount).toBe(16);
  expect(muted).toBe(false);
  expect(writes).toBe(1);
});
