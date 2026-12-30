import { describe, expect, test } from "bun:test";
import { StringRecordId } from "surrealdb";
import type { SurrealConn, LiveMessage } from "./surreal";
import { createEditorStore, type EditorSnapshot } from "./editor-store";
import type { RowDraftPersistence, RowDraftSnapshot } from "./workbook-record-draft-session";
import type { RecordWriteProposal, RowPatchProposal } from "@surreal-ck/shared/dto";
import { createRowPatchCard, type RowPatchResumeDecision } from "./row-patch-card";
import { writeIssueText } from "./write-issue";
import { currentLocale } from "./i18n/locale";

/** sheet 记录形态（column_defs 是 stored field def）。 */
function sheetRecord(over: Record<string, unknown> = {}) {
  return {
    id: "sheet:s1",
    workbook: "workbook:wb1",
    label: "工作表 1",
    table_name: "ent_items",
    column_defs: [
      { key: "name", label: "名称", field_type: "text", required: true },
      { key: "amount", label: "金额", field_type: "decimal" },
    ],
    ...over,
  };
}

type Recorder = {
  queries: Array<{ sql: string; bindings: unknown }>;
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
  creates: Array<{ table: string; data: Record<string, unknown> }>;
  deletes: string[];
  transactions: number;
  live: ((msg: LiveMessage) => void) | null;
};

/**
 * fake conn：第一条 `SELECT * FROM sheet ...` 返回 sheet 列表，其余 SELECT 返回行数据。
 * 用 `rows` 注入业务行；createRecord 给 draft 晋升一个真实 id。
 */
function setup(opts: {
  rows?: Array<Record<string, unknown>>;
  sheets?: Array<Record<string, unknown>>;
  workbookName?: string;
  workbookTemplateRef?: string;
  updateThrows?: unknown;
  rowDraftPersistence?: RowDraftPersistence;
  persistCreates?: boolean;
  failFirstSheetList?: boolean;
} = {}) {
  const rec: Recorder = { queries: [], updates: [], creates: [], deletes: [], transactions: 0, live: null };
  const sheets = opts.sheets ?? [sheetRecord()];
  const rows = opts.rows ?? [];
  let createSeq = 0;
  let failFirstSheetList = !!opts.failFirstSheetList;

  const conn: SurrealConn = {
    status: "connected",
    connect: async () => true,
    authenticate: async () => ({}),
    use: async () => ({}),
    close: async () => true,
    subscribe: () => () => {},
    query: (async (sql: string, bindings?: Record<string, unknown>) => {
      rec.queries.push({ sql, bindings });
      if (/FROM sheet WHERE workbook/i.test(sql) && failFirstSheetList) {
        failFirstSheetList = false;
        throw new Error("Synthetic ordinary read unavailable");
      }
      if (/FROM sheet/i.test(sql)) return sheets;
      if (/SELECT name(?:, template)? FROM/i.test(sql)) return [{
        name: opts.workbookName ?? "项目台账",
        ...(opts.workbookTemplateRef ? { template: opts.workbookTemplateRef } : {}),
      }];
      if (/^UPDATE ONLY \$record SET/i.test(sql)) {
        const id = String(bindings?.record);
        const index = rows.findIndex((row) => row.id === id);
        if (index === -1) return undefined;
        const row = rows[index];
        const same = (left: unknown, right: unknown) => left === right || JSON.stringify(left) === JSON.stringify(right);
        for (const match of sql.matchAll(/([a-z][a-z0-9_]*)\s*=\s*\$e(\d+)/gi)) {
          const [, key, bindingIndex] = match;
          if (!same(row[key], bindings?.[`e${bindingIndex}`])) return undefined;
        }
        for (const match of sql.matchAll(/\(([a-z][a-z0-9_]*)\s*=\s*NONE OR\s+[a-z][a-z0-9_]*\s*=\s*NULL\)/gi)) {
          const key = match[1];
          if (row[key] !== undefined && row[key] !== null) return undefined;
        }
        const setSql = sql.split(/\sWHERE\s/i)[0]?.split(/\sRETURN\s/i)[0] ?? sql;
        const patch: Record<string, unknown> = {};
        for (const match of setSql.matchAll(/([a-z][a-z0-9_]*)\s*=\s*\$v(\d+)/gi)) {
          const [, key, bindingIndex] = match;
          patch[key] = bindings?.[`v${bindingIndex}`];
        }
        for (const match of setSql.matchAll(/([a-z][a-z0-9_]*)\s*=\s*NONE/gi)) {
          patch[match[1]] = undefined;
        }
        rec.updates.push({ id, patch });
        rows[index] = { ...row, ...patch, updated_by: "user:test", updated_by_name: "测试成员" };
        return { ...rows[index] };
      }
      return rows;
    }) as SurrealConn["query"],
    queryRaw: async (sql: string) => {
      rec.queries.push({ sql, bindings: undefined });
      return [];
    },
    liveTable: (async (_table: string, onMessage: (m: LiveMessage) => void) => {
      rec.live = onMessage;
      return () => {};
    }) as SurrealConn["liveTable"],
    updateRecord: (async (id: string, patch: Record<string, unknown>) => {
      if (opts.updateThrows) throw opts.updateThrows;
      rec.updates.push({ id, patch });
      return { id, ...patch };
    }) as SurrealConn["updateRecord"],
    createRecord: (async (table: string, data: Record<string, unknown>, key?: string) => {
      rec.creates.push({ table, data });
      createSeq += 1;
      const created = { id: `${table}:${key ?? "new"+createSeq}`, ...data };
      if (opts.persistCreates) rows.push(created);
      return created;
    }) as SurrealConn["createRecord"],
    deleteRecord: (async (id: string) => {
      rec.deletes.push(id);
      return {};
    }) as SurrealConn["deleteRecord"],
    transaction: (async (run: (tx: SurrealConn) => Promise<unknown>) => {
      rec.transactions += 1;
      return run(conn);
    }) as SurrealConn["transaction"],
  };

  const snapshots: EditorSnapshot[] = [];
  const store = createEditorStore({
    getConn: () => conn,
    rowDraftPersistence: opts.rowDraftPersistence,
    onChange: (snap) => snapshots.push(snap),
  });

  return {
    store,
    conn,
    rec,
    snapshots,
    setRows(next: Array<Record<string, unknown>>) {
      rows.splice(0, rows.length, ...next.map((row) => ({ ...row })));
    },
  };
}

