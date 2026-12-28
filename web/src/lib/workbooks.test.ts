import { createWorkbookList } from "./workbook-list";
import { startWorkbookRead } from "./initial-workbooks";
import { describe, expect, test } from "bun:test";
import type { QuotaApiWorkspaceView } from "@surreal-ck/shared/native-quota";
import { quotaConflict, transactionFixture } from "./write-conflict.fixture";
import { setWorkspaceWriteLocked, type SurrealConn } from "./surreal";
import {
  buildCreateWorkbookTransaction,
  createWorkbooksStore,
  entityTableNameForWorkbook,
  filterWorkbooksByQuery,
  type WorkbookRow,
} from "./workbooks";

type Recorder = {
  queries: Array<{ sql: string; bindings: unknown }>;
  creates: Array<{ table: string; data: Record<string, unknown> }>;
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
};

/** fake conn：SELECT FROM workbook 返回注入的列表；createRecord 给新 workbook 一个真实 id。 */
function setup(opts: {
  workbooks?: Array<Record<string, unknown>>;
  createThrows?: unknown;
  updateThrows?: unknown;
  /** RETURN record::exists 探针的返回值（形状忠实：conn.query 对 RETURN 标量返回标量本身）。 */
  probeValue?: boolean;
  /** 探针抛错（模拟引擎异常）。 */
  probeError?: unknown;
  /** 工作区配额视图；undefined = 不装配预检依赖（纯引擎强制路径）。 */
  quotaView?: QuotaApiWorkspaceView | null;
  /** 配额视图读取抛错（模拟 API 不可用）。 */
  quotaViewError?: unknown;
} = {}) {
  const rec: Recorder = { queries: [], creates: [], updates: [] };
  const rows = opts.workbooks ?? [];
  let createSeq = 0;

  const conn = {
    status: "connected",
    connect: async () => true,
    use: async () => ({}),
    close: async () => true,
    subscribe: () => () => {},
    query: (async (sql: string, bindings?: Record<string, unknown>) => {
      rec.queries.push({ sql, bindings });
      // 形状忠实分叉：探针是 RETURN 标量，conn.query 契约返回标量本身（非数组）。
      if (/RETURN record::exists/i.test(sql)) {
        if (opts.probeError) throw opts.probeError;
        return opts.probeValue as unknown;
      }
      // createBlank 走多语句事务（BEGIN TRANSACTION）；用 createThrows 模拟引擎拒绝。
      if (/BEGIN TRANSACTION/i.test(sql) && opts.createThrows) throw opts.createThrows;
      return rows;
    }) as SurrealConn["query"],
    liveTable: (async () => () => {}) as SurrealConn["liveTable"],
    updateRecord: (async (id: string, patch: Record<string, unknown>) => {
      if (opts.updateThrows) throw opts.updateThrows;
      rec.updates.push({ id, patch });
      return { id, ...patch };
    }) as SurrealConn["updateRecord"],
    createRecord: (async (table: string, data: Record<string, unknown>) => {
      if (opts.createThrows) throw opts.createThrows;
      rec.creates.push({ table, data });
      createSeq += 1;
      return { id: `${table}:new${createSeq}`, ...data };
    }) as SurrealConn["createRecord"],
    deleteRecord: (async () => ({})) as SurrealConn["deleteRecord"],
    transaction: (async (run: (tx: SurrealConn) => Promise<unknown>) => run(conn)) as SurrealConn["transaction"],
  } as SurrealConn;

  const store = createWorkbooksStore({
    getConn: () => conn,
    ...(opts.quotaView !== undefined || opts.quotaViewError !== undefined
      ? {
          getWorkspaceQuotaView: async () => {
            if (opts.quotaViewError) throw opts.quotaViewError;
            return opts.quotaView ?? null;
          },
        }
      : {}),
  });
  return { store, conn, rec };
}

const sampleRows = [
  { id: "workbook:wb1", name: "事项台账", template: "workbook_template:case", updated_at: "2026-05-20" },
  { id: "workbook:wb2", name: "财务汇总", updated_at: "2026-05-19" },
];

test("按需挂载写入后沿用列表，不重复读库，重命名和新建同时更新列表", async () => {
  const { conn, rec } = setup({ workbooks: sampleRows });
  const deps = { getConn: () => conn };
  const list = createWorkbookList(deps);
  await list.load();
  const writer = createWorkbooksStore(deps, list);
  expect(writer.workbooks).toBe(list.state.workbooks);
  expect(rec.queries).toHaveLength(1);
  expect(await writer.rename("workbook:wb2", "改名")).toBe(true);
  expect(list.state.workbooks[1]?.name).toBe("改名");
  const created = await writer.createBlank("新建");
  expect(created).not.toBeNull();
  expect(list.state.workbooks[0]).toEqual(created);
});

