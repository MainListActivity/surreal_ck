import { afterEach, describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";
import { DateTime, StringRecordId, Surreal } from "surrealdb";
import { readFile } from "node:fs/promises";
import { validateGridFieldValue } from "@surreal-ck/shared/field-schema";
import {
  deleteDashboardPage,
  listDashboardPages,
  loadDashboardPage,
  saveDashboardPageWidgets,
} from "./dashboard-data";
import { runDashboardWidgetQuery } from "./dashboard-query";
import { parseCsvImport } from "./csv-import";
import { parseXlsxImport } from "./xlsx-import";
import { buildSelect } from "./workbook-data";
import { buildSheetCsv } from "./workbook-csv-export";
import { CALENDAR_DATE_FORMAT, DEFAULT_DATE_FORMAT, CALENDAR_DATE_REVIEW } from "@surreal-ck/shared/date-format";
import { createEditorStore } from "./editor-store";
import { createMissingArchiveSheets } from "./meeting/roster-archive";
import { searchReferenceCandidates } from "./reference-cache";
import { createBrowserConn, type SurrealConn } from "./surreal";
import { buildCreateWorkbookTransaction, createWorkbooksStore } from "./workbooks";

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

async function setupDatabase(): Promise<{ conn: SurrealConn; inspector: Surreal }> {
  const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
  const namespace = process.env.LOCAL_SURREAL_NS ?? "main";
  const database = `template_instantiation_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const authentication = {
    username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
    password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
  };

  const inspector = new Surreal();
  opened.push(inspector);
  await inspector.connect(url, { authentication, namespace, database });
  if (!/^[A-Za-z0-9_]+$/.test(namespace)) throw new Error("invalid fixture namespace");
  await inspector.query(`DEFINE NAMESPACE IF NOT EXISTS \`${namespace}\`; DEFINE DATABASE \`${database}\`;`).collect();
  await inspector.query(`
    DEFINE TABLE workbook_template SCHEMAFULL;
    DEFINE FIELD key ON TABLE workbook_template TYPE string;

    DEFINE TABLE workbook SCHEMAFULL;
    DEFINE FIELD name ON TABLE workbook TYPE string;
    DEFINE FIELD template ON TABLE workbook TYPE option<record<workbook_template>>;
    DEFINE FIELD last_opened_sheet ON TABLE workbook TYPE option<record<sheet>>;
    DEFINE FIELD created_at ON TABLE workbook TYPE datetime VALUE time::now() READONLY;
    DEFINE FIELD updated_at ON TABLE workbook TYPE datetime VALUE time::now();

    DEFINE TABLE sheet SCHEMAFULL;
    DEFINE FIELD workbook ON TABLE sheet TYPE record<workbook>;
    DEFINE FIELD label ON TABLE sheet TYPE string;
    DEFINE FIELD table_name ON TABLE sheet TYPE string;
    DEFINE FIELD column_defs ON TABLE sheet TYPE any DEFAULT [];
    DEFINE FIELD template_sheet_key ON TABLE sheet TYPE option<string>;
    DEFINE FIELD created_at ON TABLE sheet TYPE datetime VALUE time::now() READONLY;
    DEFINE FIELD updated_at ON TABLE sheet TYPE datetime VALUE time::now();
    DEFINE INDEX sheet_table_name_unique ON TABLE sheet COLUMNS table_name UNIQUE;

    DEFINE TABLE dashboard_page SCHEMAFULL;
    DEFINE FIELD workbook ON TABLE dashboard_page TYPE option<record<workbook>>;
    DEFINE FIELD title ON TABLE dashboard_page TYPE string;
    DEFINE FIELD slug ON TABLE dashboard_page TYPE string;
    DEFINE FIELD description ON TABLE dashboard_page TYPE option<string>;
    DEFINE FIELD widgets ON TABLE dashboard_page TYPE any DEFAULT [];
    DEFINE FIELD created_at ON TABLE dashboard_page TYPE datetime VALUE time::now() READONLY;
    DEFINE FIELD updated_at ON TABLE dashboard_page TYPE datetime VALUE time::now();
    DEFINE INDEX dashboard_page_slug_unique ON TABLE dashboard_page COLUMNS workbook, slug UNIQUE;

    DEFINE TABLE activity_event SCHEMALESS;
    CREATE workbook_template:items CONTENT { key: "items" };
  `).collect();
  // The generated entity activity uses the 119 workbook lifecycle functions.
  // This deliberately small fixture has no full workspace catalog; install the
  // actual migration's function definitions rather than replacing them with mocks.
  const lifecycleMigration = await Bun.file(new URL(
    "../../../shared/sql/workspace-template/119-workbook-entity-lifecycle.surql",
    import.meta.url,
  )).text();
  const activityFieldStart = lifecycleMigration.indexOf("DEFINE FIELD OVERWRITE verb ON TABLE activity_event");
  if (activityFieldStart < 0) throw new Error("workbook lifecycle migration function section not found");
  await inspector.query(lifecycleMigration.slice(0, activityFieldStart)).collect();

  const browser = new Surreal();
  opened.push(browser);
  const conn = createBrowserConn(browser as never);
  await conn.connect(url, { authentication, namespace, database });
  return { conn, inspector };
}