describe("loadWorkbook — 直连读 sheet 列表 + 首个 sheet 的行", () => {
  test("从 sheet 记录派生 columns + 业务行，并订阅 LIVE", async () => {
    const { store, rec } = setup({
      rows: [{ id: "ent_items:a", name: "张三", amount: 100, created_at: "x" }],
    });

    await store.loadWorkbook("workbook:wb1");

    expect(rec.queries[0].sql).toMatch(/FROM sheet/);
    // workbook 是 record 字段：绑定须是 RecordId（StringRecordId），不能是裸 string，
    // 否则 `WHERE workbook = $wb` 与 record 比较永远不相等、查不到 sheet。
    const wb = (rec.queries[0].bindings as { wb: unknown }).wb;
    expect(wb).toBeInstanceOf(StringRecordId);
    expect(String(wb)).toBe("workbook:wb1");
    expect(store.activeSheetId).toBe("sheet:s1");
    expect(store.columns.map((c) => c.key)).toEqual(["name", "amount"]);
    expect(store.rows).toEqual([{ id: "ent_items:a", values: { name: "张三", amount: 100 } }]);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
    expect(rec.live).not.toBeNull();
  });

  test("后台刷新不再把 loading 翻成 true（不卸载已挂载编辑器树）", async () => {
    const { store, snapshots } = setup({
      rows: [{ id: "ent_items:a", name: "张三", amount: 100, created_at: "x" }],
    });
    await store.loadWorkbook("workbook:wb1");
    snapshots.length = 0;

    const pending = store.reloadRows();

    expect(snapshots.length).toBeGreaterThan(0);
    expect(snapshots.every((snapshot) => snapshot.loading === false)).toBe(true);
    await pending;
    expect(store.loading).toBe(false);
    expect(snapshots.every((snapshot) => snapshot.loading === false)).toBe(true);
  });

  test("没有 sheet：error 提示且 rows 空", async () => {
    const { store } = setup({ sheets: [] });
    await store.loadWorkbook("workbook:empty");
    expect(store.error).not.toBeNull();
    expect(store.rows).toEqual([]);
    expect(store.confirmedNoSheets).toBe(true);
  });

  test("first failed sheet read is not a confirmed empty workbook; repeated full read recovers", async () => {
    const { store, rec } = setup({ failFirstSheetList: true, rows: [{ id: "ent_items:a", name: "Fixture", amount: 12 }] });
    await store.loadWorkbook("workbook:wb1");
    expect(store.error).toContain("Synthetic ordinary read unavailable");
    expect(store.confirmedNoSheets).toBe(false);
    expect(store.loading).toBe(false);
    expect(rec.live).toBeNull();
    const before = rec.queries.length;
    await store.reloadRows();
    expect(rec.queries).toHaveLength(before); // row refresh alone cannot retry the missing runtime
    await store.retryWorkbookRead("workbook:wb1");
    expect(store.error).toBeNull();
    expect(store.activeSheetId).toBe("sheet:s1");
    expect(store.rows).toHaveLength(1);
    expect(store.confirmedNoSheets).toBe(false);
    expect(rec.live).not.toBeNull();
    expect(rec.creates).toHaveLength(0);
    expect(rec.updates).toHaveLength(0);
    expect(rec.deletes).toHaveLength(0);
    expect(rec.transactions).toBe(0);
  });

  test("normal row reread retry keeps the same unsaved draft and existing runtime subscription", async () => {
    const { store, conn, rec } = setup({ rows: [{ id: "ent_items:a", name: "Fixture", amount: 12 }] });
    await store.loadWorkbook("workbook:wb1");
    const [draft] = store.insertBlankRows(null, 1, "end");
    expect(store.pendingDraftCount).toBe(1);
    const live = rec.live;
    const original = conn.query;
    let rejectNext = true;
    conn.query = (async (sql: string, bindings?: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
      if (rejectNext && /SELECT \* FROM type::table/iu.test(sql)) {
        rejectNext = false;
        throw new Error("Synthetic ordinary row read unavailable");
      }
      return original(sql, bindings, options);
    }) as SurrealConn["query"];
    await store.reloadRows();
    expect(rejectNext).toBe(false);
    // The existing runtime normalizes an unknown transport exception; the
    // editor's new read notice is localized separately, without changing
    // the shared write-result classifier.
    expect(store.error).toBe(writeIssueText({ code: "unknown" }, currentLocale.current));
    await store.retryWorkbookRead("workbook:wb1");
    expect(store.error).toBeNull();
    expect(store.pendingDraftCount).toBe(1);
    expect(store.rows.some(row => row.id === draft)).toBe(true);
    expect(rec.live).toBe(live);
    expect(rec.creates).toHaveLength(0);
    expect(rec.updates).toHaveLength(0);
    expect(rec.deletes).toHaveLength(0);
  });

  test("a superseded workbook metadata read is canceled and its late response cannot replace the current read", async () => {
    const { store, conn } = setup({ rows: [{ id: "ent_items:a", name: "Fixture", amount: 12 }] });
    const original = conn.query;
    let signal: AbortSignal | undefined;
    let complete!: (rows: unknown[]) => void;
    const late = new Promise<unknown[]>(resolve => { complete = resolve; });
    let first = true;
    conn.query = (async (sql: string, bindings?: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
      if (first && /FROM sheet WHERE workbook/iu.test(sql)) {
        first = false;
        signal = options?.signal;
        return late;
      }
      return original(sql, bindings, options);
    }) as SurrealConn["query"];
    const previous = store.loadWorkbook("workbook:wb1");
    expect(signal).toBeInstanceOf(AbortSignal);
    await store.loadWorkbook("workbook:wb1");
    expect(signal!.aborted).toBe(true);
    expect(store.activeSheetId).toBe("sheet:s1");
    complete([]);
    await previous;
    expect(store.activeSheetId).toBe("sheet:s1");
    expect(store.confirmedNoSheets).toBe(false);
    expect(store.rows).toHaveLength(1);
  });

  test("sheet 列表派生进 store.sheets 并随快照发出（供 nav/topbar 消费）", async () => {
    const { store, snapshots } = setup({
      sheets: [
        sheetRecord({ id: "sheet:s1", label: "工作表 1" }),
        sheetRecord({ id: "sheet:s2", label: "工作表 2" }),
      ],
    });
    await store.loadWorkbook("workbook:wb1");

    expect(store.sheets.map((s) => s.id)).toEqual(["sheet:s1", "sheet:s2"]);
    expect(store.sheets.map((s) => s.label)).toEqual(["工作表 1", "工作表 2"]);
    const last = snapshots.at(-1)!;
    expect(last.sheets.map((s) => s.id)).toEqual(["sheet:s1", "sheet:s2"]);
  });

  test("读取 workbook 名称：store.workbook = {id, name} 并随快照发出（AI 快照 / Topbar 消费）", async () => {
    const { store, rec, snapshots } = setup({ workbookName: "项目台账" });

    await store.loadWorkbook("workbook:wb1");

    expect(store.workbook).toEqual({ id: "workbook:wb1", name: "项目台账" });
    expect(snapshots.at(-1)!.workbook).toEqual({ id: "workbook:wb1", name: "项目台账" });
    // workbook record 绑定同 sheet 查询：必须包成 RecordId，不能是裸 string。
    const wbQuery = rec.queries.find((q) => /SELECT name.*FROM/i.test(q.sql))!;
    expect((wbQuery.bindings as { wb: unknown }).wb).toBeInstanceOf(StringRecordId);
  });

  test("读取工作簿模板引用与数据表稳定模板 key，供 AI 快捷任务随上下文切换", async () => {
    const { store } = setup({
      workbookTemplateRef: "workbook_template:operations",
      sheets: [sheetRecord({ template_sheet_key: "items" })],
    });

    await store.loadWorkbook("workbook:wb1");

    expect(store.workbook).toEqual({
      id: "workbook:wb1",
      name: "项目台账",
      templateRef: "workbook_template:operations",
    });
    expect(store.sheets[0]?.templateSheetKey).toBe("items");
  });

  test("reset 后 workbook 清空（离开工作簿不残留旧上下文）", async () => {
    const { store } = setup({ workbookName: "项目台账" });
    await store.loadWorkbook("workbook:wb1");
    expect(store.workbook).not.toBeNull();

    store.reset();

    expect(store.workbook).toBeNull();
  });
});