describe("load — 直连读 workbook 列表", () => {
  test("旧页面兼容：缺少 lifecycle 字段的工作簿仍可读取并重命名", async () => {
    const { store, rec } = setup({ workbooks: [{ id: "workbook:legacy", name: "旧工作簿" }] });
    await store.load();
    expect(store.workbooks.map((item) => item.id)).toEqual(["workbook:legacy"]);
    expect(rec.queries[0]?.sql).toContain("lifecycle = NONE OR lifecycle = 'active'");
    expect(await store.rename("workbook:legacy", "旧工作簿（改名）")).toBe(true);
  });

  test("已认证连接立即预读，首页只消费一次，后续刷新重新读", async () => {
    const { store, conn, rec } = setup({ workbooks: sampleRows });
    conn.isAuthenticatedWith = token => token === "active";
    const first = startWorkbookRead(conn, () => "active");
    expect(rec.queries).toHaveLength(1);
    expect(store.workbooks).toEqual([]);
    await store.load(first);
    expect(rec.queries).toHaveLength(1);
    expect(store.workbooks).toHaveLength(2);
    await store.load(first);
    expect(rec.queries).toHaveLength(2);
  });

  test("未认证不预读，换连接、换票或失去认证不接收旧结果", async () => {
    const { conn, rec } = setup({ workbooks: sampleRows });
    const other = setup();
    expect(startWorkbookRead(conn, () => "active")).toBeUndefined();
    conn.isAuthenticatedWith = token => token === "active";
    expect(startWorkbookRead(conn, () => null)).toBeUndefined();
    expect(startWorkbookRead(conn, () => "wrong")).toBeUndefined();
    expect(rec.queries).toHaveLength(0);
    const first = startWorkbookRead(conn, () => "active");
    await other.store.load(first);
    expect(other.store.workbooks).toEqual([]);
    expect(other.rec.queries).toHaveLength(1);
    let token = "active";
    const pending = startWorkbookRead(conn, () => token)!(conn);
    token = "renewed";
    expect(await pending).toBeUndefined();
    const lost = startWorkbookRead(conn, () => "active")!(conn);
    conn.isAuthenticatedWith = () => false;
    expect(await lost).toBeUndefined();
  });

  test("早先的首屏响应不能覆盖较新的刷新", async () => {
    const { store } = setup({ workbooks: sampleRows });
    let resolve!: (rows: Record<string, unknown>[]) => void;
    const first = store.load(() => new Promise(done => { resolve = done; }));
    await store.load();
    resolve([]);
    await first;
    expect(store.workbooks).toHaveLength(2);
    expect(store.loading).toBe(false);
  });

  test("预读失败不阻塞进入，首页正常读取", async () => {
    const { conn, store } = setup({ workbooks: sampleRows });
    conn.isAuthenticatedWith = () => true;
    const query = conn.query;
    conn.query = async () => { throw new Error("disconnected"); };
    const first = startWorkbookRead(conn, () => "active");
    conn.query = query;
    await store.load(first);
    expect(store.error).toBeNull();
    expect(store.workbooks).toHaveLength(2);
  });

  test("SELECT FROM workbook 按 updated_at 倒序，记录裁成 WorkbookRow", async () => {
    const { store, rec } = setup({ workbooks: sampleRows });

    await store.load();

    expect(rec.queries[0].sql).toMatch(/FROM workbook/i);
    expect(rec.queries[0].sql).toMatch(/ORDER BY updated_at DESC/i);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(store.workbooks).toEqual([
      { id: "workbook:wb1", name: "事项台账", templateRef: "workbook_template:case", updatedAt: "2026-05-20" },
      { id: "workbook:wb2", name: "财务汇总", templateRef: undefined, updatedAt: "2026-05-19" },
    ]);
  });

  test("查询抛错 → error 落到 state，workbooks 不变", async () => {
    const { store } = setup({ workbooks: sampleRows });
    await store.load();
    // 把 conn.query 换成抛错的，再 load 一次
    const broken = createWorkbooksStore({
      getConn: () =>
        ({
          query: async () => {
            throw new Error("boom");
          },
        }) as unknown as SurrealConn,
    });
    await broken.load();
    expect(broken.error).not.toBeNull();
    expect(broken.workbooks).toEqual([]);
  });
});

describe("createBlank — 管理员建空白 workbook", () => {
  test("英文创建的默认列保存 Name 标签和原 name 字段标识", async () => {
    const { store, rec } = setup();
    await store.createBlank("Untitled workbook", "Name");
    const transaction = rec.queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql));
    expect(transaction?.bindings?.columnDefs).toEqual([
      { key: "name", label: "Name", field_type: "text", required: true },
    ]);
  });

  test("工作区只读时不提交建簿事务，列表仍可读取", async () => {
    const { store, conn, rec } = setup({ workbooks: [...sampleRows] });
    setWorkspaceWriteLocked(conn, true);

    await store.load();
    expect(store.workbooks).not.toHaveLength(0);
    expect(await store.createBlank("只读工作区")).toBeNull();
    expect(rec.queries.some(({ sql }) => /BEGIN TRANSACTION/i.test(sql))).toBe(false);
  });

  test("走单条事务（建实体表+workbook+sheet）并把新 workbook 插到列表头", async () => {
    const { store, rec } = setup({ workbooks: [...sampleRows] });
    await store.load();

    const created = await store.createBlank("新工作簿");

    // 不再走 createRecord，而是一条 BEGIN/COMMIT 事务
    expect(rec.creates).toEqual([]);
    const txQuery = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql));
    expect(txQuery).toBeDefined();
    const sql = txQuery!.sql;
    // DDL：建实体表 + 默认 name 列，都在同一事务里
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS ent_[0-9a-f]+_main SCHEMALESS/);
    // 成员 DML 权限：participant/employee 凭 fn::current_user() 活跃判定获 CRUD，
    // 已移除成员（disabled_at）立即失去通路；绝不出现 PERMISSIONS FULL。
    expect(sql).toMatch(/DEFINE TABLE IF NOT EXISTS ent_[0-9a-f]+_main SCHEMALESS CHANGEFEED 7d\n\s+PERMISSIONS FOR select WHERE fn::entity_workbook_is_active\("ent_[0-9a-f]+_main"\) AND fn::current_user\(\) != NONE AND fn::current_user\(\)\.disabled_at = NONE\n\s+FOR create, update, delete WHERE fn::workspace_writes_allowed\(\) AND fn::entity_workbook_is_active\("ent_[0-9a-f]+_main"\) AND fn::current_user\(\) != NONE AND fn::current_user\(\)\.disabled_at = NONE;/);
    expect(sql).not.toMatch(/PERMISSIONS FULL/);
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS name ON TABLE ent_[0-9a-f]+_main TYPE string/);
    // workbook + sheet 两条 CREATE
    expect(sql).toMatch(/CREATE workbook:[0-9a-f]+ CONTENT/);
    expect(sql).toMatch(/CREATE sheet:[0-9a-f]+ CONTENT/);
    expect(sql).toMatch(/COMMIT TRANSACTION/);
    // sheet 指向新建的实体表，列定义带默认 name 列
    const b = txQuery!.bindings as Record<string, unknown>;
    expect(String(b.tableName)).toMatch(/^ent_[0-9a-f]+_main$/);
    expect(b.columnDefs).toEqual([
      { key: "name", label: "名称", field_type: "text", required: true },
    ]);

    expect(created?.id).toMatch(/^workbook:[0-9a-f]+$/);
    // 空白工作簿无类型：templateRef 为 undefined，CREATE 不带 template 字段
    expect(store.workbooks[0]).toEqual({ id: created!.id, name: "新工作簿", templateRef: undefined });
    expect(sql).not.toContain("template:");
  });

  test("无权限（participant 尝试建表）→ 返回 null 且 error 是中文提示", async () => {
    const { store } = setup({ createThrows: new Error("IAM error: Not allowed to create") });
    await store.load();

    const created = await store.createBlank("新工作簿");

    expect(created).toBeNull();
    expect(store.error).toContain("没有权限");
  });
});