describe("OIP-02 多数据表模板实例化", () => {
  localSurrealTest("归档建表从数字开头的随机键生成可直接绑定的记录 ID", async () => {
    const { conn, inspector } = await setupDatabase();
    await inspector.query("CREATE workbook:archive SET name = '会议归档';").collect();
    const keys = ["1001a", "2002b", "3003c"];
    const created = await createMissingArchiveSheets(conn, "workbook:archive", [], "sheet:roster",
      { generateKey: () => keys.shift()! });
    expect(created).toMatchObject({
      attendanceSheet: "sheet:arch_1001a", voteSheet: "sheet:arch_2002b", ballotSheet: "sheet:arch_3003c",
      createdCount: 3, reusedCount: 0,
    });
    const ids = [created.attendanceSheet, created.voteSheet, created.ballotSheet];
    const rows = await conn.query<{ id: unknown; table_name: string }>(
      "SELECT id, table_name FROM $ids ORDER BY id;", { ids: ids.map((id) => new StringRecordId(id)) },
    );
    expect(rows.map((row) => [String(row.id), row.table_name])).toEqual([
      [ids[0]!, "mtg_arch_1001a"], [ids[1]!, "mtg_arch_2002b"], [ids[2]!, "mtg_arch_3003c"],
    ]);
  });

  localSurrealTest("固定 FOR 样例/回执保持顺序 upsert、NONE、空批次和事务回滚", async () => {
    const { inspector } = await setupDatabase();
    await inspector.query('DEFINE FUNCTION fn::current_user() { RETURN user:fixture; };').collect();
    await inspector.query(await readFile(new URL("../../../shared/sql/workspace-template/023-import-batch-recovery.surql", import.meta.url), "utf8")).collect();
    await inspector.query(await readFile(new URL("../../../shared/sql/workspace-template/024-import-batch-undo.surql", import.meta.url), "utf8")).collect();
    await inspector.query(`CREATE import_batch:b CONTENT {
      file_name: "fixture.xlsx", file_digest: "fixture", mapping_version: "v1", mode: "new_workbook", status: "processing"
    };`).collect();
    const transaction = buildCreateWorkbookTransaction("导入", {
      legacyRecordQuota: false,
      sheets: [{ key: "items", label: "事项", columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [{ key: "a", values: { name: "甲" } }, { key: "b", values: { name: "乙" } }],
      }],
      importBatch: { id: "import_batch:b", receipts: [
        { sheetKey: "items", sheetName: "事项", rowNumber: 2, status: "success", sampleKey: "a" },
        { sheetKey: "items", sheetName: "事项", rowNumber: 2, status: "rejected", field: "name", reason: "重放拒绝" },
        { sheetKey: "items", sheetName: "事项", rowNumber: 3, status: "success", sampleKey: "b", sourceCells: ["乙"] },
      ] },
    });
    await inspector.query(transaction.sql, transaction.bindings).collect();
    const [receipts] = await inspector.query<[Array<Record<string, unknown>>]>("SELECT * FROM import_batch_row ORDER BY source_row_number;");
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ status: "rejected", field: "name", reason: "重放拒绝" });
    expect(receipts[0]!.target_record).toBeUndefined();
    expect(receipts[0]!.target_updated_at).toBeUndefined();
    expect(receipts[1]!.target_updated_at).toBeDefined();
    expect(receipts[1]!.source_cells).toEqual(["乙"]);
    const samples = transaction.bindings.sampleRecords as Array<{ target: unknown }>;
    const [linked] = await inspector.query<[boolean]>("RETURN $actual = $expected;", {
      actual: receipts[1]!.target_record, expected: samples[1]!.target,
    });
    expect(linked).toBe(true);
    for (const sample of samples) {
      const [rows] = await inspector.query<[unknown[]]>("SELECT * FROM $target;", { target: sample.target });
      expect(rows).toHaveLength(1);
    }
    const empty = buildCreateWorkbookTransaction("空", { legacyRecordQuota: false });
    await inspector.query(empty.sql, empty.bindings).collect();
    const bad = buildCreateWorkbookTransaction("拒绝", { legacyRecordQuota: false,
      sheets: [{ label: "错误", columns: [{ key: "reviewed", label: "审核", fieldType: "checkbox" }],
        sampleRecords: [{ key: "invalid", values: { reviewed: true } }],
      }],
    });
    (bad.bindings.sampleRecords as Array<{ content: Record<string, unknown> }>)[0]!.content.reviewed = "not-a-bool";
    await expect(inspector.query(bad.sql, bad.bindings).collect()).rejects.toThrow();
    const [missing] = await inspector.query<[unknown[]]>("SELECT * FROM $target;", { target: new StringRecordId(bad.workbookId) });
    expect(missing).toHaveLength(0);
  });

  localSurrealTest("双数据表创建后编辑器可见、可切换并能分别读写记录", async () => {
    const { conn } = await setupDatabase();
    const workbooks = createWorkbooksStore({ getConn: () => conn });

    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      defaultName: "设备巡检台账",
      sheets: [
        {
          label: "负责人表",
          columns: [{ key: "owner_name", label: "负责人姓名", fieldType: "text", required: true }],
        },
        {
          label: "证据材料表",
          columns: [{ key: "material_name", label: "材料名称", fieldType: "text", required: true }],
        },
      ],
    });
    expect(workbook).not.toBeNull();

    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    expect(editor.sheets.map((sheet) => sheet.label)).toEqual(["负责人表", "证据材料表"]);
    expect(await editor.saveRows([{ values: { owner_name: "甲公司" } }])).toBe(true);
    await editor.reloadRows();
    expect(editor.rows[0]?.values.owner_name).toBe("甲公司");

    await editor.switchSheet(editor.sheets[1]!.id);
    expect(editor.columns.map((column) => column.key)).toEqual(["material_name"]);
    expect(await editor.saveRows([{ values: { material_name: "设备档案" } }])).toBe(true);
    await editor.reloadRows();
    expect(editor.rows[0]?.values.material_name).toBe("设备档案");
    editor.reset();
  }, 15_000);

  localSurrealTest("第二条数据表元数据创建失败时回滚工作簿、首表元数据和全部实体表", async () => {
    const { conn, inspector } = await setupDatabase();
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    await inspector.query(`
      CREATE sheet:3333333333333333 CONTENT {
        workbook: workbook:placeholder,
        label: "预占记录",
        table_name: "reserved",
        column_defs: [],
      };
    `).collect();
    const workbooks = createWorkbooksStore({
      getConn: () => conn,
      generateKey: () => keys.shift()!,
    });

    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        { label: "负责人表", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
        { label: "证据材料表", columns: [{ key: "title", label: "材料", fieldType: "text" }] },
      ],
    });

    expect(workbook).toBeNull();
    const records = await inspector.query<[
      Array<Record<string, unknown>>,
      Array<Record<string, unknown>>,
    ]>(`
      SELECT * FROM workbook:1111111111111111;
      SELECT * FROM sheet:2222222222222222;
    `).collect();
    expect(records[0]).toEqual([]);
    expect(records[1]).toEqual([]);
    const databaseInfo = await inspector.query<[Array<{ tables: Record<string, string> }>]>(
      "RETURN (INFO FOR DB).tables",
    ).collect();
    expect(JSON.stringify(databaseInfo)).not.toContain("ent_1111111111111111_2222222222222222");
    expect(JSON.stringify(databaseInfo)).not.toContain("ent_1111111111111111_3333333333333333");
  }, 15_000);

  localSurrealTest("旧单数据表模板仍创建 _main 实体表并可由编辑器读写", async () => {
    const { conn } = await setupDatabase();
    const workbooks = createWorkbooksStore({ getConn: () => conn });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      columns: [{ key: "name", label: "名称", fieldType: "text", required: true }],
    });
    expect(workbook).not.toBeNull();

    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    expect(editor.sheets).toHaveLength(1);
    expect(editor.sheets[0]!.tableName).toMatch(/^ent_[0-9a-f]+_main$/);
    expect(await editor.saveRows([{ values: { name: "回归记录" } }])).toBe(true);
    await editor.reloadRows();
    expect(editor.rows[0]?.values.name).toBe("回归记录");
    editor.reset();
  }, 15_000);
});