describe("renameWorkbook / renameSheet — 结构名称直连更新", () => {
  test("renameWorkbook 更新 workbook.name 并同步当前 workbook 元数据", async () => {
    const { store, rec, snapshots } = setup({ workbookName: "项目台账" });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.renameWorkbook("项目总表");

    expect(ok).toBe(true);
    expect(rec.updates.at(-1)).toEqual({ id: "workbook:wb1", patch: { name: "项目总表" } });
    expect(store.workbook).toEqual({ id: "workbook:wb1", name: "项目总表" });
    expect(snapshots.at(-1)!.workbook).toEqual({ id: "workbook:wb1", name: "项目总表" });
    expect(store.saveError).toBeNull();
  });

  test("renameSheet 更新 sheet.label，当前 sheet 与 sheets 快照保持一致", async () => {
    const { store, rec, snapshots } = setup({
      sheets: [
        sheetRecord({ id: "sheet:s1", label: "工作表 1" }),
        sheetRecord({ id: "sheet:s2", label: "工作表 2" }),
      ],
    });
    await store.loadWorkbook("workbook:wb1", "sheet:s2");

    const ok = await store.renameSheet("sheet:s2", "事项明细");

    expect(ok).toBe(true);
    expect(rec.updates.at(-1)).toEqual({ id: "sheet:s2", patch: { label: "事项明细" } });
    expect(store.sheets.map((s) => s.label)).toEqual(["工作表 1", "事项明细"]);
    expect(snapshots.at(-1)!.sheets.map((s) => s.label)).toEqual(["工作表 1", "事项明细"]);
    expect(store.saveError).toBeNull();
  });

  test("引擎拒绝改名时返回 false，保留旧名称并写入 saveError", async () => {
    const { store, rec } = setup({
      workbookName: "项目台账",
      updateThrows: new Error("permission denied"),
    });
    await store.loadWorkbook("workbook:wb1");

    expect(await store.renameWorkbook("项目总表")).toBe(false);
    expect(await store.renameSheet("sheet:s1", "事项明细")).toBe(false);

    expect(rec.updates).toHaveLength(0);
    expect(store.workbook?.name).toBe("项目台账");
    expect(store.sheets[0].label).toBe("工作表 1");
    expect(store.saveError).toContain("只有管理员能改表结构");
    expect(store.saveIssue).toEqual({ code: "structure-denied" });
  });

  test("参与者从添加字段入口获得顶栏说明，不调用 DDL", async () => {
    const { store, rec, snapshots } = setup();
    await store.loadWorkbook("workbook:wb1");
    const before = rec.queries.length;
    store.blockAddField();
    expect(rec.queries).toHaveLength(before);
    expect(rec.transactions).toBe(0);
    expect(snapshots.at(-1)?.saveIssue).toEqual({ code: "add-field-denied" });
    store.blockAddField(true);
    expect(snapshots.at(-1)?.saveIssue).toEqual({ code: "add-field-lapsed" });
    store.reset();
    expect(store.saveIssue).toBeNull();
  });
});

describe("saveRows — 持久化行直连 UPDATE/CREATE", () => {
  test("带 id 走 updateRecord，合并进 rows", async () => {
    const { store, rec } = setup({ rows: [{ id: "ent_items:a", name: "张三", amount: 100 }] });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.saveRows([{ id: "ent_items:a", values: { amount: 200 } }]);

    expect(ok).toBe(true);
    // 完整记录只用于校验；数据库 MERGE 只写用户实际修改的字段，避免覆盖协作者的新值。
    expect(rec.updates).toEqual([{ id: "ent_items:a", patch: { amount: 200 } }]);
  });

  test("校验失败（必填 name 缺）→ saveError 且不写库", async () => {
    const { store, rec } = setup();
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.saveRows([{ values: { amount: 5 } }]);

    expect(ok).toBe(false);
    expect(store.saveError).not.toBeNull();
    expect(rec.creates).toHaveLength(0);
  });
});