describe("createFromTemplate — 从业务模板建工作簿（带类型）", () => {
  test.each([true, false])("模板建簿遇到配额事务冲突后原样重试（包含样例：%s）", async (includeSampleData) => {
    const writes: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
    const conn = transactionFixture((sql, bindings) => {
      if (!sql.startsWith("BEGIN TRANSACTION")) return;
      writes.push({ sql, bindings });
      return writes.length === 1 ? quotaConflict() : undefined;
    });
    let keys = 0;
    const store = createWorkbooksStore({ getConn: () => conn, generateKey: () => `fixture_${++keys}` });
    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "items", label: "事项", columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [{ key: "example", values: { name: "示例" } }],
      }],
    }, "办案台账", { includeSampleData });
    expect(workbook?.id).toBe("workbook:fixture_1");
    expect(store.workbooks).toEqual([workbook!]);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.sql).toBe(writes[1]?.sql);
    expect(writes[0]?.bindings).toBe(writes[1]?.bindings);
    expect(writes[0]?.bindings?.sampleRecords !== undefined).toBe(includeSampleData);
    expect(keys).toBe(includeSampleData ? 3 : 2);
  });

  test("列表组件缺少展示字段时在事务前拒绝整个模板", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "name", label: "名称", fieldType: "text" }],
      }],
      defaultDashboard: {
        title: "事项概览",
        slug: "claims-overview",
        widgets: [{
          id: "claim-list",
          title: "事项列表",
          viewType: "table",
          spec: {
            sourceTables: ["owners"],
            baseTable: "owners",
            metric: { op: "count" },
          },
          grid: { x: 0, y: 0, w: 12, h: 2 },
        }],
      },
    });

    expect(workbook).toBeNull();
    expect(store.error).toContain("列表组件至少需要一个展示字段");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toEqual([]);
  });

  test("默认包含模板样例记录，并把跨表样例引用解析为本次实例的 RecordId", async () => {
    const keys = [
      "1111111111111111",
      "2222222222222222",
      "3333333333333333",
      "4444444444444444",
      "5555555555555555",
    ];
    const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
    const conn = {
      query: async (sql: string, bindings?: Record<string, unknown>) => {
        queries.push({ sql, bindings });
        return [];
      },
    } as unknown as SurrealConn;
    const store = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });

    const workbook = await store.createFromTemplate({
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
          columns: [{
            key: "owner",
            label: "关联负责人",
            fieldType: "reference",
            referenceSheetKey: "owners",
          }],
          sampleRecords: [{
            key: "material-a",
            values: { owner: { sheetKey: "owners", recordKey: "owner-a" } },
          }],
        },
      ],
    });

    expect(workbook).not.toBeNull();
    const [txn] = queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql));
    expect(queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(1);
    expect(txn!.sql).toContain("FOR $sample IN $sampleRecords");
    expect(txn!.sql).toContain("CREATE $target CONTENT $sample.content");
    const samples = txn!.bindings?.sampleRecords as Array<{ target: unknown; content: Record<string, unknown> }>;
    expect(String(samples[0]!.target)).toBe("ent_1111111111111111_2222222222222222:4444444444444444");
    expect(samples[0]!.content).toEqual({ name: "甲公司" });
    expect(String(samples[1]!.content.owner))
      .toBe("ent_1111111111111111_2222222222222222:4444444444444444");
  });

  test("样例与导入回执批大小和值不改变事务中的 DML 文本", () => {
    const build = (count: number) => {
      let key = 0;
      return buildCreateWorkbookTransaction("导入", {
        legacyRecordQuota: false,
        sheets: [{ key: "items", label: "事项", columns: [{ key: "name", label: "名称", fieldType: "text" }],
          sampleRecords: Array.from({ length: count }, (_, i) => ({ key: `r${i}`, values: { name: `值 ${i}` } })),
        }],
        importBatch: { id: "import_batch:one", receipts: Array.from({ length: count }, (_, i) => ({
          sheetKey: "items", sheetName: "事项", rowNumber: i + 2,
          status: i % 2 ? "rejected" : "success", sampleKey: `r${i}`,
        })) },
      }, () => (++key).toString(16).padStart(16, "0"));
    };
    const one = build(1), many = build(100);
    expect(one.sql).toBe(many.sql);
    expect(one.sql).not.toContain("$sampleRecord0");
    expect(one.sql).not.toContain("$importBatch0");
    expect(many.bindings.sampleRecords).toHaveLength(100);
    expect(many.bindings.importReceipts).toHaveLength(100);
  });

  test("CV-06：样例值经 JSON 边界退化为 ISO 字符串时按列类型还原为 Date（datetime 修复回归）", async () => {
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
    const conn = {
      query: async (sql: string, bindings?: Record<string, unknown>) => {
        queries.push({ sql, bindings });
        return [];
      },
    } as unknown as SurrealConn;
    const store = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:claims",
      sheets: [{
        key: "claims",
        label: "债权申报",
        columns: [
          { key: "declared_date", label: "申报日期", fieldType: "date" },
          { key: "declared_amount", label: "申报金额", fieldType: "decimal" },
          { key: "confirmed", label: "已确认", fieldType: "checkbox" },
        ],
        // 模拟生产退化形态：datetime 经 JSON 读回为字符串、布尔/数值也可能被外部
        // 通道打成字符串——绑定层必须按列 field_type 还原，而不是裸写字符串。
        sampleRecords: [{
          key: "claim-a",
          values: {
            declared_date: "2026-06-02T00:00:00.000Z",
            declared_amount: "2800000",
            confirmed: "true",
          },
        }],
      }],
    });

    expect(workbook).not.toBeNull();
    const [txn] = queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql));
    const bound = (txn!.bindings?.sampleRecords as Array<{ content: Record<string, unknown> }>)[0]!.content;
    expect(bound.declared_date).toBeInstanceOf(Date);
    expect((bound.declared_date as Date).toISOString()).toBe("2026-06-02T00:00:00.000Z");
    expect(bound.declared_amount).toBe(2800000);
    expect(bound.confirmed).toBe(true);
  });

  test("显式选择创建空台账时只创建结构，不写入样例业务记录", async () => {
    const keys = ["1111111111111111", "2222222222222222"];
    const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
    const conn = {
      query: async (sql: string, bindings?: Record<string, unknown>) => {
        queries.push({ sql, bindings });
        return [];
      },
    } as unknown as SurrealConn;
    const store = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
      }],
    }, undefined, { includeSampleData: false });

    expect(workbook).not.toBeNull();
    const [txn] = queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql));
    expect(txn!.sql).not.toContain("$sampleRecord");
    expect(Object.keys(txn!.bindings ?? {})).not.toContain("sampleRecord0");
  });

  test("样例字段类型被数据库拒绝时返回中文回滚错误，且不加入工作簿列表", async () => {
    const { store } = setup({ createThrows: new Error("Expected bool but found '错误值'") });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "reviewed", label: "已审核", fieldType: "checkbox" }],
        sampleRecords: [{ key: "owner-a", values: { reviewed: "错误值" } }],
      }],
    });

    expect(workbook).toBeNull();
    expect(store.workbooks).toEqual([]);
    expect(store.error).toBe("模板样例数据不符合字段定义，工作簿未创建：Expected bool but found '错误值'");
  });

  test("配额基础设施错误透传原文，不被误标为样例字段错误", async () => {
    const { store } = setup({
      createThrows: new Error(
        "Error while processing event resource_quota_guard: The table 'sheet_resource_usage' does not exist",
      ),
    });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [{ key: "owner-a", values: { name: "甲公司" } }],
      }],
    });

    expect(workbook).toBeNull();
    expect(store.error).toBe(
      "Error while processing event resource_quota_guard: The table 'sheet_resource_usage' does not exist",
    );
    expect(store.error).not.toContain("模板样例数据不符合字段定义");
  });


  test("同一数据表的样例记录 key 重复时在事务前拒绝，避免引用歧义", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "owners",
        label: "负责人表",
        columns: [{ key: "name", label: "名称", fieldType: "text" }],
        sampleRecords: [
          { key: "owner-a", values: { name: "甲公司" } },
          { key: "owner-a", values: { name: "乙公司" } },
        ],
      }],
    });

    expect(workbook).toBeNull();
    expect(store.error).toBe("模板样例数据不符合字段定义，工作簿未创建：样例记录 key 重复：owners/owner-a");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(0);
  });

  test("样例引用找不到目标稳定 key 时在事务前返回中文错误", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "materials",
        label: "证据材料表",
        columns: [{ key: "owner", label: "关联负责人", fieldType: "reference", referenceSheetKey: "materials" }],
        sampleRecords: [{
          key: "material-a",
          values: { owner: { sheetKey: "materials", recordKey: "missing" } },
        }],
      }],
    });

    expect(workbook).toBeNull();
    expect(store.error).toContain("样例数据引用无法解析：materials/missing");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(0);
  });

  test("模板字段通过稳定数据表 key 引用本次实例化的真实实体表", async () => {
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const queries: Array<{ sql: string; bindings?: Record<string, unknown> }> = [];
    const conn = {
      query: async (sql: string, bindings?: Record<string, unknown>) => {
        queries.push({ sql, bindings });
        return [];
      },
    } as unknown as SurrealConn;
    const store = createWorkbooksStore({
      getConn: () => conn,
      generateKey: () => keys.shift()!,
    });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        {
          key: "owners",
          label: "负责人表",
          columns: [{ key: "name", label: "名称", fieldType: "text" }],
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
    });

    expect(workbook).not.toBeNull();
    const transaction = queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!;
    const ownerTable = "ent_1111111111111111_2222222222222222";
    expect(transaction.sql).toContain(
      `DEFINE FIELD IF NOT EXISTS owner ON TABLE ent_1111111111111111_3333333333333333 TYPE option<record<${ownerTable}>>`,
    );
    expect(transaction.bindings?.sheetColumnDefs1).toEqual([
      expect.objectContaining({
        key: "owner",
        reference_table: ownerTable,
        reference_sheet_id: "sheet:2222222222222222",
      }),
    ]);
    expect(JSON.stringify(transaction.bindings?.sheetColumnDefs1)).not.toContain("owners");
  });

  test("模板实例化把每张数据表的稳定模板 key 写入数据表元数据", async () => {
    const { store, rec } = setup();

    await store.createFromTemplate({
      id: "workbook_template:operations",
      sheets: [
        { key: "items", label: "事项", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
        { key: "owners", label: "负责人", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
      ],
    });

    const transaction = rec.queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql))!;
    expect(transaction.sql).toContain("template_sheet_key: $sheetTemplateKey0");
    expect(transaction.sql).toContain("template_sheet_key: $sheetTemplateKey1");
    expect(transaction.bindings).toEqual(expect.objectContaining({
      sheetTemplateKey0: "items",
      sheetTemplateKey1: "owners",
    }));
  });

  test("引用目标 key 不存在时在 DDL 前返回中文错误且不发查询", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [{
        key: "materials",
        label: "证据材料表",
        columns: [{
          key: "owner",
          label: "关联负责人",
          fieldType: "reference",
          referenceSheetKey: "owners",
        }],
      }],
    });

    expect(workbook).toBeNull();
    expect(store.error).toBe("引用目标数据表不存在：owners");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(0);
  });

  test("模板数据表 key 重复时在 DDL 前返回中文错误且不发事务", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        { key: "owners", label: "负责人表", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
        { key: "owners", label: "重复表", columns: [{ key: "title", label: "标题", fieldType: "text" }] },
      ],
    });

    expect(workbook).toBeNull();
    expect(store.error).toBe("模板数据表 key 重复：owners");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(0);
  });

  test("非引用字段声明目标数据表时在 DDL 前返回中文错误", async () => {
    const { store, rec } = setup();

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        { key: "owners", label: "负责人表", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
        {
          key: "materials",
          label: "证据材料表",
          columns: [{
            key: "note",
            label: "备注",
            fieldType: "text",
            referenceSheetKey: "owners",
          }],
        },
      ],
    });

    expect(workbook).toBeNull();
    expect(store.error).toBe("字段“备注”不是引用字段，不能声明目标数据表");
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toHaveLength(0);
  });

  test("双数据表模板在同一事务中创建两张独立实体表和数据表元数据", async () => {
    const { store, rec } = setup();

    const created = await store.createFromTemplate({
      id: "workbook_template:items",
      defaultName: "设备巡检台账",
      sheets: [
        {
          label: "负责人表",
          columns: [
            { key: "owner_name", label: "负责人姓名", fieldType: "text", required: true },
          ],
        },
        {
          label: "证据材料表",
          columns: [
            { key: "material_name", label: "材料名称", fieldType: "text", required: true },
          ],
        },
      ],
    });

    const transactions = rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql));
    expect(transactions).toHaveLength(1);
    const transaction = transactions[0]!;
    const entityTables = [...transaction.sql.matchAll(/DEFINE TABLE IF NOT EXISTS (ent_[0-9a-f_]+) SCHEMALESS/g)]
      .map((match) => match[1]);
    expect(entityTables).toHaveLength(2);
    expect(new Set(entityTables).size).toBe(2);
    // 模板包多 sheet 建表同样带成员 DML 权限（与空白建表同一共享谓词）。
    expect(transaction.sql.match(/FOR create, update, delete WHERE fn::workspace_writes_allowed\(\) AND fn::entity_workbook_is_active\("ent_[0-9a-f_]+"\) AND fn::current_user\(\) != NONE/g)).toHaveLength(2);
    expect(transaction.sql.match(/CREATE sheet:[0-9a-f]+ CONTENT/g)).toHaveLength(2);
    expect(transaction.bindings).toEqual(expect.objectContaining({
      name: "设备巡检台账",
      sheetLabel0: "负责人表",
      sheetColumnDefs0: [expect.objectContaining({ key: "owner_name" })],
      sheetLabel1: "证据材料表",
      sheetColumnDefs1: [expect.objectContaining({ key: "material_name" })],
    }));
    expect(created?.templateRef).toBe("workbook_template:items");
  });

  test("新模板包的首个数据表展示名和字段进入创建事务", async () => {
    const { store, rec } = setup();

    const created = await store.createFromTemplate({
      id: "workbook_template:items",
      defaultName: "设备巡检台账",
      sheet: {
        label: "负责人表",
        columns: [
          { key: "owner_name", label: "负责人姓名", fieldType: "text", required: true },
          { key: "claim_amount", label: "登记金额", fieldType: "decimal" },
        ],
      },
    });

    const txQuery = rec.queries.find((query) => /BEGIN TRANSACTION/i.test(query.sql));
    expect(txQuery?.bindings).toEqual(expect.objectContaining({
      name: "设备巡检台账",
      label: "负责人表",
      columnDefs: [
        expect.objectContaining({ key: "owner_name", field_type: "text", required: true }),
        expect.objectContaining({ key: "claim_amount", field_type: "decimal" }),
      ],
    }));
    expect(created?.templateRef).toBe("workbook_template:items");
  });

  test("workbook CREATE 带 template 引用，实体表按模板列定义建列，默认名回退模板 defaultName", async () => {
    const { store, rec } = setup({ workbooks: [...sampleRows] });
    await store.load();

    const created = await store.createFromTemplate({
      id: "workbook_template:case",
      defaultName: "未命名事项库",
      columns: [
        { key: "name", label: "事项名", fieldType: "text", required: true },
        { key: "amount", label: "金额", fieldType: "decimal" },
      ],
    });

    const txQuery = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql));
    const sql = txQuery!.sql;
    // 工作簿带上 template 引用 = 类型
    expect(sql).toMatch(/CREATE workbook:[0-9a-f]+ CONTENT \{[^}]*template: \$templateRef/);
    expect(String((txQuery!.bindings as Record<string, unknown>).templateRef)).toBe("workbook_template:case");
    // 实体表按模板两列建 DEFINE FIELD
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS name ON TABLE ent_[0-9a-f]+_main TYPE string/);
    expect(sql).toMatch(/DEFINE FIELD IF NOT EXISTS amount ON TABLE ent_[0-9a-f]+_main TYPE option<number>/);
    // 列定义存进 sheet.column_defs（stored 形态）
    const b = txQuery!.bindings as Record<string, unknown>;
    expect(b.columnDefs).toEqual([
      { key: "name", label: "事项名", field_type: "text", required: true, options: undefined, constraints: undefined, date_format: undefined, reference_table: undefined, reference_sheet_id: undefined, reference_multiple: undefined, reference_display_key: undefined },
      { key: "amount", label: "金额", field_type: "decimal", required: undefined, options: undefined, constraints: undefined, date_format: undefined, reference_table: undefined, reference_sheet_id: undefined, reference_multiple: undefined, reference_display_key: undefined },
    ]);
    expect(b.name).toBe("未命名事项库");
    expect(created?.templateRef).toBe("workbook_template:case");
  });

  test("D57-a：模板与调用方均无名时按 options.untitledName（创建时界面语言）写入", async () => {
    const { store, rec } = setup({ workbooks: [...sampleRows] });
    await store.load();

    await store.createFromTemplate(
      { id: "workbook_template:case", columns: [{ key: "name", label: "Name", fieldType: "text", required: true }] },
      undefined,
      { untitledName: "Untitled workbook" },
    );

    const txQuery = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql));
    const b = txQuery!.bindings as Record<string, unknown>;
    expect(b.name).toBe("Untitled workbook");
  });

  test("D57-a：未传 untitledName 时退回中文存量文案（兼容路径，不迁移已有数据）", async () => {
    const { store, rec } = setup({ workbooks: [...sampleRows] });
    await store.load();

    await store.createFromTemplate({
      id: "workbook_template:case",
      columns: [{ key: "name", label: "名称", fieldType: "text", required: true }],
    });

    const txQuery = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql));
    const b = txQuery!.bindings as Record<string, unknown>;
    expect(b.name).toBe("未命名工作簿");
  });
});