describe("OIP-03 模板内跨数据表引用", () => {
  localSurrealTest("引用选择器读取目标表记录并由编辑器写入正确的 RecordId", async () => {
    const { conn } = await setupDatabase();
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const workbooks = createWorkbooksStore({
      getConn: () => conn,
      generateKey: () => keys.shift()!,
    });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        {
          key: "owners",
          label: "负责人表",
          columns: [{ key: "name", label: "名称", fieldType: "text", required: true }],
        },
        {
          key: "materials",
          label: "证据材料表",
          columns: [
            { key: "title", label: "材料名称", fieldType: "text", required: true },
            {
              key: "owner",
              label: "关联负责人",
              fieldType: "reference",
              referenceSheetKey: "owners",
            },
          ],
        },
      ],
    });
    expect(workbook).not.toBeNull();

    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    expect(await editor.saveRows([{ values: { name: "甲公司" } }])).toBe(true);
    await editor.reloadRows();
    const ownerId = editor.rows[0]!.id;
    const ownerTable = editor.sheets.find((sheet) => sheet.id === editor.activeSheetId)!.tableName;

    const candidates = await searchReferenceCandidates(conn, ownerTable, {
      query: "甲公司",
      displayKey: "name",
    });
    expect(candidates.map((candidate) => candidate.id)).toContain(ownerId);

    await editor.switchSheet(editor.sheets[1]!.id);
    const referenceColumn = editor.columns.find((column) => column.key === "owner");
    expect(referenceColumn?.referenceTable).toBe(ownerTable);
    expect(referenceColumn?.referenceSheetId).toBe(editor.sheets[0]!.id);
    expect(await editor.saveRows([{ values: { title: "设备档案", owner: ownerId } }])).toBe(true);
    await editor.reloadRows();
    expect(editor.rows[0]?.values.owner).toBe(ownerId);
    editor.reset();
  }, 15_000);

  localSurrealTest("同一模板的两个实例拥有隔离的引用目标并拒绝跨实例 RecordId", async () => {
    const { conn } = await setupDatabase();
    const keys = [
      "1111111111111111", "2222222222222222", "3333333333333333",
      "4444444444444444", "5555555555555555", "6666666666666666",
    ];
    const workbooks = createWorkbooksStore({
      getConn: () => conn,
      generateKey: () => keys.shift()!,
    });
    const template = {
      id: "workbook_template:items",
      sheets: [
        {
          key: "owners",
          label: "负责人表",
          columns: [{ key: "name", label: "名称", fieldType: "text", required: true }],
        },
        {
          key: "materials",
          label: "证据材料表",
          columns: [{
            key: "owner",
            label: "关联负责人",
            fieldType: "reference",
            referenceSheetKey: "owners",
          }],
        },
      ],
    };
    const first = await workbooks.createFromTemplate(template, "实例一");
    const second = await workbooks.createFromTemplate(template, "实例二");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const firstEditor = createEditorStore({ getConn: () => conn });
    await firstEditor.loadWorkbook(first!.id);
    expect(await firstEditor.saveRows([{ values: { name: "甲公司" } }])).toBe(true);
    await firstEditor.reloadRows();
    const firstCreditorId = firstEditor.rows[0]!.id;
    await firstEditor.switchSheet(firstEditor.sheets[1]!.id);
    const firstTarget = firstEditor.columns.find((column) => column.key === "owner")?.referenceTable;

    const secondEditor = createEditorStore({ getConn: () => conn });
    await secondEditor.loadWorkbook(second!.id);
    const secondCreditorTable = secondEditor.sheets.find((sheet) => sheet.id === secondEditor.activeSheetId)!.tableName;
    await secondEditor.switchSheet(secondEditor.sheets[1]!.id);
    const secondReference = secondEditor.columns.find((column) => column.key === "owner");

    expect(firstTarget).not.toBe(secondReference?.referenceTable);
    expect(secondReference?.referenceTable).toBe(secondCreditorTable);
    expect(secondReference?.referenceSheetId).toBe(secondEditor.sheets[0]!.id);
    expect(await secondEditor.saveRows([{ values: { owner: firstCreditorId } }])).toBe(false);
    expect(secondEditor.saveError).toBe("记录未通过字段校验");
    expect(validateGridFieldValue(firstCreditorId, secondReference!).join(";")).toContain(`引用值必须属于 ${secondCreditorTable}`);
    await secondEditor.reloadRows();
    expect(secondEditor.rows).toEqual([]);

    firstEditor.reset();
    secondEditor.reset();
  }, 15_000);
});