describe("saveRows — 同格并发冲突用户选择", () => {
  async function seedConflict() {
    const fixture = setup({ rows: [{ id: "ent_items:a", name: "甲", amount: 1 }] });
    await fixture.store.loadWorkbook("workbook:wb1");
    fixture.setRows([{ id: "ent_items:a", name: "别人先写", amount: 1, updated_by_name: "乙" }]);
    const ok = await fixture.store.saveRows([{
      id: "ent_items:a",
      values: { name: "我的值" },
      baseValues: { name: "甲" },
    }]);
    expect(ok).toBe(false);
    expect(fixture.store.saveConflict).toMatchObject({
      recordId: "ent_items:a",
      fieldKey: "name",
      fieldLabel: "名称",
      currentValue: "别人先写",
      attemptedValue: "我的值",
      actorName: "乙",
    });
    expect(fixture.rec.updates).toEqual([]);
    return fixture;
  }

  test("冲突时暴露当前值/你的值/修改者，不写库", async () => {
    await seedConflict();
  });

  test("saveFromSource 携带网格隐藏编辑锚点并触发冲突", async () => {
    const { store, rec, setRows } = setup({ rows: [{ id: "ent_items:a", name: "甲", amount: 1 }] });
    await store.loadWorkbook("workbook:wb1");
    setRows([{ id: "ent_items:a", name: "别人先写", amount: 1, updated_by_name: "乙" }]);

    const ok = await store.saveFromSource([{ _id: "ent_items:a", name: "我的值", amount: 1, __baseValues: { name: "甲" } }]);

    expect(ok).toBe(false);
    expect(store.saveConflict).toMatchObject({ currentValue: "别人先写", attemptedValue: "我的值" });
    expect(store.saveIssue).toEqual({ code: "cell-conflict" });
    const update = rec.queries.find(({ sql }) => /^UPDATE ONLY \$record SET/i.test(sql));
    expect(update?.bindings).toMatchObject({ v0: "我的值", e0: "甲" });
    expect(update?.sql).not.toContain("__baseValues");
  });

  test("用户选择用我的值覆盖后重新提交成功", async () => {
    const { store, rec } = await seedConflict();

    const ok = await store.overwriteSaveConflict();

    expect(ok).toBe(true);
    expect(store.saveConflict).toBeNull();
    expect(rec.updates).toEqual([{ id: "ent_items:a", patch: { name: "我的值" } }]);
  });

  test("用户选择保留当前值后重查权威行，自己的未保存值被丢弃", async () => {
    const { store, rec } = await seedConflict();
    expect(store.saveError).not.toBeNull();

    await store.keepSaveConflict();

    expect(store.saveConflict).toBeNull();
    expect(store.saveError).toBeNull();
    expect(rec.updates).toEqual([]);
    expect(store.rows).toEqual([{ id: "ent_items:a", values: expect.objectContaining({ name: "别人先写" }) }]);
  });
});

describe("deleteRows — 持久化删 DELETE，draft 本地丢弃", () => {
  test("持久化 id 走 deleteRecord 并从 rows 移除", async () => {
    const { store, rec } = setup({ rows: [{ id: "ent_items:a", name: "甲" }, { id: "ent_items:b", name: "乙" }] });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.deleteRows(["ent_items:a"]);

    expect(ok).toBe(true);
    expect(rec.deletes).toEqual(["ent_items:a"]);
    expect(store.rows.map((r) => r.id)).toEqual(["ent_items:b"]);
  });

  test("draft id 不下发删除，仅本地移除", async () => {
    const { store, rec } = setup({ rows: [{ id: "ent_items:a", name: "甲" }] });
    await store.loadWorkbook("workbook:wb1");
    store.insertBlankRows(null, 1, "end");
    const draftId = store.rows[store.rows.length - 1].id;

    const ok = await store.deleteRows([draftId]);

    expect(ok).toBe(true);
    expect(rec.deletes).toHaveLength(0);
    expect(store.rows.map((r) => r.id)).toEqual(["ent_items:a"]);
  });
});

describe("draft 晋升 — saveFromSource 把填齐的 draft 写库换真实 id", () => {
  test("draft 必填填齐 → createRecord 晋升，draft id 换成真实 id", async () => {
    const { store, rec } = setup({ rows: [] });
    await store.loadWorkbook("workbook:wb1");
    store.insertBlankRows(null, 1, "end");
    const draftId = store.rows[0].id;

    await store.saveFromSource([{ _id: draftId, name: "新行", amount: 9 }]);

    expect(rec.creates).toHaveLength(1);
    expect(rec.creates[0].data).toMatchObject({ name: "新行", amount: 9 });
    expect(store.rows.map((r) => r.id)).toEqual([expect.stringMatching(/^ent_items:new_[a-f0-9]{32}$/u)]);
    expect(store.pendingDraftCount).toBe(0);
  });

  test("draft 必填没填齐 → 不写库，留作 draft", async () => {
    const { store, rec } = setup({ rows: [] });
    await store.loadWorkbook("workbook:wb1");
    store.insertBlankRows(null, 1, "end");
    const draftId = store.rows[0].id;

    await store.saveFromSource([{ _id: draftId, amount: 9 }]);

    expect(rec.creates).toHaveLength(0);
    expect(store.pendingDraftCount).toBe(1);
  });
});