describe("buildCreateWorkbookTransaction — 纯 SurrealQL 构造", () => {
  test("模板记录引用通过 SDK binding 传递，特殊标识不能成为事务语句", () => {
    const templateRef = 'workbook_template:⟨ops; COMMIT TRANSACTION;⟩';
    const { sql, bindings } = buildCreateWorkbookTransaction("设备台账", { templateRef });
    expect(sql).not.toContain(templateRef);
    expect(sql).toContain("template: $templateRef");
    expect(String(bindings.templateRef)).toBe(templateRef);
    expect(typeof bindings.templateRef).toBe("object");
  });

  test("实例化使用注入的随机 key 边界预生成 workbook 与全部 sheet 标识", async () => {
    const keys = ["1111111111111111", "2222222222222222", "3333333333333333"];
    const queries: string[] = [];
    const conn = {
      query: async (sql: string) => {
        queries.push(sql);
        return [];
      },
    } as unknown as SurrealConn;
    const store = createWorkbooksStore({
      getConn: () => conn,
      generateKey: () => keys.shift()!,
    });

    const workbook = await store.createFromTemplate({
      id: "workbook_template:items",
      sheets: [
        { label: "A", columns: [{ key: "name", label: "名称", fieldType: "text" }] },
        { label: "B", columns: [{ key: "title", label: "标题", fieldType: "text" }] },
      ],
    });

    expect(workbook?.id).toBe("workbook:1111111111111111");
    const txnSql = queries.find((sql) => /BEGIN TRANSACTION/i.test(sql))!;
    expect(txnSql).toContain("CREATE sheet:2222222222222222 CONTENT");
    expect(txnSql).toContain("CREATE sheet:3333333333333333 CONTENT");
  });

  test("表名 / workbook id / sheet 三者 key 一致且引用闭环", () => {
    const { sql, bindings, workbookId } = buildCreateWorkbookTransaction("台账");
    const wbKey = workbookId.replace("workbook:", "");
    expect(bindings.tableName).toBe(entityTableNameForWorkbook(wbKey));
    expect(bindings.name).toBe("台账");
    expect(bindings.label).toBe("工作表 1");
    // sheet CONTENT 里 workbook 指回同一个 workbook id
    expect(sql).toContain(`workbook: ${workbookId}`);
    // workbook last_opened_sheet 指向 sheet id
    expect(sql).toMatch(/last_opened_sheet: sheet:[0-9a-f]+/);
  });

  test("实体表挂 record_activity event：行 CREATE/UPDATE/DELETE 自动落 activity_event", () => {
    const { sql, bindings } = buildCreateWorkbookTransaction("台账");
    const tableName = String(bindings.tableName);
    // event 定义与建表在同一事务内
    expect(sql).toMatch(new RegExp(`DEFINE EVENT (IF NOT EXISTS |OVERWRITE )?\\w+ ON TABLE ${tableName}`));
    // CREATE/UPDATE/DELETE each produce their classified event.
    expect(sql).toContain('"record.create"');
    expect(sql).toContain('"record.update"');
    expect(sql).toContain('"record.delete"');
    expect(sql).toContain(`fn::workbook_entity_write_unbound("${tableName}")`);
    expect(sql).toContain("workbook_binding_unresolved:");
    // 写入 activity_event，归因由表字段 DEFAULT fn::current_user() 负责（event 内不手填 actor）
    expect(sql).toContain("CREATE activity_event CONTENT");
    expect(sql).not.toContain("actor:");
    // UPDATE 也作为次周真实业务更新证据。
    expect(sql).toMatch(/WHEN \$event = "CREATE" OR \$event = "UPDATE" OR \$event = "DELETE"/);
  });

  test("实体表挂记录配额事件，并绑定对应的数据表 RecordId", () => {
    const keys = ["1111111111111111", "2222222222222222"];
    const { sql } = buildCreateWorkbookTransaction("台账", {}, () => keys.shift()!);

    expect(sql).toContain(
      "DEFINE EVENT OVERWRITE resource_quota_guard ON TABLE ent_1111111111111111_main",
    );
    expect(sql).toContain("sheet = sheet:2222222222222222");
    expect(sql).toContain('"quota-records-exceeded"');
  });

  test("legacyRecordQuota=false 时新实体表不安装 legacy 配额事件", () => {
    const keys = ["1111111111111111", "2222222222222222"];
    const { sql } = buildCreateWorkbookTransaction(
      "台账",
      { legacyRecordQuota: false },
      () => keys.shift()!,
    );

    expect(sql).not.toContain("resource_quota_guard");
    expect(sql).not.toContain("sheet_resource_usage");
    // record_activity 事件不依赖 legacy 记账表，两种模式下都应安装。
    expect(sql).toContain("DEFINE EVENT OVERWRITE record_activity ON TABLE ent_1111111111111111_main");
  });

  // ── 探针形状回归（native 工作区误装 guard 的根因）：conn.query 对
  // RETURN 标量返回标量本身，旧代码无条件解构抛 TypeError 落 catch 恒 true。
  describe("detectLegacyRecordQuota — 探针形状决定 guard 装配", () => {
    test("native 工作区（021 清理后记账表已删，探针标量 false）→ 建表事务不装 resource_quota_guard", async () => {
      const { store, rec } = setup({ workbooks: [], probeValue: false });

      const created = await store.createBlank("native 表");

      expect(created).not.toBeNull();
      const tx = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql))!;
      expect(tx.sql).not.toContain("resource_quota_guard");
      expect(tx.sql).not.toContain("sheet_resource_usage");
    });

    test("legacy 工作区（记账行在，探针标量 true）→ 事务照装 resource_quota_guard（行为不变）", async () => {
      const { store, rec } = setup({ workbooks: [], probeValue: true });

      const created = await store.createBlank("legacy 表");

      expect(created).not.toBeNull();
      const tx = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql))!;
      expect(tx.sql).toContain("DEFINE EVENT OVERWRITE resource_quota_guard");
    });

    test("探针异常 → 保守按在线处理（guard 照装，语义不变）", async () => {
      const { store, rec } = setup({ workbooks: [], probeError: new Error("engine down") });

      const created = await store.createBlank("err 表");

      expect(created).not.toBeNull();
      const tx = rec.queries.find((q) => /BEGIN TRANSACTION/i.test(q.sql))!;
      expect(tx.sql).toContain("resource_quota_guard");
    });
  });

  test("用户输入只进 bindings，不拼进 SQL 文本（防注入）", () => {
    const { sql, bindings } = buildCreateWorkbookTransaction("'; DROP TABLE workbook; --");
    expect(sql).not.toContain("DROP TABLE workbook");
    expect(bindings.name).toBe("'; DROP TABLE workbook; --");
    expect(sql).toContain("name: $name");
  });
});