describe("OIP-04 模板样例数据可选实例化", () => {
  localSurrealTest("包含样例时编辑器读到样例记录，跨表引用指向同一实例内记录", async () => {
    const { conn } = await setupDatabase();
    const keys = [
      "1111111111111111",
      "2222222222222222",
      "3333333333333333",
      "4444444444444444",
      "5555555555555555",
    ];
    const workbooks = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        {
          key: "owners",
          label: "负责人表",
          columns: [{ key: "name", label: "名称", fieldType: "text", required: true }],
          sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
        },
        {
          key: "materials",
          label: "证据材料表",
          columns: [
            { key: "title", label: "材料", fieldType: "text", required: true },
            {
              key: "owner",
              label: "关联负责人",
              fieldType: "reference",
              referenceSheetKey: "owners",
            },
          ],
          sampleRecords: [{
            key: "material-a",
            values: {
              title: "设备档案",
              owner: { sheetKey: "owners", recordKey: "owner-a" },
            },
          }],
        },
      ],
    });
    expect(workbook).not.toBeNull();

    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    expect(editor.rows.map((row) => row.values.name)).toEqual(["甲公司"]);
    const ownerId = editor.rows[0]!.id;
    await editor.switchSheet(editor.sheets[1]!.id);
    expect(editor.rows).toHaveLength(1);
    expect(editor.rows[0]!.values).toEqual(expect.objectContaining({
      title: "设备档案",
      owner: ownerId,
    }));
    editor.reset();
  }, 15_000);

  localSurrealTest("创建空台账时保留全部数据表结构且没有业务记录", async () => {
    const { conn } = await setupDatabase();
    const workbooks = createWorkbooksStore({ getConn: () => conn });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        {
          key: "owners",
          label: "负责人表",
          columns: [{ key: "name", label: "名称", fieldType: "text" }],
          sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
        },
        {
          key: "materials",
          label: "证据材料表",
          columns: [{ key: "title", label: "材料", fieldType: "text" }],
          sampleRecords: [{ key: "material-a", values: { title: "设备档案" } }],
        },
      ],
    }, undefined, { includeSampleData: false });
    expect(workbook).not.toBeNull();

    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    expect(editor.sheets.map((sheet) => sheet.label)).toEqual(["负责人表", "证据材料表"]);
    expect(editor.rows).toEqual([]);
    await editor.switchSheet(editor.sheets[1]!.id);
    expect(editor.rows).toEqual([]);
    editor.reset();
  }, 15_000);

  localSurrealTest("样例类型错误时结构与业务数据在同一事务中整体回滚", async () => {
    const { conn, inspector } = await setupDatabase();
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const invalidSampleConn: SurrealConn = { ...conn, query<T = unknown>(sql: string, bindings?: Record<string, unknown>) {
      const samples = bindings?.sampleRecords as Array<{ content: Record<string, unknown> }> | undefined;
      if (samples?.[0]) samples[0].content.reviewed = "错误值";
      return conn.query<T>(sql, bindings);
    } };
    const workbooks = createWorkbooksStore({ getConn: () => invalidSampleConn, generateKey: () => keys.shift()! });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "reviewed", label: "已审核", fieldType: "checkbox" }],
        sampleRecords: [{ key: "owner-a", values: { reviewed: false } }],
      }],
    });

    expect(workbook).toBeNull();
    expect(workbooks.error).toContain("模板样例数据不符合字段定义，工作簿未创建");
    const records = await inspector.query<[
      Array<Record<string, unknown>>,
      Array<Record<string, unknown>>,
    ]>(`
      SELECT * FROM workbook:1111111111111111;
      SELECT * FROM sheet:2222222222222222;
    `).collect();
    expect(records[0]).toEqual([]);
    expect(records[1]).toEqual([]);
    const databaseInfo = await inspector.query<[Array<{ tables: Record<string, string> }>]>(
      "RETURN (INFO FOR DB).tables",
    ).collect();
    expect(JSON.stringify(databaseInfo)).not.toContain("ent_1111111111111111_main");
  }, 15_000);

  localSurrealTest("同一模板重复实例化时样例记录拥有不同 RecordId", async () => {
    const { conn } = await setupDatabase();
    const keys = [
      "1111111111111111", "2222222222222222", "3333333333333333",
      "4444444444444444", "5555555555555555", "6666666666666666",
    ];
    const workbooks = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });
    const template = {
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
      }],
    };
    const first = await workbooks.createFromTemplate(template, "实例一");
    const second = await workbooks.createFromTemplate(template, "实例二");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const firstEditor = createEditorStore({ getConn: () => conn });
    await firstEditor.loadWorkbook(first!.id);
    const firstRecordId = firstEditor.rows[0]!.id;
    const secondEditor = createEditorStore({ getConn: () => conn });
    await secondEditor.loadWorkbook(second!.id);
    expect(secondEditor.rows[0]!.id).not.toBe(firstRecordId);
    expect(secondEditor.rows[0]!.values.name).toBe("甲公司");
    firstEditor.reset();
    secondEditor.reset();
  }, 15_000);
});