describe("粘贴溢出补行 — insertBlankRows 返回 id + 回填后 diff 认领", () => {
  test("insertBlankRows 返回新建草稿 id（顺序与插入一致）", async () => {
    const { store } = setup({ rows: [{ id: "ent_items:a", name: "甲" }] });
    await store.loadWorkbook("workbook:wb1");

    const ids = store.insertBlankRows(null, 2, "end");

    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^__draft:/);
    expect(store.rows.slice(-2).map((r) => r.id)).toEqual(ids);
  });

  test("溢出行回填 id 后 saveFromSource 把粘贴值晋升为真实记录", async () => {
    const { store, rec } = setup({ rows: [{ id: "ent_items:a", name: "甲", amount: 1 }] });
    await store.loadWorkbook("workbook:wb1");
    // 模拟 afterPaste：grid 内部 source 末尾两行是插件补的裸行（无 _id），粘贴值已写入
    const pasted = [
      { _id: "ent_items:a", name: "甲", amount: 1 },
      { name: "乙", amount: 2 },
      { name: "丙", amount: 3 },
    ];
    const overflowRows = pasted.filter((r) => r._id == null);
    const ids = store.insertBlankRows(null, overflowRows.length, "end");
    overflowRows.forEach((row, index) => {
      (row as Record<string, unknown>)._id = ids[index];
    });

    const ok = await store.saveFromSource(pasted as Array<Record<string, unknown>>);

    expect(ok).toBe(true);
    expect(rec.creates).toHaveLength(2);
    expect(rec.creates[0].data).toMatchObject({ name: "乙", amount: 2 });
    expect(rec.creates[1].data).toMatchObject({ name: "丙", amount: 3 });
    expect(store.rows).toHaveLength(3);
    expect(store.pendingDraftCount).toBe(0);
  });

  test("批量溢出草稿在同一 LIVE 暂停期间全部晋升，失败也不显示已保存", async () => {
    const { store, conn, rec } = setup({ rows: [] });
    await store.loadWorkbook("workbook:wb1");
    const ids = store.insertBlankRows(null, 20, "end");
    let paused = false;
    let pauses = 0;
    const create = conn.createRecord.bind(conn);
    conn.withBulkWrites = async (run) => {
      pauses++;
      paused = true;
      try { return await run(); } finally { paused = false; }
    };
    conn.createRecord = (async (table, data, key) => {
      expect(paused).toBe(true);
      if (data.amount === 5) throw Object.assign(new Error("synthetic write refused"), { kind: "Thrown" });
      return create(table, data, key);
    }) as SurrealConn["createRecord"];
    const inputs = ids.map((id, i) => ({ _id: id, name: `合成 ${i}`, amount: i }));
    expect(await store.saveFromSource(inputs)).toBe(false);
    expect(pauses).toBe(1);
    expect(rec.creates).toHaveLength(19);
    expect(store.pendingDraftCount).toBe(1);
    expect(store.saveError).toContain("数据库拒绝");
    expect(store.saveError).not.toContain("synthetic write refused");
    expect(store.saveIssue).toEqual({ code: "rejected", savedRows: 19 });
    expect(paused).toBe(false);
  });

  test("溢出行粘贴值未达必填 → 留作 draft 不丢数据", async () => {
    const { store, rec } = setup({ rows: [] });
    await store.loadWorkbook("workbook:wb1");
    const pasted = [{ amount: 5 }];
    const ids = store.insertBlankRows(null, 1, "end");
    (pasted[0] as Record<string, unknown>)._id = ids[0];

    await store.saveFromSource(pasted as Array<Record<string, unknown>>);

    expect(rec.creates).toHaveLength(0);
    expect(store.pendingDraftCount).toBe(1);
    // 粘贴值留在 draft 里不丢
    expect(store.rows[0].values.amount).toBe(5);
  });
});

describe("viewParams 变更 → reloadRows 重新查询", () => {
  test("setFilters 把过滤编进 SELECT 并刷新 rows", async () => {
    const { store, rec } = setup({ rows: [{ id: "ent_items:a", name: "张三" }] });
    await store.loadWorkbook("workbook:wb1");
    const before = rec.queries.length;

    await store.setFilters([{ key: "name", op: "eq", value: "张三" }]);

    const reload = rec.queries[rec.queries.length - 1];
    expect(rec.queries.length).toBeGreaterThan(before);
    expect(reload.sql).toContain("WHERE name = $f0");
    expect(reload.bindings).toMatchObject({ f0: "张三" });
    expect(store.viewParams.filters).toEqual([{ key: "name", op: "eq", value: "张三" }]);
  });

  test("setHiddenFields 只改视图参数，不重新查询；visibleColumns 反映隐藏", async () => {
    const { store, rec } = setup({ rows: [] });
    await store.loadWorkbook("workbook:wb1");
    const before = rec.queries.length;

    store.setHiddenFields(["amount"]);

    expect(rec.queries.length).toBe(before);
    expect(store.tableViewAdapter.visibleColumns.map((c) => c.key)).toEqual(["name"]);
  });
});

describe("LIVE 推送驱动 rows", () => {
  test("CREATE/UPDATE upsert，DELETE 移除", async () => {
    const rows = [{ id: "ent_items:a", name: "甲" }];
    const { store, rec } = setup({ rows });
    await store.loadWorkbook("workbook:wb1");

    rec.live?.({ action: "UPDATE", value: { id: "ent_items:a", name: "甲改" } });
    expect(store.rows.find((r) => r.id === "ent_items:a")?.values.name).toBe("甲改");

    const created = { id: "ent_items:c", name: "丙" };
    rows.push(created);
    rec.live?.({ action: "CREATE", value: created });
    await Bun.sleep(50);
    expect(store.rows.map((r) => r.id)).toContain("ent_items:c");

    rec.live?.({ action: "DELETE", value: { id: "ent_items:a" } });
    expect(store.rows.map((r) => r.id)).not.toContain("ent_items:a");
    store.reset();
  });
});

describe("reset — 切 workspace 时清空并退订 LIVE", () => {
  test("reset 后状态归零，且 LIVE 已退订", async () => {
    let unsubbed = false;
    const { store } = setupWithUnsub(() => {
      unsubbed = true;
    });
    await store.loadWorkbook("workbook:wb1");
    store.insertBlankRows(null, 1, "end");

    store.reset();

    expect(store.activeSheetId).toBeNull();
    expect(store.rows).toEqual([]);
    expect(store.columns).toEqual([]);
    expect(store.pendingDraftCount).toBe(0);
    expect(unsubbed).toBe(true);
  });
});