// ── CV02：建簿入口容量预检（读 INFO FOR QUOTA 投影的工作区配额视图）。──
function quotaWorkspaceView(
  limits: { tables: number; fields: number; records: number },
  entUsed = 0,
): QuotaApiWorkspaceView {
  const rule = (resource: "table" | "field" | "record", label: string, limit: number, used: number | null) => ({
    key: `entity-${resource}s`,
    resource,
    label,
    selector: { kind: "regex" as const, description: label, pattern: "^ent_", matched_tables: [] },
    usage: {
      kind: "finite" as const,
      limit,
      used,
      remaining: used === null ? null : limit - used,
      over_by: null,
      utilization_percent: null,
      at_limit: null,
      over_limit: null,
    },
  });
  return {
    format_version: 1,
    view: "workspace_admin",
    viewer: { subject: "user:admin", capabilities: ["workspace_quota.read"] },
    workspace: { id: "workspace:w", slug: "w", name: "W" },
    statuses: {
      sync: "in_sync",
      compliance: "compliant",
      capacity: "normal",
      service_mode: "standard",
      ledger: "ready",
    },
    observed_at: null,
    commercial_state_at: "2026-10-01T00:00:00.000Z",
    cache_age_ms: null,
    usage_trusted: true,
    stale: false,
    applied: null,
    desired: null,
    billing_account: null,
    resources: [
      rule("table", "实体数据表数", limits.tables, entUsed),
      rule("field", "每张实体表字段数", limits.fields, null),
      rule("record", "每张实体表记录数", limits.records, null),
    ],
    actions: ["refresh"],
  };
}