describe("OIP-05 模板默认仪表盘实例化", () => {
  localSurrealTest("两个模板实例各自映射真实实体表，聚合随数据变化且默认组件可编辑删除", async () => {
    const { conn } = await setupDatabase();
    const keys = [
      "1111111111111111", "2222222222222222", "3333333333333333", "4444444444444444", "5555555555555555",
      "6666666666666666", "7777777777777777", "8888888888888888", "9999999999999999", "aaaaaaaaaaaaaaaa",
    ];
    const workbooks = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });
    const template = {
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [
          { key: "claim_amount", label: "登记金额", fieldType: "number" as const },
          { key: "claim_type", label: "事项类型", fieldType: "text" as const },
        ],
        sampleRecords: [
          { key: "claim-a", values: { claim_amount: 100, claim_type: "普通事项" } },
          { key: "claim-b", values: { claim_amount: 250, claim_type: "复核事项" } },
        ],
      }],
      defaultDashboard: {
        title: "事项审核概览",
        slug: "claims-overview",
        widgets: [{
          id: "total-claims",
          title: "总登记金额",
          viewType: "kpi" as const,
          spec: {
            sourceTables: ["owners"],
            baseTable: "owners",
            metric: { op: "sum" as const, field: "claim_amount" },
          },
          grid: { x: 0, y: 0, w: 6, h: 1 },
        }, {
          id: "claims-by-type",
          title: "事项类型分布",
          viewType: "bar" as const,
          spec: {
            sourceTables: ["owners"],
            baseTable: "owners",
            metric: { op: "count" as const },
            dimensions: [{ field: "claim_type" }],
          },
          grid: { x: 0, y: 1, w: 6, h: 2 },
        }, {
          id: "largest-claims",
          title: "事项列表",
          viewType: "table" as const,
          spec: {
            sourceTables: ["owners"],
            baseTable: "owners",
            metric: { op: "count" as const },
            sort: { field: "claim_amount", direction: "desc" as const },
            limit: 5,
          },
          grid: { x: 6, y: 1, w: 6, h: 2 },
          display: {
            columns: [
              { key: "claim_type", label: "事项类型" },
              { key: "claim_amount", label: "登记金额" },
            ],
          },
        }],
      },
    };

    const first = await workbooks.createFromTemplate(template, "实例一");
    const second = await workbooks.createFromTemplate(template, "实例二");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    const firstPages = await listDashboardPages(conn, { workbookId: first!.id });
    const secondPages = await listDashboardPages(conn, { workbookId: second!.id });
    expect(firstPages).toHaveLength(1);
    expect(secondPages).toHaveLength(1);

    const firstPage = await loadDashboardPage(conn, firstPages[0]!.id);
    const secondPage = await loadDashboardPage(conn, secondPages[0]!.id);
    const firstWidget = firstPage!.widgets[0]!;
    const secondWidget = secondPage!.widgets[0]!;
    const barWidget = firstPage!.widgets[1]!;
    const tableWidget = firstPage!.widgets[2]!;
    expect(firstWidget.spec.baseTable).toBe("ent_1111111111111111_main");
    expect(secondWidget.spec.baseTable).toBe("ent_6666666666666666_main");
    expect(firstWidget.spec.baseTable).not.toBe(secondWidget.spec.baseTable);
    expect(await runDashboardWidgetQuery(conn, firstWidget)).toEqual(expect.objectContaining({
      result: expect.objectContaining({ value: 350 }),
    }));
    expect(await runDashboardWidgetQuery(conn, secondWidget)).toEqual(expect.objectContaining({
      result: expect.objectContaining({ value: 350 }),
    }));
    expect(await runDashboardWidgetQuery(conn, barWidget)).toEqual(expect.objectContaining({
      result: expect.objectContaining({
        rows: expect.arrayContaining([
          expect.objectContaining({ key: "普通事项", value: 1 }),
          expect.objectContaining({ key: "复核事项", value: 1 }),
        ]),
      }),
    }));
    expect(await runDashboardWidgetQuery(conn, tableWidget)).toEqual(expect.objectContaining({
      result: {
        columns: [
          { key: "claim_type", label: "事项类型" },
          { key: "claim_amount", label: "登记金额" },
        ],
        rows: [
          expect.objectContaining({ claim_type: "复核事项", claim_amount: 250 }),
          expect.objectContaining({ claim_type: "普通事项", claim_amount: 100 }),
        ],
      },
    }));

    await conn.createRecord(firstWidget.spec.baseTable, { claim_amount: 50 });
    expect(await runDashboardWidgetQuery(conn, firstWidget)).toEqual(expect.objectContaining({
      result: expect.objectContaining({ value: 400 }),
    }));
    expect(await runDashboardWidgetQuery(conn, secondWidget)).toEqual(expect.objectContaining({
      result: expect.objectContaining({ value: 350 }),
    }));

    const relaid = { ...firstWidget, grid: { x: 6, y: 2, w: 6, h: 1 } };
    expect((await saveDashboardPageWidgets(conn, firstPage!.id, [relaid, barWidget, tableWidget])).ok).toBe(true);
    expect((await loadDashboardPage(conn, firstPage!.id))?.widgets[0]?.grid).toEqual(relaid.grid);
    expect(await deleteDashboardPage(conn, firstPage!.id)).toEqual({ ok: true });
    expect(await listDashboardPages(conn, { workbookId: first!.id })).toEqual([]);
  }, 15_000);

  localSurrealTest("仪表盘引用不存在的数据表 key 时整体拒绝且不留下工作簿", async () => {
    const { conn, inspector } = await setupDatabase();
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const workbooks = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });
    const workbook = await workbooks.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "claim_amount", label: "登记金额", fieldType: "number" }],
      }],
      defaultDashboard: {
        title: "错误仪表盘",
        slug: "broken-dashboard",
        widgets: [{
          id: "missing-source",
          title: "错误来源",
          viewType: "kpi",
          spec: {
            sourceTables: ["missing-sheet"],
            baseTable: "missing-sheet",
            metric: { op: "count" },
          },
          grid: { x: 0, y: 0, w: 6, h: 1 },
        }],
      },
    });

    expect(workbook).toBeNull();
    expect(workbooks.error).toContain("默认仪表盘引用的数据表不存在：missing-sheet");
    const [workbookRows, dashboardRows] = await inspector.query<[
      Array<Record<string, unknown>>,
      Array<Record<string, unknown>>,
    ]>(`
      SELECT * FROM workbook:1111111111111111;
      SELECT * FROM dashboard_page;
    `).collect();
    expect(workbookRows).toEqual([]);
    expect(dashboardRows).toEqual([]);
  }, 15_000);
});