function setupWithUnsub(onUnsub: () => void) {
  const sheets = [sheetRecord()];
  const conn: SurrealConn = {
    status: "connected",
    connect: async () => true,
    authenticate: async () => ({}),
    use: async () => ({}),
    close: async () => true,
    subscribe: () => () => {},
    query: (async (sql: string) => (/FROM sheet/i.test(sql) ? sheets : [])) as SurrealConn["query"],
    queryRaw: async () => [],
    liveTable: (async () => onUnsub) as SurrealConn["liveTable"],
    updateRecord: (async (_id: string, patch: Record<string, unknown>) => patch) as SurrealConn["updateRecord"],
    createRecord: (async (_t: string, data: Record<string, unknown>) => data) as SurrealConn["createRecord"],
    deleteRecord: (async () => ({})) as SurrealConn["deleteRecord"],
    transaction: (async (run: (tx: SurrealConn) => Promise<unknown>) => run(conn)) as SurrealConn["transaction"],
  };
  const store = createEditorStore({ getConn: () => conn });
  return { store, conn };
}

describe("updateFields — 字段集合 DDL 编排（浏览器直连，替代 legacy updateSheetFields RPC）", () => {
  test("成功：保留/新增列 OVERWRITE、column_defs 写回，内存 columns/sheets/rows 同步", async () => {
    const { store, rec } = setup({
      rows: [{ id: "ent_items:a", name: "张三", amount: 100 }],
    });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.updateFields([
      { key: "name", label: "名称", fieldType: "text", required: true },
      { key: "amount", label: "金额", fieldType: "decimal" },
      { key: "note", label: "备注", fieldType: "text" },
    ]);

    expect(ok).toBe(true);
    const ddl = rec.queries.map((q) => q.sql).filter((s) => /DEFINE FIELD|REMOVE FIELD/.test(s));
    expect(ddl).toEqual([
      expect.stringContaining("DEFINE FIELD OVERWRITE name ON TABLE ent_items"),
      expect.stringContaining("DEFINE FIELD OVERWRITE amount ON TABLE ent_items"),
      expect.stringContaining("DEFINE FIELD OVERWRITE note ON TABLE ent_items"),
    ]);
    expect(rec.updates).toHaveLength(1);
    expect(rec.updates[0].id).toBe("sheet:s1");
    expect((rec.updates[0].patch.column_defs as Array<{ key: string }>).map((d) => d.key)).toEqual(["name", "amount", "note"]);

    expect(store.columns.map((c) => c.key)).toEqual(["name", "amount", "note"]);
    expect(store.sheets[0].columns.map((c) => c.key)).toEqual(["name", "amount", "note"]);
    expect(store.rows[0].values).toEqual({ name: "张三", amount: 100 });
    expect(store.saveError).toBeNull();
  });
});

describe("updateFields — 引擎拒绝（普通成员无 DDL 权限）", () => {
  test("saveError 给出中文提示，内存 columns / rows 不变", async () => {
    const { store, conn, rec } = setup({
      rows: [{ id: "ent_items:a", name: "张三", amount: 100 }],
    });
    await store.loadWorkbook("workbook:wb1");

    const originalQuery = conn.query.bind(conn);
    conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
      if (/DEFINE FIELD/.test(sql)) {
        throw new Error("IAM error: Not enough permissions to perform this action");
      }
      return originalQuery(sql, bindings);
    }) as SurrealConn["query"];

    const ok = await store.updateFields([
      { key: "name", label: "名称", fieldType: "text", required: true },
      { key: "amount", label: "金额", fieldType: "decimal" },
    ]);

    expect(ok).toBe(false);
    expect(store.saveError).toContain("只有管理员能改表结构");
    expect(store.saveIssue).toEqual({ code: "structure-denied" });
    expect(store.columns.map((c) => c.key)).toEqual(["name", "amount"]);
    expect(store.rows[0].values).toEqual({ name: "张三", amount: 100 });
    expect(rec.updates).toHaveLength(0);
  });
});

describe("addField / removeFieldByKey / reorderFields — 字段编排入口", () => {
  test("addField：列尾追加默认文本字段，key/label 避让已有冲突", async () => {
    const { store } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_3", label: "字段3", field_type: "text" },
          { key: "amount", label: "金额", field_type: "decimal" },
        ],
      })],
    });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.addField();

    expect(ok).toBe(true);
    expect(store.columns.map((c) => c.key)).toEqual(["field_3", "amount", "field_4"]);
    const added = store.columns[2];
    expect(added.label).toBe("字段4");
    expect(added.fieldType).toBe("text");
    expect(added.required).toBe(false);
  });

  test("removeFieldByKey：正常删除；仅剩一列时拒绝并报错", async () => {
    const { store, rec } = setup();
    await store.loadWorkbook("workbook:wb1");

    expect(await store.removeFieldByKey("amount")).toBe(true);
    expect(store.columns.map((c) => c.key)).toEqual(["name"]);
    expect(rec.queries.some((q) => q.sql === "REMOVE FIELD IF EXISTS amount ON TABLE ent_items")).toBe(true);

    expect(await store.removeFieldByKey("name")).toBe(false);
    expect(store.saveError).toContain("至少保留一个字段");
    expect(store.columns.map((c) => c.key)).toEqual(["name"]);
  });

  test("reorderFields：按 key 顺序重排并持久化；同序短路不发请求", async () => {
    const { store, rec } = setup();
    await store.loadWorkbook("workbook:wb1");
    const before = rec.updates.length;

    expect(await store.reorderFields(["amount", "name"])).toBe(true);
    expect(store.columns.map((c) => c.key)).toEqual(["amount", "name"]);
    expect(rec.updates.length).toBe(before + 1);

    // 同序：直接成功，不再发 DDL / column_defs 更新。
    expect(await store.reorderFields(["amount", "name"])).toBe(true);
    expect(rec.updates.length).toBe(before + 1);
  });
});