const claimsPackSheets = [
  {
    key: "creditors",
    label: "债权人",
    columns: [
      { key: "creditor_name", label: "债权人名称", fieldType: "text" as const },
      { key: "identity_type", label: "证件类型", fieldType: "text" as const },
      { key: "identity_number", label: "证件号码", fieldType: "text" as const },
      { key: "contact_name", label: "联系人", fieldType: "text" as const },
      { key: "contact_phone", label: "联系方式", fieldType: "text" as const },
      { key: "address", label: "地址", fieldType: "text" as const },
    ],
    sampleRecords: [{ key: "a", values: {} }],
  },
  {
    key: "claims",
    label: "债权申报",
    columns: [
      { key: "creditor", label: "债权人", fieldType: "reference" as const, referenceSheetKey: "creditors" },
      { key: "principal", label: "本金", fieldType: "decimal" as const },
      { key: "interest", label: "利息", fieldType: "decimal" as const },
      { key: "nature", label: "性质", fieldType: "single_select" as const },
      { key: "filing_date", label: "申报日期", fieldType: "date" as const },
      { key: "evidence", label: "证据", fieldType: "text" as const },
      { key: "status", label: "状态", fieldType: "single_select" as const },
      { key: "amount", label: "金额", fieldType: "decimal" as const },
      { key: "review", label: "审查意见", fieldType: "text" as const },
    ],
    sampleRecords: Array.from({ length: 12 }, (_, index) => ({
      key: `claim-${index}`,
      values: {},
    })),
  },
];