describe("日历日真实 fork", () => {
  localSurrealTest("实际导入、日期边界筛选排序、按日周月年汇总及导出", async () => {
    const { conn } = await setupDatabase();
    const parsed = parseCsvImport([
      "日期,时刻,金额",
      "2026-03-08,2026-03-08T00:00:00Z,1",
      "2026-03-09,2026-03-09T00:00:00Z,2",
      "2026-11-01,2026-11-01T00:00:00Z,4",
      "2026-12-31,2026-12-31T12:34:56Z,8",
      "2027-01-01,2027-01-01T00:00:00Z,16",
    ].join("\n"), "calendar.csv");
    const result = await createWorkbooksStore({ getConn: () => conn }).importCsvWorkbook({
      workbookName: "日期合成夹具", sheetLabel: "日历", fields: parsed.fields, rows: parsed.rows,
    });
    expect(result).toMatchObject({ importedCount: 5, skippedCount: 0 });
    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(result!.workbook.id);
    const sheet = editor.sheets[0]!;
    expect(sheet.columns[0]!.dateFormat).toBe(CALENDAR_DATE_FORMAT);
    expect(sheet.columns[1]!.dateFormat).toBe(DEFAULT_DATE_FORMAT);
    expect(editor.rows.map((row) => String(row.values.field_1)).sort()).toEqual([
      "2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z", "2026-11-01T00:00:00.000Z",
      "2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z",
    ]);
    // Two historical nonzero values stay exact and belong only to the review group.
    await conn.createRecord(sheet.tableName, {
      field_1: new DateTime("2026-12-31T23:30:00Z"),
      field_2: new DateTime("2026-12-31T23:30:00Z"),
      field_3: 32,
    });
    await conn.createRecord(sheet.tableName, {
      field_1: new DateTime("2026-12-31T00:00:00.000000001Z"),
      field_2: new DateTime("2026-12-31T00:00:00.000000001Z"),
      field_3: 64,
    });
    await conn.createRecord(sheet.tableName, { field_3: 128 });
    const cases = [
      ["eq", "2026-12-31", [8]],
      ["neq", "2026-12-31", [1, 2, 4, 16]],
      ["gt", "2026-12-31", [16]],
      ["gte", "2026-12-31", [8, 16]],
      ["lt", "2026-12-31", [1, 2, 4]],
      ["lte", "2026-12-31", [1, 2, 4, 8]],
      ["in", ["2026-03-08", "2026-12-31"], [1, 8]],
      ["eq", CALENDAR_DATE_REVIEW, [64, 32]],
      ["neq", CALENDAR_DATE_REVIEW, [1, 2, 4, 8, 16]],
      ["in", ["2026-12-31", CALENDAR_DATE_REVIEW], [8, 64, 32]],
      ["eq", "2026-12-31T23:30:00Z", []],
      ["is_null", undefined, [128]],
      ["is_not_null", undefined, [1, 2, 4, 8, 16, 64, 32]],
    ] as const;
    for (const [op, value, amounts] of cases) {
      const built = buildSelect(sheet.tableName, {
        filters: [{ key: "field_1", op, value }],
        sorts: [{ key: "field_1", direction: "asc" }],
      }, sheet.columns, { limit: 100, start: 0 });
      const rows = await conn.query<Record<string, unknown>>(built.sql, built.bindings);
      expect(rows.map((row) => row.field_3)).toEqual([...amounts]);
    }
    for (const [direction, expected] of [
      ["asc", [1, 2, 4, 8, 16, 64, 32, 128]],
      ["desc", [16, 8, 4, 2, 1, 32, 64, 128]],
    ] as const) {
      const built = buildSelect(sheet.tableName, { sorts: [{ key: "field_1", direction }] }, sheet.columns, { limit: 100, start: 0 });
      const rows = await conn.query<Record<string, unknown>>(built.sql, built.bindings);
      expect(rows.map((row) => row.field_3)).toEqual([...expected]);
    }
    const groupCases = [
      ["day", [1, 2, 4, 8, 16, 96, 128]],
      ["week", [1, 2, 4, 24, 96, 128]],
      ["month", [3, 4, 8, 16, 96, 128]],
      ["year", [15, 16, 96, 128]],
    ] as const;
    for (const [bucket, amounts] of groupCases) {
      const grouped = await runDashboardWidgetQuery(conn, {
        sourceTables: [sheet.tableName], baseTable: sheet.tableName,
        metric: { op: "sum", field: "field_3" }, dimensions: [{ field: "field_1", bucket }],
      }, sheet.columns);
      expect(grouped.result).toMatchObject({ rows: amounts.map((y) => expect.objectContaining({ y })) });
      expect(grouped.result).toMatchObject({ rows: expect.arrayContaining([{ x: "待核对", y: 96 }, { x: "未分组", y: 128 }]) });
    }
    const category = await runDashboardWidgetQuery(conn, {
      sourceTables: [sheet.tableName], baseTable: sheet.tableName,
      metric: { op: "sum", field: "field_3" }, dimensions: [{ field: "field_1" }],
      filters: [{ field: "field_1", op: "eq", value: "2026-12-31" }],
    }, sheet.columns);
    expect(category.result).toMatchObject({ rows: [{ key: "2026-12-31", label: "2026-12-31", value: 8 }] });
    const pending = await runDashboardWidgetQuery(conn, {
      sourceTables: [sheet.tableName], baseTable: sheet.tableName,
      metric: { op: "sum", field: "field_3" }, dimensions: [{ field: "field_1" }],
      filters: [{ field: "field_1", op: "eq", value: CALENDAR_DATE_REVIEW }],
    }, sheet.columns);
    expect(pending.result).toMatchObject({ rows: [{ key: CALENDAR_DATE_REVIEW, label: "待核对", value: 96 }] });
    await editor.reloadRows();
    const csv = parseCsvImport(buildSheetCsv(editor.columns, editor.rows), "export.csv");
    expect(csv.rows.map((row) => row[0]).sort()).toEqual([
      "", "2026-03-08", "2026-03-09", "2026-11-01", "2026-12-31", "2027-01-01", "[待核对] 2026-12-31T00:00:00.000000001Z", "[待核对] 2026-12-31T23:30:00.000Z",
    ]);
    expect(String(editor.rows.find((row) => row.values.field_3 === 32)?.values.field_1))
      .toBe("2026-12-31T23:30:00.000Z");
    expect(String(editor.rows.find((row) => row.values.field_3 === 64)?.values.field_1))
      .toBe("2026-12-31T00:00:00.000000001Z");
    const excel = XLSX.utils.book_new();
    const serial = (Date.UTC(2026, 11, 25) - Date.UTC(1904, 0, 1)) / 86400000;
    const excelSheet = XLSX.utils.aoa_to_sheet([
      ["Excel日期", "Excel时刻"], [serial, serial + (12 * 3600 + 34 * 60 + 56) / 86400],
    ]);
    excelSheet.A2!.z = "yyyy-mm-dd";
    excelSheet.B2!.z = "yyyy-mm-dd hh:mm:ss";
    excel.Workbook = { WBProps: { date1904: true } };
    XLSX.utils.book_append_sheet(excel, excelSheet, "日历");
    const xlsxResult = await createWorkbooksStore({ getConn: () => conn }).importXlsxWorkbook({
      workbookName: "Excel 合成夹具", sheets: parseXlsxImport(XLSX.write(excel, { type: "array", bookType: "xlsx" }), "date.xlsx").sheets,
    });
    expect(xlsxResult?.sheets).toMatchObject([{ importedCount: 1, skippedCount: 0 }]);
    await editor.loadWorkbook(xlsxResult!.workbook.id);
    expect(editor.columns.map((column) => column.dateFormat)).toEqual([CALENDAR_DATE_FORMAT, DEFAULT_DATE_FORMAT]);
    expect(String(editor.rows[0]?.values.field_1)).toBe("2026-12-25T00:00:00.000Z");
    expect(new Date(String(editor.rows[0]?.values.field_2)).toISOString()).toBe(new Date(2026, 11, 25, 12, 34, 56).toISOString());
    const excelCsv = parseCsvImport(buildSheetCsv(editor.columns, editor.rows), "excel-export.csv");
    expect(excelCsv.rows).toEqual([["2026-12-25", "2026-12-25 12:34:56"]]);
    editor.reset();
  }, 15_000);
});