describe("writeRecordPatch / writeRecordProposal — 提案 values 字段名归一", () => {
  test("values 用列 label 时按当前列定义归一到存储 key 再写库", async () => {
    const { store, rec } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "状态", field_type: "single_select" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "在职" }],
    });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.writeRecordPatch("sheet:s1", "ent_items:m1", { 状态: "离职" });

    expect(ok).toEqual({ ok: true });
    expect(rec.updates).toEqual([{ id: "ent_items:m1", patch: { field_2: "离职" } }]);
  });

  test("精确 key 优先：不会被其他列的同名 label 劫持", async () => {
    const { store, rec } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "field_1", field_type: "text" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "乙" }],
    });
    await store.loadWorkbook("workbook:wb1");

    expect(await store.writeRecordPatch("sheet:s1", "ent_items:m1", { field_1: "新标题" })).toEqual({ ok: true });
    expect(rec.updates).toEqual([{ id: "ent_items:m1", patch: { field_1: "新标题" } }]);
  });

  test("唯一 label 可归一，重复 label 拒绝且不调用数据库", async () => {
    const { store, rec } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "状态", field_type: "text" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "乙" }],
    });
    await store.loadWorkbook("workbook:wb1");

    expect(await store.writeRecordPatch("sheet:s1", "ent_items:m1", { 状态: "新状态" })).toEqual({ ok: true });
    expect(rec.updates).toEqual([{ id: "ent_items:m1", patch: { field_2: "新状态" } }]);

    const ambiguous = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "重复", field_type: "text" },
          { key: "field_2", label: "重复", field_type: "text" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "乙" }],
    });
    await ambiguous.store.loadWorkbook("workbook:wb1");
    expect(await ambiguous.store.writeRecordPatch("sheet:s1", "ent_items:m1", { 重复: "不确定" })).toMatchObject({ ok: false });
    expect(ambiguous.rec.updates).toEqual([]);
  });

  test("key 与 label 归一到同一目标时拒绝整个 proposal 写入", async () => {
    const { store, rec } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "状态", field_type: "text" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "乙" }],
    });
    await store.loadWorkbook("workbook:wb1");

    expect(await store.writeRecordProposal(
      { type: "record-write-proposal", operation: "update", sheetId: "sheet:s1", recordId: "ent_items:m1", proposals: [] },
      { field_1: "按 key", 标题: "按 label" },
    )).toMatchObject({ ok: false });
    expect(rec.updates).toEqual([]);
  });

  test("record-write-proposal update：label/key 混合 values 统一归一到存储 key", async () => {
    const { store, rec } = setup({
      sheets: [sheetRecord({
        column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "状态", field_type: "single_select" },
        ],
      })],
      rows: [{ id: "ent_items:m1", field_1: "甲", field_2: "在职" }],
    });
    await store.loadWorkbook("workbook:wb1");

    const ok = await store.writeRecordProposal(
      { type: "record-write-proposal", operation: "update", sheetId: "sheet:s1", recordId: "ent_items:m1", proposals: [] },
      { 状态: "离职", field_1: "乙" },
    );

    expect(ok).toEqual({ ok: true });
    expect(rec.updates).toEqual([{ id: "ent_items:m1", patch: { field_2: "离职", field_1: "乙" } }]);
  });
});

// 三条公开写入路径共享同一语义，避免只测 helper 或单个入口掩盖误写。
for (const mode of ["patch", "update", "create"] as const) {
  describe(`提案字段安全写入 — ${mode}`, () => {
    async function setupWrite() {
      const h = setup({
        sheets: [sheetRecord({ column_defs: [
          { key: "field_1", label: "标题", field_type: "text" },
          { key: "field_2", label: "status", field_type: "text" },
          { key: "field_3", label: "field_1", field_type: "text" },
          { key: "field_4", label: "重复", field_type: "text" },
          { key: "field_5", label: "重复", field_type: "text" },
        ] })],
        rows: [{ id: "ent_items:m1", field_1: "旧标题", field_2: "旧状态", field_3: "未接受" }],
      });
      await h.store.loadWorkbook("workbook:wb1");
      const proposal: RecordWriteProposal = {
        type: "record-write-proposal",
        operation: mode === "create" ? "create" : "update",
        sheetId: "sheet:s1",
        ...(mode === "create" ? {} : { recordId: "ent_items:m1" }),
        proposals: [],
      };
      const queriesBefore = h.rec.queries.length;
      const transactionsBefore = h.rec.transactions;
      return {
        ...h,
        proposal,
        write: (values: Record<string, unknown>) => mode === "patch"
          ? h.store.writeRecordPatch("sheet:s1", "ent_items:m1", values)
          : h.store.writeRecordProposal(proposal, values),
        expectNoDatabaseCalls: () => {
          expect(h.rec.queries).toHaveLength(queriesBefore);
          expect(h.rec.transactions).toBe(transactionsBefore);
          expect(h.rec.updates).toEqual([]);
          expect(h.rec.creates).toEqual([]);
          expect(h.rec.deletes).toEqual([]);
        },
        expectWritten: (values: Record<string, unknown>) => {
          if (mode === "create") {
            expect(h.rec.creates).toEqual([{ table: "ent_items", data: values }]);
            expect(h.rec.updates).toEqual([]);
          } else {
            expect(h.rec.updates).toEqual([{ id: "ent_items:m1", patch: values }]);
            expect(h.rec.creates).toEqual([]);
          }
          expect(h.rec.deletes).toEqual([]);
        },
      };
    }

    test("精确 key 不被另一列 label 劫持", async () => {
      const h = await setupWrite();
      expect(await h.write({ field_1: "新标题" })).toEqual({ ok: true });
      h.expectWritten({ field_1: "新标题" });
    });

    test("唯一 status label 归一到 field_2", async () => {
      const h = await setupWrite();
      expect(await h.write({ status: "已完成" })).toEqual({ ok: true });
      h.expectWritten({ field_2: "已完成" });
    });

    test("重复 label 与合法字段混合时整次拒绝，数据库零调用", async () => {
      const h = await setupWrite();
      expect(await h.write({ field_2: "合法值", 重复: "歧义值" })).toMatchObject({ ok: false });
      h.expectNoDatabaseCalls();
    });

    for (const labelFirst of [false, true]) {
      test(`key/label 混合目标冲突整次拒绝，数据库零调用（labelFirst=${labelFirst}）`, async () => {
        const h = await setupWrite();
        const conflict: Record<string, unknown> = labelFirst
          ? { 标题: "按 label", field_1: "按 key" }
          : { field_1: "按 key", 标题: "按 label" };
        expect(await h.write({ field_2: "合法值", ...conflict })).toMatchObject({ ok: false });
        h.expectNoDatabaseCalls();
      });
    }

    test("真实确认卡经公开接口：确认前零写入，部分确认仅写接受的字段", async () => {
      const h = await setupWrite();
      const proposals: RecordWriteProposal["proposals"] = [
        { field: "field_1", currentValue: "旧标题", suggestedValue: "已接受标题", basis: "用户确认", confidence: "high" },
        { field: "status", currentValue: "旧状态", suggestedValue: "不应写入", basis: "用户忽略", confidence: "high" },
      ];
      const proposal: RowPatchProposal | RecordWriteProposal = mode === "patch"
        ? { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "ent_items:m1", proposals }
        : { ...h.proposal, proposals };
      const resumes: RowPatchResumeDecision[] = [];
      const card = createRowPatchCard({
        proposal,
        write: h.write,
        resume: async (decision) => { resumes.push(decision); },
      });
      h.expectNoDatabaseCalls();
      card.setAccepted(1, false);
      h.expectNoDatabaseCalls();
      expect(resumes).toEqual([]);
      await card.confirm();
      h.expectWritten({ field_1: "已接受标题" });
      expect(card.snapshot().status).toBe("done");
      expect(resumes).toEqual([{ kind: "write-confirmed" }]);
    });

    test("经工具归一后同 key 重复提案：卡层整笔拒绝，数据库零调用零 resume", async () => {
      const h = await setupWrite();
      const proposals: RecordWriteProposal["proposals"] = [
        { field: "field_1", currentValue: "旧标题", suggestedValue: "按 key 值", basis: "用户确认", confidence: "high" },
        { field: "field_1", currentValue: "旧标题", suggestedValue: "label 归一值", basis: "归一后同 key", confidence: "medium" },
      ];
      const proposal: RowPatchProposal | RecordWriteProposal = mode === "patch"
        ? { type: "row-patch-proposal", sheetId: "sheet:s1", recordId: "ent_items:m1", proposals }
        : { ...h.proposal, proposals };
      const resumes: RowPatchResumeDecision[] = [];
      const card = createRowPatchCard({
        proposal,
        write: h.write,
        resume: async (decision) => { resumes.push(decision); },
      });
      await card.confirm();

      h.expectNoDatabaseCalls();
      expect(resumes).toEqual([]);
      expect(card.snapshot().status).toBe("error");
      expect(card.snapshot().error).toContain("重复字段「field_1」");
      expect(card.snapshot().writeCommitted).toBe(false);
    });
  });
}