describe("CV02 — 引擎原生配额拒绝（建簿事务）", () => {
  test("建簿被 quota_exceeded 拒绝时按管理员口径给出资源类型、用量与上限", async () => {
    const quotaEnvelope = Object.assign(new Error("message wording is not parsed"), {
      kind: "Quota",
      details: {
        code: "quota_exceeded",
        retryable: false,
        details: {
          violations: [
            { resource: "table", table: "ent_probe", rule_ids: ["ent-limit"], limit: 1, current: 1, delta: 1, projected: 2, over_by: 1 },
            { resource: "field", table: "ent_probe", rule_ids: ["ent-limit"], limit: 11, current: 11, delta: 1, projected: 12, over_by: 1 },
          ],
        },
      },
    });
    const conn = {
      query: async (sql: string) => {
        if (/BEGIN TRANSACTION/i.test(sql)) throw quotaEnvelope;
        return [];
      },
    } as unknown as SurrealConn;
    const keys = ["1111111111111111", "2222222222222222"];
    const store = createWorkbooksStore({ getConn: () => conn, generateKey: () => keys.shift()! });

    const workbook = await store.createBlank("配额测试簿");

    expect(workbook).toBeNull();
    expect(store.error).toContain("数据表数量：当前 1，上限 1");
    expect(store.error).toContain("字段数量：当前 11，上限 11");
    expect(store.error).toContain("邀请人");
    expect(store.error).not.toContain("升级");
  });
});