describe("日期显示格式预览真实 fork", () => {
  localSurrealTest("取消、变更冲突、确认仅改列格式，历史纳秒与业务记录和字段定义不变", async () => {
    const { conn, inspector } = await setupDatabase();
    const store = createWorkbooksStore({ getConn: () => conn });
    const workbook = await store.createFromTemplate({
      id: "workbook_template:items", defaultName: "格式合成夹具",
      sheets: [{ label: "日期", columns: [
        { key: "due", label: "到期时刻", fieldType: "date", dateFormat: DEFAULT_DATE_FORMAT },
        { key: "name", label: "名称", fieldType: "text" },
      ]}],
    });
    expect(workbook).not.toBeNull();
    const editor = createEditorStore({ getConn: () => conn });
    await editor.loadWorkbook(workbook!.id);
    const sheet = editor.sheets[0]!;
    await conn.createRecord(sheet.tableName, { due: new DateTime("2026-03-08T00:00:00Z"), name: "规范" });
    await conn.createRecord(sheet.tableName, { due: new DateTime("2026-12-24T16:00:00.000000001Z"), name: "待核对" });
    await conn.createRecord(sheet.tableName, { name: "空值" });
    const read = () => conn.query<Record<string, unknown>>("SELECT * FROM type::table($tb) ORDER BY id ASC", { tb: sheet.tableName });
    const defs = () => inspector.query(`INFO FOR TABLE ${sheet.tableName}`).collect();
    const initial = await read();
    const initialDefs = await defs();
    const preview = await editor.planCalendarFormat("due", CALENDAR_DATE_FORMAT);
    if (!preview) throw new Error("calendar preview failed: " + editor.saveError);
    expect(preview).toMatchObject({ total: 3, canonical: 1, review: 1, empty: 1 });
    expect(preview?.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      original: "2026-12-24T16:00:00.000000001Z", display: "2026-12-24T16:00:00.000000001Z", review: true,
    }), expect.objectContaining({ display: "2026-03-08", review: false })]));
    editor.clearCalendarFormatPreview();
    expect(await editor.confirmCalendarFormat(preview!.token)).toBe(false);
    expect(await read()).toEqual(initial);
    expect(await defs()).toEqual(initialDefs);
    expect(editor.columns[0]?.dateFormat).toBe(DEFAULT_DATE_FORMAT);
    const stale = await editor.planCalendarFormat("due", CALENDAR_DATE_FORMAT);
    await conn.updateRecord(String(initial.find((row) => row.name === "空值")!.id), { due: new DateTime("2026-11-01T00:00:00Z") });
    expect(await editor.confirmCalendarFormat(stale!.token)).toBe(false);
    expect(editor.columns[0]?.dateFormat).toBe(DEFAULT_DATE_FORMAT);
    const current = await read();
    const ready = await editor.planCalendarFormat("due", CALENDAR_DATE_FORMAT);
    expect(ready).toMatchObject({ total: 3, canonical: 2, review: 1, empty: 0 });
    expect(await editor.updateFields(editor.columns.map((column) => column.key === "due"
      ? { ...column, dateFormat: CALENDAR_DATE_FORMAT } : column))).toBe(false);
    expect(await editor.confirmCalendarFormat(ready!.token)).toBe(true);
    expect(editor.columns[0]?.dateFormat).toBe(CALENDAR_DATE_FORMAT);
    expect(await read()).toEqual(current);
    expect(await defs()).toEqual(initialDefs);
    expect(await editor.confirmCalendarFormat(ready!.token)).toBe(false);
    await editor.loadWorkbook(workbook!.id);
    expect(editor.columns[0]?.dateFormat).toBe(CALENDAR_DATE_FORMAT);
    expect(String(editor.rows.find((row) => row.values.name === "待核对")?.values.due))
      .toBe("2026-12-24T16:00:00.000000001Z");
    editor.reset();
  }, 15_000);
});