test("a retired workbook ignores a late ordinary edit result after restoration", async () => {
  const { store, conn, setRows } = setup({ rows: [{ id: "ent_items:a", name: "Before" }] });
  await store.loadWorkbook("workbook:wb1");
  const originalQuery = conn.query;
  let started!: () => void;
  let finish!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
    if (/^UPDATE ONLY \$record SET/i.test(sql)) {
      started();
      await pending;
      return [{ id: "ent_items:a", name: "Late result" }];
    }
    return originalQuery(sql, bindings);
  }) as SurrealConn["query"];
  const oldEdit = store.saveRows([{ id: "ent_items:a", values: { name: "Late result" } }]);
  await dispatched;
  store.reset(true);
  setRows([{ id: "ent_items:a", name: "Restored state" }]);
  await store.loadWorkbook("workbook:wb1");
  expect(store.rows[0]?.values.name).toBe("Restored state");
  finish();
  expect(await oldEdit).toBe(false);
  expect(store.rows[0]?.values.name).toBe("Restored state");
  expect(store.saveError).toBeNull();
  expect(store.saving).toBe(false);
});

test("unfinished new row restores in the same workbook and filling it creates exactly one record", async () => {
  let captured: RowDraftSnapshot = { draftsBySheet: {}, pendingCreatesBySheet: new Map() };
  const persistence: RowDraftPersistence = {
    namespace: () => "synthetic-session-workspace",
    load: () => captured,
    save: (_scope, _workbook, _sheets, snapshot) => {
      captured = {
        draftsBySheet: structuredClone(snapshot.draftsBySheet),
        pendingCreatesBySheet: structuredClone(snapshot.pendingCreatesBySheet),
      };
      return true;
    },
  };
  const { store, rec, snapshots } = setup({
    sheets: [sheetRecord({ column_defs: [
      { key: "name", label: "Name", field_type: "text", required: true },
      { key: "amount", label: "Amount", field_type: "decimal", required: true },
    ] })],
    rowDraftPersistence: persistence,
    persistCreates: true,
  });
  await store.loadWorkbook("workbook:wb1");
  const [draftId] = store.insertBlankRows(null, 1, "end");
  expect(await store.saveFromSource([{ _id: draftId, name: "Synthetic new row", amount: null }])).toBe(true);
  expect(rec.creates).toHaveLength(0);
  expect(captured.draftsBySheet["sheet:s1"]?.[0]).toMatchObject({ id: draftId, values: { name: "Synthetic new row" } });
  expect(snapshots.at(-1)?.draftPersistenceFailed).toBe(false);
  store.reset();
  await store.loadWorkbook("workbook:wb1");
  expect(store.rows[0]).toMatchObject({ id: draftId, values: { name: "Synthetic new row" } });
  expect(store.pendingDraftCount).toBe(1);
  expect(await store.saveFromSource([{ _id: draftId, name: "Synthetic new row", amount: 9 }])).toBe(true);
  expect(rec.creates).toHaveLength(1);
  expect(store.pendingDraftCount).toBe(0);
  expect(captured.draftsBySheet).toEqual({});
  store.reset();
  await store.loadWorkbook("workbook:wb1");
  expect(store.rows).toHaveLength(1);
  expect(store.rows[0].values).toMatchObject({ name: "Synthetic new row", amount: 9 });
  expect(rec.creates).toHaveLength(1);
  store.reset();
});