describe("CV02 — 建簿入口容量预检", () => {
  test("v1 Max（3/9/6）下含样例模板被预检拒绝：准确提示所需/上限，不发起写入", async () => {
    const { store, rec } = setup({ quotaView: quotaWorkspaceView({ tables: 3, fields: 9, records: 6 }) });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).toBeNull();
    expect(store.error).toContain("需要 11");
    expect(store.error).toContain("上限 9");
    expect(store.error).toContain("需要 12");
    expect(store.error).toContain("上限 6");
    expect(store.writeIssue).toEqual({ code: "record-limit", limit: 6 });
    // 预检在写入前短路：只有 legacy 探针点查，没有建簿事务。
    expect(rec.queries.filter((query) => /BEGIN TRANSACTION/i.test(query.sql))).toEqual([]);
  });

  test("v2 Max（3/11/12）下同一模板正常创建", async () => {
    const { store, rec } = setup({ quotaView: quotaWorkspaceView({ tables: 3, fields: 11, records: 12 }) });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).not.toBeNull();
    expect(rec.queries.some((query) => /BEGIN TRANSACTION/i.test(query.sql))).toBe(true);
  });

  test("表桶占用计入：3 上限已用 2，新建 2 张表被拒", async () => {
    const { store } = setup({ quotaView: quotaWorkspaceView({ tables: 3, fields: 11, records: 12 }, 2) });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).toBeNull();
    expect(store.error).toContain("需要 2");
    expect(store.error).toContain("剩余 1");
  });

  test("空台账（不含样例）只做表/字段判定", async () => {
    const { store } = setup({ quotaView: quotaWorkspaceView({ tables: 3, fields: 11, records: 0 }) });

    const workbook = await store.createFromTemplate(
      { id: "workbook_template:claims", sheets: claimsPackSheets },
      undefined,
      { includeSampleData: false },
    );

    expect(workbook).not.toBeNull();
  });

  test("participant 视图（无 resources）→ 预检不判定，照常发起写入由引擎强制", async () => {
    const participantView = {
      format_version: 1,
      view: "participant",
      viewer: { subject: "user:m", capabilities: [] },
      workspace: { id: "workspace:w", slug: "w", name: "W" },
      actions: ["contact_workspace_admin"],
    } as unknown as QuotaApiWorkspaceView;
    const { store, rec } = setup({ quotaView: participantView });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).not.toBeNull();
    expect(rec.queries.some((query) => /BEGIN TRANSACTION/i.test(query.sql))).toBe(true);
  });

  test("配额 API 不可用 → 预检降级，照常写入由引擎兜底", async () => {
    const { store, rec } = setup({ quotaViewError: new Error("quota api down") });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).not.toBeNull();
    expect(rec.queries.some((query) => /BEGIN TRANSACTION/i.test(query.sql))).toBe(true);
  });

  test("账本不可信（used 为 null）→ 不阻断，交由引擎判定", async () => {
    const view = quotaWorkspaceView({ tables: 3, fields: 11, records: 12 });
    const adminView = {
      ...view,
      usage_trusted: false,
      resources: view.resources.map((resource) => resource.resource === "table"
        ? { ...resource, usage: { ...resource.usage, used: null, remaining: null } }
        : resource),
    } as QuotaApiWorkspaceView;
    const { store, rec } = setup({ quotaView: adminView });

    const workbook = await store.createFromTemplate({ id: "workbook_template:claims", sheets: claimsPackSheets });

    expect(workbook).not.toBeNull();
    expect(rec.queries.some((query) => /BEGIN TRANSACTION/i.test(query.sql))).toBe(true);
  });
});

describe("rename — 改 workbook 名", () => {
  test("走 updateRecord 并就地更新列表项", async () => {
    const { store, rec } = setup({ workbooks: [...sampleRows] });
    await store.load();

    const ok = await store.rename("workbook:wb2", "财务总表");

    expect(ok).toBe(true);
    expect(rec.updates).toEqual([{ id: "workbook:wb2", patch: { name: "财务总表" } }]);
    expect(store.workbooks.find((w) => w.id === "workbook:wb2")?.name).toBe("财务总表");
  });

  test("无权限 → 返回 false 且 error 是中文提示", async () => {
    const { store } = setup({
      workbooks: [...sampleRows],
      updateThrows: new Error("permission denied"),
    });
    await store.load();

    const ok = await store.rename("workbook:wb2", "财务总表");

    expect(ok).toBe(false);
    expect(store.error).toContain("只有管理员能改表结构");
    expect(store.writeIssue).toEqual({ code: "structure-denied" });
  });
});

describe("filterWorkbooksByQuery — 纯过滤", () => {
  const list: WorkbookRow[] = [
    { id: "workbook:wb1", name: "事项台账", templateRef: "workbook_template:case" },
    { id: "workbook:wb2", name: "财务汇总" },
  ];

  test("空 query 返回全部", () => {
    expect(filterWorkbooksByQuery(list, "")).toEqual(list);
  });

  test("按 name 大小写不敏感匹配", () => {
    expect(filterWorkbooksByQuery(list, "事项").map((w) => w.id)).toEqual(["workbook:wb1"]);
    expect(filterWorkbooksByQuery(list, "汇总").map((w) => w.id)).toEqual(["workbook:wb2"]);
    expect(filterWorkbooksByQuery(list, "xyz")).toEqual([]);
  });
});
