import { describe, expect, test } from "bun:test";
import { CallTerminatedError, DateTime, RecordId, Surreal } from "surrealdb";
import { formatDateValue, calendarDateGroupKey, CALENDAR_DATE_REVIEW } from "@surreal-ck/shared/date-format";
import { gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import type { GridColumnDef, ViewParams } from "@surreal-ck/shared/dto";
import { createBrowserConn, type LiveMessage, type SurrealConn, type SurrealTransactionWriter } from "./surreal";
import { openDataTableRuntime, stableImportRecordKey } from "./data-table-runtime";
import type { TemplateImportMapping } from "./template-sheet-import";

const columns: GridColumnDef[] = [
  { key: "name", label: "名称", fieldType: "text", required: true },
  { key: "amount", label: "金额", fieldType: "decimal" },
];

const emptyView: ViewParams = {
  filters: [],
  filterMode: "and",
  sorts: [],
  hiddenFields: [],
  groupBy: null,
};

function storedColumns() {
  return [
    { key: "name", label: "名称", field_type: "text", required: true },
    { key: "amount", label: "金额", field_type: "decimal" },
  ];
}

function runtimeHarness(
  initialRows: Array<Record<string, unknown>> = [],
  runtimeColumns = storedColumns(),
) {
  let rows = initialRows.map((row) => ({ ...row }));
  let live: ((message: LiveMessage) => void) | null = null;
  let unsubscribed = false;
  let createSeq = 0;
  const calls: string[] = [];
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const creates: Array<{ table: string; data: Record<string, unknown> }> = [];
  const txCalls: string[] = [];
  const importReceipts = new Map<string, Record<string, unknown>>();
  const findingEvents = new Map<string, Record<string, unknown>>();

  const writer = {
    async updateRecord(id: string, patch: Record<string, unknown>) {
      updates.push({ id, patch });
      const index = rows.findIndex((row) => row.id === id);
      if (index === -1) return { id, ...patch };
      rows[index] = { ...rows[index], ...patch };
      return { ...rows[index] };
    },
    async createRecord(table: string, data: Record<string, unknown>, key?: string) {
      creates.push({ table, data });
      createSeq += 1;
      const created = { id: `${table}:${key ?? "new"+createSeq}`, ...data };
      if (table === "data_check_finding_event") {
        findingEvents.set(String(data.idempotency_key), created);
        return created;
      }
      rows.push(created);
      return created;
    },
    async deleteRecord(id: string) {
      rows = rows.filter((row) => row.id !== id);
      return {};
    },
  };

  const conn = {
    status: "connected",
    connect: async () => true,
    use: async () => ({}),
    close: async () => true,
    subscribe: () => () => {},
    query: (async (sql: string, bindings?: Record<string, unknown>) => {
      calls.push(sql);
      if (/FROM sheet/i.test(sql)) {
        return [{
          id: "sheet:s1",
          workbook: "workbook:w1",
          label: "数据表 1",
          table_name: "ent_items",
          column_defs: runtimeColumns,
        }];
      }
      if (sql === "SELECT * FROM $records") {
        const ids = new Set((bindings?.records as unknown[] | undefined)?.map(String));
        return rows.filter((row) => ids.has(String(row.id)));
      }
      if (/FROM import_batch_row/i.test(sql)) {
        const key = `${String(bindings?.batch)}:${String(bindings?.sheetName)}:${String(bindings?.rowNumber)}`;
        const receipt = importReceipts.get(key);
        return receipt ? [{ ...receipt }] : [];
      }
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
        updates.push({ id, patch });
        rows[index] = {
          ...row,
          ...patch,
          updated_by: "user:test",
          updated_by_name: "测试成员",
        };
        return { ...rows[index] };
      }
      if (/SELECT count\(\) AS total/i.test(sql)) return [{ total: rows.length }];
      if (/SELECT updated_at .*ORDER BY updated_at DESC/i.test(sql)) {
        return rows.length ? [{ updated_at: rows.at(-1)?.updated_at ?? "2026-09-22T00:00:00Z" }] : [];
      }
      if (/FROM type::table/i.test(sql)) {
        const limit = Number(sql.match(/LIMIT (\d+)/i)?.[1] ?? rows.length);
        const start = Number(sql.match(/START (\d+)/i)?.[1] ?? 0);
        return rows.slice(start, start + limit).map((row) => ({ ...row }));
      }
      return rows.map((row) => ({ ...row }));
    }) as SurrealConn["query"],
    liveTable: (async (_table: string, handler: (message: LiveMessage) => void) => {
      calls.push("LIVE");
      live = handler;
      return () => { unsubscribed = true; };
    }) as SurrealConn["liveTable"],
    ...writer,
    transaction: (async (run: (tx: SurrealTransactionWriter) => Promise<unknown>) => {
      txCalls.push("BEGIN");
      const tx: SurrealTransactionWriter = {
        ...writer,
        query: (async (sql: string, bindings?: Record<string, unknown>) => {
          txCalls.push(sql);
          if (/FROM data_check_finding_event/i.test(sql)) {
            const event = findingEvents.get(String(bindings?.key));
            return event ? [{ ...event }] : [];
          }
          if (/FROM type::table/i.test(sql) && bindings?.record) {
            return rows.filter((row) => row.id === String(bindings.record)).map((row) => ({ ...row }));
          }
          if (/CREATE \$targetRecord/i.test(sql)) {
            const created = { id: bindings?.targetRecord, ...(bindings?.data as Record<string, unknown>) };
            creates.push({ table: "ent_items", data: bindings?.data as Record<string, unknown> });
            rows.push(created);
            return [created];
          }
          if (/INSERT INTO import_batch_row/i.test(sql)) {
            const key = `${String(bindings?.batch)}:${String(bindings?.sheetName)}:${String(bindings?.rowNumber)}`;
            const receipt = {
              id: `import_batch_row:${importReceipts.size + 1}`,
              batch: bindings?.batch,
              sheet_name: bindings?.sheetName,
              source_row_number: bindings?.rowNumber,
              status: bindings?.status,
              target_record: bindings?.targetRecord,
            };
            importReceipts.set(key, receipt);
            return [receipt];
          }
          return /SELECT \*/i.test(sql) ? rows.map((row) => ({ ...row })) : [];
        }) as SurrealTransactionWriter["query"],
      };
      const result = await run(tx);
      txCalls.push("COMMIT");
      return result;
    }) as SurrealConn["transaction"],
  } as SurrealConn;

  return {
    conn,
    calls,
    updates,
    creates,
    txCalls,
    importReceipts,
    findingEvents,
    get live() { return live; },
    get unsubscribed() { return unsubscribed; },
    setRows(next: Array<Record<string, unknown>>) { rows = next.map((row) => ({ ...row })); },
  };
}

describe("数据表运行时打开与记录入口", () => {
  test("字段修正先只生成差异预览，确认时事务重验并幂等记录审计", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "旧名称", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });
    const preview = await runtime.planRecordFieldRepair({ recordId: "ent_items:a", fieldKey: "name", value: "新名称" });
    expect(preview).toMatchObject({ ok: true, value: { before: "旧名称", after: "新名称", fieldLabel: "名称" } });
    expect(h.updates).toEqual([]);
    if (!preview.ok) throw new Error("预览失败");

    const confirmed = await runtime.confirmRecordFieldRepair({
      token: preview.value.token, findingId: "data_check_finding:f1", idempotencyKey: "repair:f1:v1",
    });
    const repeated = await runtime.confirmRecordFieldRepair({
      token: preview.value.token, findingId: "data_check_finding:f1", idempotencyKey: "repair:f1:v1",
    });

    expect(confirmed).toMatchObject({ ok: true, value: { alreadyConfirmed: false, record: { values: { name: "新名称" } } } });
    expect(repeated).toMatchObject({ ok: true, value: { alreadyConfirmed: true } });
    expect(h.findingEvents.size).toBe(1);
    expect(h.updates.filter((update) => update.id === "ent_items:a")).toHaveLength(1);
    expect(h.updates).toContainEqual(expect.objectContaining({ id: "data_check_finding:f1", patch: { status: "pending_review" } }));
  });

  test("字段修正确认发现预览后并发变化时零覆盖", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "旧名称", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });
    const preview = await runtime.planRecordFieldRepair({ recordId: "ent_items:a", fieldKey: "name", value: "新名称" });
    if (!preview.ok) throw new Error("预览失败");
    h.setRows([{ id: "ent_items:a", name: "他人修改", amount: 1 }]);
    const result = await runtime.confirmRecordFieldRepair({
      token: preview.value.token, findingId: "data_check_finding:f1", idempotencyKey: "repair:f1:conflict",
    });

    expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(h.updates).toEqual([]);
    expect(h.findingEvents.size).toBe(0);
  });

  test("全范围扫描跨过默认 500 条窗口并保留末尾记录", async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({
      id: `ent_items:r${index + 1}`,
      name: index === 500 ? null : `记录 ${index + 1}`,
      amount: index,
      updated_at: "2026-09-22T00:00:00Z",
    }));
    const h = runtimeHarness(rows);
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });

    const scanned = await runtime.scanAllRecords();

    expect(scanned.scannedCount).toBe(501);
    expect(scanned.records.at(-1)).toMatchObject({ id: "ent_items:r501", values: { name: null } });
    expect(scanned.stale).toBe(false);
  });

  test("先建立 LIVE 再查询正式记录，并验证工作簿 + 数据表归属", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    const metadataIndex = h.calls.findIndex((sql) => /FROM sheet/i.test(sql));
    const liveIndex = h.calls.indexOf("LIVE");
    const recordsIndex = h.calls.findIndex((sql) => /type::table/i.test(sql));
    expect(metadataIndex).toBeGreaterThanOrEqual(0);
    expect(liveIndex).toBeGreaterThan(metadataIndex);
    expect(recordsIndex).toBeGreaterThan(liveIndex);
    expect(runtime.snapshot.records).toEqual([{ id: "ent_items:a", values: { name: "甲", amount: 1 } }]);
  });

  test("D9：直连纯日期与旧非零点独立展示，日期时间、文本和数字保持原值", async () => {
    const dates = ["2026-06-02", "2026-06-15"];
    const old = new DateTime("2026-06-02T12:00:00.000000001Z");
    const h = runtimeHarness([
      ...dates.map((day, index) => ({
        id: `ent_items:d${index}`, name: `记录${index}`, amount: index,
        due_at: new DateTime(`${day}T00:00:00Z`),
        at: new DateTime(new Date(`${day}T12:00:00`)),
      })),
      { id: "ent_items:d2", name: "记录2", amount: 2, due_at: old, at: old },
    ], [...storedColumns(),
      { key: "due_at", label: "截止日期", field_type: "date", date_format: "YYYY-MM-DD", required: false },
      { key: "at", label: "真实时刻", field_type: "date", required: false },
    ]);
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });
    try {
      expect(runtime.snapshot.records).toHaveLength(3);
      runtime.snapshot.records.forEach((row, index) => {
        expect(row.values.due_at).toBeInstanceOf(DateTime);
        expect(row.values.at).toBeInstanceOf(DateTime);
        if (index < dates.length) {
          expect(formatDateValue(row.values.due_at, "YYYY-MM-DD", "待核对")).toBe(dates[index]);
          expect(calendarDateGroupKey(row.values.due_at)).toBe(dates[index]);
          expect(formatDateValue(row.values.at, undefined)).toBe(`${dates[index]} 12:00:00`);
        } else {
          expect(String(row.values.due_at)).toBe(old.toISOString());
          expect(formatDateValue(row.values.due_at, "YYYY-MM-DD", "待核对")).toBe(`[待核对] ${old.toISOString()}`);
          expect(calendarDateGroupKey(row.values.due_at)).toBe(CALENDAR_DATE_REVIEW);
          expect(String(row.values.at)).toBe(old.toISOString());
        }
        expect(row.values.name).toBe(`记录${index}`);
        expect(row.values.amount).toBe(index);
      });
    } finally {
      await runtime.close();
    }
  });

  test("完整记录用于校验，数据库 MERGE 只携带实际变化字段", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    const result = await runtime.updateRecords([{ id: "ent_items:a", values: { amount: 2 } }]);
    expect(result.ok).toBe(true);
    expect(h.updates).toEqual([{ id: "ent_items:a", patch: { amount: 2 } }]);
    expect(runtime.snapshot.records[0].values).toEqual({ name: "甲", amount: 2 });
  });

  test("同格锚点失配时阻止静默覆盖，并返回当前值、尝试值和修改者", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });
    h.setRows([{ id: "ent_items:a", name: "别人先写", amount: 1, updated_by_name: "乙" }]);

    const result = await runtime.updateRecords([{
      id: "ent_items:a",
      values: { name: "我的值" },
      baseValues: { name: "甲" },
    }]);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("冲突写入不应成功");
    expect(result.error.code).toBe("conflict");
    expect(result.error.conflict).toMatchObject({
      recordId: "ent_items:a",
      fieldKey: "name",
      baseValue: "甲",
      attemptedValue: "我的值",
      currentValue: "别人先写",
      actorName: "乙",
    });
    expect(h.updates).toEqual([]);
    await runtime.close();
  });

  test("同格守卫只按被编辑字段比较：另一成员改不同格不产生冲突", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });
    h.setRows([{ id: "ent_items:a", name: "甲", amount: 8, updated_by_name: "乙" }]);

    const result = await runtime.updateRecords([{
      id: "ent_items:a",
      values: { name: "我的值" },
      baseValues: { name: "甲" },
    }]);

    expect(result.ok).toBe(true);
    expect(h.updates).toEqual([{ id: "ent_items:a", patch: { name: "我的值" } }]);
    expect(runtime.snapshot.records[0].values).toMatchObject({ name: "我的值", amount: 8 });
    await runtime.close();
  });

  test("用户明确选择覆盖后以看到的当前值为新锚点；第三人抢先写入会再次冲突", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });
    h.setRows([{ id: "ent_items:a", name: "别人先写", amount: 1, updated_by_name: "乙" }]);

    const overwrite = await runtime.updateRecords([{
      id: "ent_items:a",
      values: { name: "我的值" },
      baseValues: { name: "别人先写" },
    }]);
    expect(overwrite.ok).toBe(true);
    expect(h.updates).toEqual([{ id: "ent_items:a", patch: { name: "我的值" } }]);
    expect(runtime.snapshot.records[0].values.name).toBe("我的值");

    h.setRows([{ id: "ent_items:a", name: "第三人抢先", amount: 1, updated_by_name: "丙" }]);
    const raced = await runtime.updateRecords([{
      id: "ent_items:a",
      values: { name: "迟到覆盖" },
      baseValues: { name: "我的值" },
    }]);
    expect(raced.ok).toBe(false);
    if (!raced.ok) expect(raced.error.conflict?.currentValue).toBe("第三人抢先");
    await runtime.close();
  });

  test("500 行批量回执共用一次 UI 快照，每行仍只做一次带原值保护的写入", async () => {
    const rows = Array.from({ length: 500 }, (_, i) =>
      ({ id: `ent_items:r${i}` as const, name: `行${i}`, amount: i }));
    const h = runtimeHarness(rows);
    let published = 0;
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
      onChange: () => { published++; },
    });
    try {
      published = 0;
      const out = await runtime.updateRecords(rows.map(row => ({
        id: row.id, values: { amount: row.amount + 1 }, baseValues: { amount: row.amount },
      })));
      expect(out.ok).toBe(true);
      expect(published).toBe(1);
      expect(h.updates.map(write => write.id).sort()).toEqual(rows.map(row => row.id).sort());
      expect(h.calls.filter(sql => /UPDATE ONLY.* WHERE amount = \$e0/.test(sql))).toHaveLength(500);
      expect(runtime.snapshot.records.map(row => row.values.amount)).toEqual(rows.map(row => row.amount + 1));
      published = 0;
      expect((await runtime.updateRecords([{ id: rows[0].id, values: { amount: 9 } }])).ok).toBe(true);
      expect(published).toBe(1);
    } finally { await runtime.close(); }
  });

  test("一行条件未命中不覆盖、不重放，其它已确认行仍在批次结束时公布", async () => {
    const rows = Array.from({ length: 16 }, (_, i) =>
      ({ id: `ent_items:r${i}` as const, name: `行${i}`, amount: i }));
    const h = runtimeHarness(rows);
    let published = 0;
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
      onChange: () => { published++; },
    });
    try {
      // 首行的输入基于旧值，数据库里已有新值。
      published = 0;
      const out = await runtime.updateRecords(rows.map((row, i) => ({
        id: row.id, values: { amount: 100 + i }, baseValues: { amount: i === 0 ? -1 : i },
      })));
      expect(out).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(published).toBe(1);
      expect(h.updates).toHaveLength(15);
      expect(runtime.snapshot.records.map(row => row.values.amount)).toEqual([0, ...rows.slice(1).map(r => 100 + r.amount)]);
    } finally { await runtime.close(); }
  });

  test("批量粘贴有一条写回执丢失时，只读核对后一起公布，不重放", async () => {
    const rows = Array.from({ length: 16 }, (_, i) =>
      ({ id: `ent_items:r${i}` as const, name: `行${i}`, amount: i }));
    const h = runtimeHarness(rows);
    const orig = h.conn.query.bind(h.conn);
    let published = 0;
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
      onChange: () => { published++; },
    });
    try {
      h.conn.query = async <T>(sql: string, bindings?: Record<string, unknown>) => {
        const result = await orig<T>(sql, bindings);
        if (sql.startsWith("UPDATE ONLY") && String(bindings?.record) === rows[0].id) throw new CallTerminatedError();
        return result;
      };
      published = 0;
      const out = await runtime.updateRecords(rows.map(row => ({ id: row.id, values: { amount: row.amount + 1 } })));
      expect(out).toMatchObject({ ok: true, reconciled: true });
      expect(h.calls.filter(sql => sql === "SELECT * FROM $records")).toHaveLength(1);
      expect(h.updates.map(write => write.id).sort()).toEqual(rows.map(row => row.id).sort());
      expect(runtime.snapshot.records.map(row => row.values.amount)).toEqual(rows.map(row => row.amount + 1));
      expect(published).toBe(1);
    } finally { await runtime.close(); }
  });

  test("批次不冻结其他人的 LIVE，也不向已关闭的表发布迟到回执", async () => {
    const rows = Array.from({ length: 17 }, (_, i) =>
      ({ id: `ent_items:r${i}` as const, name: `行${i}`, amount: i }));
    const h = runtimeHarness(rows);
    const statuses: string[] = [];
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
      onChange: s => { statuses.push(s.status); },
    });
    const orig = h.conn.query.bind(h.conn);
    let signalSent!: () => void, releaseWrites!: () => void;
    const sent = new Promise<void>(resolve => { signalSent = resolve; });
    const release = new Promise<void>(resolve => { releaseWrites = resolve; });
    h.conn.query = async <T>(sql: string, bindings?: Record<string, unknown>) => {
      if (sql.startsWith("UPDATE ONLY")) { signalSent(); await release; }
      return orig<T>(sql, bindings);
    };
    try {
      statuses.length = 0;
      const pending = runtime.updateRecords(rows.slice(0, 16).map(row => ({ id: row.id, values: { amount: 1000 } })));
      await sent;
      h.live?.({ action: "UPDATE", value: { ...rows[16], amount: 77 } });
      expect(runtime.snapshot.records[16].values.amount).toBe(77);
      expect(statuses).toEqual(["ready"]);
      const closing = runtime.close();
      releaseWrites();
      await Promise.all([pending, closing]);
      expect(statuses).toEqual(["ready", "closing", "closed"]);
    } finally { releaseWrites(); await runtime.close(); }
  });

  test("archived editor retirement does not replay a queued cell edit", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "Synthetic", amount: 1 }]);
    const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let sent = 0;
    const query = h.conn.query.bind(h.conn);
    h.conn.query = async <T>(sql: string, bindings?: Record<string, unknown>) => {
      if (sql.startsWith("UPDATE ONLY")) {
        sent++;
        if (sent === 1) { started.resolve(); await release.promise; }
      }
      return query<T>(sql, bindings);
    };
    try {
      const inFlight = runtime.updateRecords([{ id: "ent_items:a", values: { amount: 2 } }]);
      await started.promise;
      const queued = runtime.updateRecords([{ id: "ent_items:a", values: { amount: 3 } }]);
      const retired = runtime.close({ retirePending: true });
      release.resolve();
      await inFlight; // An already sent statement is not claimed to be rolled back.
      await expect(queued).resolves.toMatchObject({ ok: false, error: { code: "closed" } });
      await retired;
      expect(sent).toBe(1);
      const reopened = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
      try {
        expect(reopened.snapshot.records[0]?.values.amount).toBe(2);
        expect(await reopened.updateRecords([{ id: "ent_items:a", values: { amount: 4 } }])).toMatchObject({ ok: true });
        expect(sent).toBe(2);
      } finally { await reopened.close(); }
    } finally { release.resolve(); await runtime.close(); }
  });

  test("排序列写回及 LIVE 更新都原地合并，直到显式刷新或重新排序", async () => {
    const a = { id: "ent_items:a" as const, name: "甲", amount: 1 };
    const b = { id: "ent_items:b" as const, name: "乙", amount: 2 };
    const c = { id: "ent_items:c" as const, name: "丙", amount: 3 };
    const view: ViewParams = { ...emptyView, sorts: [{ key: "amount", direction: "asc" }] };
    const h = runtimeHarness([a, b]);
    let backgroundRows: (ids: string[]) => void = () => {};
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: view,
      onChange(snapshot) {
        if (snapshot.status === "ready" && snapshot.records.some((row) => row.id === c.id)) {
          backgroundRows(snapshot.records.map((row) => row.id));
        }
      },
    });
    try {
      const ids = () => runtime.snapshot.records.map((row) => row.id);
      expect(await runtime.updateRecords([{ id: a.id, values: { amount: 4 } }])).toMatchObject({ ok: true });
      expect(runtime.snapshot.records[0]).toMatchObject({ id: a.id, values: { amount: 4 } });
      h.live?.({ action: "UPDATE", value: { ...b, amount: 0 } });
      expect(runtime.snapshot.records[1]).toMatchObject({ id: b.id, values: { amount: 0 } });

      const revalidated = new Promise<string[]>((resolve) => { backgroundRows = resolve; });
      h.setRows([{ ...b, amount: 0 }, c, { ...a, amount: 4 }]);
      h.live?.({ action: "CREATE", value: c });
      expect(await revalidated).toEqual([c.id, a.id, b.id]);

      await runtime.refresh();
      expect(ids()).toEqual([b.id, c.id, a.id]);
      h.setRows([{ ...a, amount: 4 }, c, { ...b, amount: 0 }]);
      await runtime.setQuery({ ...view, sorts: [{ key: "amount", direction: "desc" }] });
      expect(ids()).toEqual([a.id, c.id, b.id]);
    } finally {
      await runtime.close();
    }
  });

  test("patch 按 schema coerce，清空值保留到 SDK 边界，未知字段被拒绝", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    expect((await runtime.updateRecords([{
      id: "ent_items:a",
      values: { amount: "2" },
    }])).ok).toBe(true);
    expect(h.updates.at(-1)?.patch.amount).toBe(2);

    expect((await runtime.updateRecords([{
      id: "ent_items:a",
      values: { amount: "" },
    }])).ok).toBe(true);
    expect(h.updates.at(-1)?.patch).toHaveProperty("amount");
    expect(h.updates.at(-1)?.patch.amount).toBeUndefined();

    const unknown = await runtime.updateRecords([{
      id: "ent_items:a",
      values: { injected: true },
    }]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("validation");
  });

  test("记录草稿由运行时判断 incomplete / promoted", async () => {
    const h = runtimeHarness();
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    expect((await runtime.promoteDraft({ amount: 1 })).status).toBe("incomplete");
    const promoted = await runtime.promoteDraft({ name: "乙", amount: 2 });
    expect(promoted.status).toBe("promoted");
    if (promoted.status === "promoted") expect(promoted.record.id).toMatch(/^ent_items:new_[a-f0-9]{32}$/u);
  });

  test("原表导入的拒绝由调用方消费，不从排序队列额外抛出未处理错误", async () => {
    const h = runtimeHarness();
    h.conn.createRecord = async () => { throw new Error("quota-records-exceeded"); };
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });
    try {
      const result = await runtime.importCsvRows({
        rows: [["合成记录"]],
        mappings: [{ sourceIndex: 0, sourceLabel: "名称", targetKey: "name", matchedBy: null }],
      });
      expect(result.importedCount).toBe(0);
      expect(result.rejected).toHaveLength(1);
      expect(result.writeIssue).toEqual({ code: "record-limit" });
      await Bun.sleep(10); // drain queued promise rejection reporting
    } finally {
      await runtime.close();
    }
  });

  test("原生 quota error 保留草稿语义并按 participant 裁剪全表计数", async () => {
    const h = runtimeHarness();
    h.conn.createRecord = async () => {
      throw Object.assign(new Error("message wording is not parsed"), {
        kind: "Quota",
        details: {
          code: "quota_exceeded",
          retryable: false,
          details: {
            violations: [
              {
                resource: "record",
                table: "ent_items",
                rule_ids: ["secret-rule"],
                limit: 10,
                current: 10,
                delta: 1,
                projected: 11,
                over_by: 1,
              },
              {
                resource: "field",
                table: "private_table",
                rule_ids: ["other-secret"],
                limit: 2,
                current: 2,
                delta: 1,
                projected: 3,
                over_by: 1,
              },
            ],
          },
        },
      });
    };
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
      quotaViewer: { kind: "participant" },
    });
    const result = await runtime.promoteDraft({ name: "保留我", amount: 2 });
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error).toMatchObject({
      code: "quota-exceeded",
      retryable: false,
      message: expect.stringContaining("草稿已保留"),
      quotaFailure: {
        kind: "exceeded",
        preserve_draft: true,
        transaction_committed: false,
        violations: [{ resource: "record", table: "ent_items" }],
      },
    });
    expect(JSON.stringify(result.error)).not.toContain("private_table");
    expect(JSON.stringify(result.error)).not.toContain("secret-rule");
    expect(JSON.stringify(result.error)).not.toContain('"current":10');
  });

  test("CSV 导入按显示值解析引用，未命中行不写入且可只重试修正后的原始行", async () => {
    const h = runtimeHarness([], [
      { key: "material_name", label: "材料名称", field_type: "text", required: true },
      {
        key: "owner",
        label: "关联负责人",
        field_type: "reference",
        required: true,
        reference_table: "ent_owner",
        reference_display_key: "owner_name",
      },
    ]);
    const baseQuery = h.conn.query.bind(h.conn);
    const referenceQueries: string[] = [];
    h.conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
      if (/FROM ent_owner/i.test(sql)) {
        referenceQueries.push(sql);
        return [
          { id: "ent_owner:c1", owner_name: "远航供应链有限公司" },
          { id: "ent_owner:c2", owner_name: "华辰建设有限公司" },
        ];
      }
      return baseQuery(sql, bindings);
    }) as SurrealConn["query"];
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });
    const mappings: TemplateImportMapping[] = [
      { sourceIndex: 0, sourceLabel: "材料名称", targetKey: "material_name", matchedBy: "field-name" },
      { sourceIndex: 1, sourceLabel: "负责人", targetKey: "owner", matchedBy: "alias" },
    ];

    const first = await runtime.importCsvRows({
      rows: [
        ["送货签收单", "远航供应链有限公司"],
        ["抵押登记", "未登记负责人"],
      ],
      mappings,
    });

    expect(first).toEqual({
      importedCount: 1,
      rejected: [{
        rowNumber: 3,
        field: "关联负责人",
        reason: "未找到显示值为“未登记负责人”的引用记录",
        sourceCells: ["抵押登记", "未登记负责人"],
      }],
    });
    expect(h.creates).toHaveLength(1);
    expect(referenceQueries).toEqual(["SELECT id, owner_name FROM ent_owner"]);
    expect(h.creates[0]!.table).toBe("ent_items");
    expect(String(h.creates[0]!.data.owner)).toBe("ent_owner:c1");

    const retry = await runtime.importCsvRows({
      rows: [["抵押登记", "华辰建设有限公司"]],
      rowNumbers: [3],
      mappings,
    });
    expect(retry).toEqual({ importedCount: 1, rejected: [] });
    expect(referenceQueries).toEqual([
      "SELECT id, owner_name FROM ent_owner",
      "SELECT id, owner_name FROM ent_owner",
    ]);
    expect(h.creates).toHaveLength(2);
    expect(String(h.creates[1]!.data.owner)).toBe("ent_owner:c2");
  });

  test("持久批次把业务记录与成功回执同事务提交，并在重放前核实回执", async () => {
    const h = runtimeHarness();
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });
    const input = {
      rows: [["甲", "100"]],
      rowNumbers: [8],
      mappings: [
        { sourceIndex: 0, sourceLabel: "名称", targetKey: "name", matchedBy: "field-name" },
        { sourceIndex: 1, sourceLabel: "金额", targetKey: "amount", matchedBy: "field-name" },
      ] satisfies TemplateImportMapping[],
      batch: { id: "import_batch:b1", sheetName: "事项" },
    };

    const first = await runtime.importCsvRows(input);
    const replay = await runtime.importCsvRows(input);

    expect(first).toEqual({ importedCount: 1, rejected: [], replayedCount: 0, outcomeUnknownCount: 0 });
    expect(replay).toEqual({ importedCount: 1, rejected: [], replayedCount: 1, outcomeUnknownCount: 0 });
    expect(h.creates).toHaveLength(1);
    expect(h.importReceipts.size).toBe(1);
    expect(h.txCalls.filter((call) => call === "BEGIN")).toHaveLength(1);
    expect(h.txCalls.some((call) => /INSERT INTO import_batch_row/i.test(call))).toBe(true);
  });
});

describe("数据表运行时 schema mutation", () => {
  const formula: GridColumnDef = { key: "total", label: "合计", fieldType: "formula", formula: "=amount * (2 + .5)" };

  test("公式与计算字段 DDL 一起保存，并拒绝无效表达式和非数字字段引用", async () => {
    const h = runtimeHarness([{ id: "ent_items:old", name: "旧记录", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    });
    try {
      for (const expression of ["1 +", "1; RETURN 2", "name + 1", "total + 1", "other.a + 1"]) {
        const invalid = await runtime.updateFields([...columns, { ...formula, formula: expression }]);
        expect(invalid.ok).toBe(false);
      }
      expect(h.txCalls).toEqual([]);
      expect((await runtime.updateFields([...columns, formula])).ok).toBe(true);
      expect(h.txCalls.some((query) => query.includes("DEFINE FIELD OVERWRITE total ON TABLE ent_items TYPE option<number> COMPUTED"))).toBe(true);
      expect(h.updates.at(-1)?.patch.column_defs).toContainEqual(gridColumnToStoredDef({ ...formula, required: false }));
      const promoted = await runtime.promoteDraft({ name: "甲", amount: 2, total: 9000 });
      expect(promoted.status).toBe("promoted");
      expect(h.creates[0]?.data).toEqual({ name: "甲", amount: 2 });
      const updated = await runtime.updateRecords([{ id: "ent_items:old", values: { amount: 3, total: 9000 } }]);
      expect(updated.ok).toBe(true);
      expect(h.updates.at(-1)?.patch).toEqual({ amount: 3 });
    } finally {
      await runtime.close();
    }
  });

  test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1")("真实 SurrealDB 为旧记录、更新和新记录计算公式，可聚合且不会存储客户端覆盖值", async () => {
    const db = new Surreal();
    const query = db.query.bind(db);
    const namespace = process.env.LOCAL_SURREAL_NS ?? "main";
    const database = `formula_${Date.now().toString(36)}`;
    await db.connect(process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc", {
      authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      },
      namespace,
      database: "main",
    });
    try {
      await db.query(`DEFINE DATABASE ${database}`).collect();
      await db.use({ namespace, database });
      // 正常的行更新会写入操作者；临时库也安装实际工作区的同一函数。
      const currentUser = new URL("../../../shared/sql/workspace-template/009-fn-current-user.surql", import.meta.url);
      await db.query(await Bun.file(currentUser).text()).collect();
      await db.query(`
        DEFINE TABLE sheet SCHEMALESS;
        DEFINE TABLE ent_items SCHEMALESS;
        DEFINE FIELD name ON ent_items TYPE string;
        DEFINE FIELD amount ON ent_items TYPE option<number>;
        CREATE sheet:s1 SET workbook = workbook:w1, table_name = "ent_items", column_defs = $columns;
        CREATE ent_items:old SET name = "旧记录", amount = 4;
        CREATE ent_items:empty SET name = "缺少金额";
      `, { columns: columns.map(gridColumnToStoredDef) }).collect();
      const conn = createBrowserConn(db);
      const open = () => openDataTableRuntime({
        conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
      });
      const runtime = await open();
      try {
        expect((await runtime.updateFields([...columns, formula])).ok).toBe(true);
        const rows = await conn.query<{ id: unknown; total?: number }>("SELECT id, total FROM ent_items ORDER BY id");
        expect(rows.map((row) => row.total ?? null)).toEqual([null, 10]);
        expect(await conn.query("SELECT math::sum(total) AS value FROM ent_items GROUP ALL")).toEqual([{ value: 10 }]);
        const updated = await runtime.updateRecords([{ id: "ent_items:old", values: { amount: 8, total: 9000 } }]);
        expect(updated.ok && updated.value[0]?.values.total).toBe(20);
        const promoted = await runtime.promoteDraft({ name: "新记录", amount: 2 });
        expect(promoted.status === "promoted" && promoted.record.values.total).toBe(5);
      } finally {
        await runtime.close();
      }
      const reopened = await open();
      try {
        expect(reopened.snapshot.columns.at(-1)?.formula).toBe(formula.formula);
        expect(reopened.snapshot.records.find((row) => row.id === "ent_items:old")?.values.total).toBe(20);
        expect((await reopened.updateFields([...columns, { ...formula, formula: "amount / 0" }])).ok).toBe(true);
        expect(await conn.query("SELECT VALUE total FROM ent_items WHERE total != NONE")).toEqual([]);
        expect((await reopened.updateFields([...columns, { ...formula, formula: "1 / (amount / (amount - amount))" }])).ok).toBe(true);
        expect(await conn.query("SELECT VALUE total FROM ent_items WHERE total != NONE")).toEqual([]);
      } finally {
        await reopened.close();
      }
    } finally {
      await db.use({ namespace, database: "main" })
        .then(() => query(`REMOVE DATABASE IF EXISTS ${database}`).collect())
        .finally(() => db.close());
    }
  }, 10_000);

  test("字段 DDL 与 column_defs 更新使用同一事务", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    const result = await runtime.updateFields([
      ...columns,
      { key: "note", label: "备注", fieldType: "text" },
    ]);

    expect(result.ok).toBe(true);
    expect(h.txCalls[0]).toBe("BEGIN");
    expect(h.txCalls.some((sql) => /DEFINE FIELD OVERWRITE note/.test(sql))).toBe(true);
    expect(h.updates.at(-1)?.id).toBe("sheet:s1");
    expect(h.txCalls.at(-1)).toBe("COMMIT");
  });

  test("普通字段编辑拒绝同时删旧 key / 加新 key", async () => {
    const h = runtimeHarness();
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    const result = await runtime.updateFields([
      { key: "renamed", label: "名称", fieldType: "text", required: true },
      columns[1],
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("conflict");
    expect(h.txCalls).toHaveLength(0);
  });

  test("删除字段必须先预检确认，并在同一事务清值、删 schema、更新元数据", async () => {
    const h = runtimeHarness([{ id: "ent_items:a", name: "甲", amount: 1 }]);
    let muted = false;
    let pauses = 0;
    const originalTx = h.conn.transaction;
    h.conn.withBulkWrites = async (run) => {
      pauses++;
      muted = true;
      try { return await run(); } finally { muted = false; }
    };
    h.conn.transaction = async (run) => {
      expect(muted).toBe(true);
      return originalTx(run);
    };
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    const direct = await runtime.updateFields([columns[0]]);
    expect(direct.ok).toBe(false);
    if (!direct.ok) expect(direct.error.code).toBe("conflict");

    const planned = await runtime.planFieldRemoval("amount");
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.value.affectedRecordCount).toBe(1);

    const confirmed = await runtime.confirmFieldRemoval(planned.value.token);
    expect(confirmed.ok).toBe(true);
    expect(h.txCalls.some((sql) => /UPDATE ent_items UNSET amount/.test(sql))).toBe(true);
    expect(h.txCalls.some((sql) => /REMOVE FIELD IF EXISTS amount/.test(sql))).toBe(true);
    expect(h.updates.at(-1)?.id).toBe("sheet:s1");
    expect(h.txCalls.at(-1)).toBe("COMMIT");
    expect(pauses).toBe(1);
    expect(muted).toBe(false);
  });
});

describe("数据表运行时关闭", () => {
  test("close 取消 LIVE，之后写入返回 closed", async () => {
    const h = runtimeHarness();
    const runtime = await openDataTableRuntime({
      conn: h.conn,
      workbookId: "workbook:w1",
      dataTableId: "sheet:s1",
      query: emptyView,
    });

    await runtime.close();
    expect(h.unsubscribed).toBe(true);
    const result = await runtime.updateRecords([{ id: "ent_items:a", values: { name: "x" } }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("closed");
  });
});

describe("stableImportRecordKey — id 字典序保持 CSV 行序", () => {
  test("同批各行 key 的排序结果 == 行号顺序（含两位数行号）", () => {
    const keys = [1, 2, 3, 10, 20, 100].map((row) => ({
      row,
      key: stableImportRecordKey("import_batch:b1", "事项", row),
    }));
    const sorted = keys.slice().sort((a, b) => (a.key < b.key ? -1 : 1)).map((x) => x.row);
    expect(sorted).toEqual([1, 2, 3, 10, 20, 100]);
  });

  test("幂等：同输入同 key；不同行不同 key；不同批不同 key", () => {
    const a1 = stableImportRecordKey("import_batch:b1", "事项", 5);
    const a2 = stableImportRecordKey("import_batch:b1", "事项", 5);
    const b = stableImportRecordKey("import_batch:b1", "事项", 6);
    const c = stableImportRecordKey("import_batch:b2", "事项", 5);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(c);
  });
});

test("离线拒绝单元格修改，已发送但丢失回执时只读核对且不重放", async () => {
  const h = runtimeHarness([{ id: "ent_items:a", name: "旧值" }]);
  const runtime = await openDataTableRuntime({
    conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
  });
  const edit = () => runtime.updateRecords([{ id: "ent_items:a", values: { name: "新值" } }]);
  Object.assign(h.conn, { status: "reconnecting" });
  expect(await edit()).toMatchObject({ ok: false, error: { writeIssue: { code: "preflight-connection" } } });
  expect(h.updates).toHaveLength(0);
  Object.assign(h.conn, { status: "connected" });
  const query = h.conn.query;
  h.conn.query = async (sql, bindings) => {
    await query(sql, bindings);
    throw new Error("WebSocket was closed");
  };
  expect(await edit()).toMatchObject({ ok: false, error: { code: "outcome-unknown", retryable: false } });
  h.conn.query = query;
  await runtime.refresh();
  expect(runtime.snapshot.records[0]?.values.name).toBe("新值");
  expect(h.updates).toHaveLength(1);
  await runtime.close();
});

test("批次中途丢失事务回执并断开，恢复后核实成功行再继续", async () => {
  const h = runtimeHarness();
  const runtime = await openDataTableRuntime({
    conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
  });
  const transaction = h.conn.transaction;
  const query = h.conn.query;
  h.conn.query = async <T>(sql: string, bindings?: Record<string, unknown>) => {
    if (h.conn.status === "reconnecting") throw new Error("SurrealDB connection is not available");
    return query<T>(sql, bindings);
  };
  let calls = 0;
  h.conn.transaction = async (run) => {
    const result = await transaction(run);
    if (++calls === 2) {
      Object.assign(h.conn, { status: "reconnecting" });
      setTimeout(() => Object.assign(h.conn, { status: "connected" }), 10);
      throw new Error("WebSocket was closed");
    }
    return result;
  };
  const result = await runtime.importCsvRows({
    rows: [["甲"], ["乙"], ["丙"]],
    mappings: [{ sourceIndex: 0, sourceLabel: "名称", targetKey: "name", matchedBy: "field-name" }],
    batch: { id: "import_batch:b1", sheetName: "事项" },
  });
  expect(result).toEqual({ importedCount: 3, rejected: [], replayedCount: 1, outcomeUnknownCount: 0 });
  expect(calls).toBe(3);
  await runtime.close();
});

test("网格丢掉已经保存的 ACK 时，按原行读回匹配值并提示，写入只发送一次", async () => {
  const h = runtimeHarness([{ id: "ent_items:r1", name: "original", amount: 1 }]);
  const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
  const query = h.conn.query.bind(h.conn);
  let attempts = 0, checks = 0;
  h.conn.query = (async (sql, bindings) => {
    if (sql.startsWith("UPDATE ONLY")) {
      attempts++;
      await query(sql, bindings);
      throw new CallTerminatedError();
    }
    if (sql === "SELECT * FROM $records") checks++;
    return query(sql, bindings);
  }) as SurrealConn["query"];
  const saved = await runtime.updateRecords([{ id: "ent_items:r1", values: { name: "after" } }]);
  expect(saved).toMatchObject({ ok: true, reconciled: true, value: [{ values: { name: "after" } }] });
  expect(attempts).toBe(1);
  expect(checks).toBe(1);
  await runtime.close();
});

test("已有快照时刷新恰遇断线，保留网格并在重订阅后补快照", async () => {
  const h = runtimeHarness([{ id: "ent_items:r1", name: "old", amount: 1 }]);
  let paused!: () => void, resumed!: (resume: boolean) => void;
  const live = h.conn.liveTable.bind(h.conn);
  h.conn.liveTable = (async (table, receive, options) => {
    paused = options!.onPaused!;
    resumed = options!.onSubscribed!;
    return live(table, receive, options);
  }) as SurrealConn["liveTable"];
  const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
  const query = h.conn.query.bind(h.conn);
  const lost = Promise.withResolvers<never>();
  let stale = true;
  h.conn.query = (async (sql, bindings) => stale ? lost.promise : query(sql, bindings)) as SurrealConn["query"];
  const refreshing = runtime.refresh();
  paused();
  lost.reject(new CallTerminatedError());
  await refreshing;
  expect(runtime.snapshot).toMatchObject({ status: "ready", error: null, records: [{ values: { name: "old" } }] });
  stale = false;
  await h.conn.updateRecord("ent_items:r1", { name: "during the gap" });
  resumed(true);
  await Bun.sleep(70);
  expect(runtime.snapshot.records[0]?.values.name).toBe("during the gap");
  await runtime.close();
});

// An ordinary server response is not a save receipt unless the returned record
// confirms the requested value. In either case only the original row is read.
for (const persisted of [false, true]) {
  test(`incomplete ordinary cell receipt ${persisted ? "confirmed" : "unconfirmed"} by readback`, async () => {
    const h = runtimeHarness([{ id: "ent_items:receipt", name: "before", amount: 1 }]);
    const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
    const query = h.conn.query.bind(h.conn);
    const queried = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    let checks = 0;
    h.conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
      if (sql.startsWith("UPDATE ONLY")) {
        attempts++;
        if (persisted) await query(sql, bindings);
        return [{ id: "ent_items:receipt" }];
      }
      if (sql === "SELECT * FROM $records") {
        checks++;
        queried.resolve();
        await release.promise;
      }
      return query(sql, bindings);
    }) as SurrealConn["query"];
    try {
      let settled = false;
      const operation = runtime.updateRecords([{ id: "ent_items:receipt", values: { name: "after" } }])
        .then(result => { settled = true; return result; });
      await queried.promise;
      expect(settled).toBe(false);
      expect(runtime.snapshot.records[0]?.values.name).toBe("before");
      release.resolve();
      const result = await operation;
      if (persisted) {
        expect(result).toMatchObject({ ok: true, reconciled: true, value: [{ values: { name: "after" } }] });
        expect(runtime.snapshot.records[0]?.values.name).toBe("after");
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "outcome-unknown" } });
        expect(runtime.snapshot.records[0]?.values.name).toBe("before");
      }
      expect(attempts).toBe(1);
      expect(checks).toBe(1);
    } finally { release.resolve(); await runtime.close(); }
  });
}

test("a generated row's bare route and typed receipt confirm the same saved value once", async () => {
  const raw = "ent_items:1234abcd5678ef90";
  const actual = new RecordId("ent_items", "1234abcd5678ef90");
  const h = runtimeHarness([{ id: String(actual), name: "before", amount: 1 }]);
  const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
  const query = h.conn.query.bind(h.conn);
  let writes = 0;
  let reads = 0;
  h.conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
    if (sql.startsWith("UPDATE ONLY")) {
      writes++;
      await query(sql, bindings);
      return [{ id: actual }]; // incomplete acknowledgement
    }
    if (sql === "SELECT * FROM $records") reads++;
    return query(sql, bindings);
  }) as SurrealConn["query"];
  try {
    const result = await runtime.updateRecords([{ id: raw, values: { name: "after" } }]);
    expect(result).toMatchObject({ ok: true, reconciled: true, value: [{ values: { name: "after" } }] });
    expect(runtime.snapshot.records[0]?.values.name).toBe("after");
    expect(writes).toBe(1);
    expect(reads).toBe(1);
  } finally { await runtime.close(); }
});

test("an ordinary receipt for a different typed numeric-text row never confirms a numeric row", async () => {
  const h = runtimeHarness([{ id: "ent_items:12345", name: "before", amount: 1 }]);
  const runtime = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
  const query = h.conn.query.bind(h.conn);
  let writes = 0;
  let reads = 0;
  const different = { id: new RecordId("ent_items", "12345"), name: "after", amount: 1 };
  h.conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
    if (sql.startsWith("UPDATE ONLY")) { writes++; return [different]; }
    if (sql === "SELECT * FROM $records") { reads++; return [different]; }
    return query(sql, bindings);
  }) as SurrealConn["query"];
  try {
    const result = await runtime.updateRecords([{ id: "ent_items:12345", values: { name: "after" } }]);
    expect(result).toMatchObject({ ok: false, error: { code: "outcome-unknown" } });
    expect(runtime.snapshot.records[0]?.values.name).toBe("before");
    expect(writes).toBe(1);
    expect(reads).toBe(1);
  } finally { await runtime.close(); }
});

test("同一个未确认的新建草稿只核对原编号，不再次创建", async () => {
  const h = runtimeHarness([]);
  let writes = 0;
  let submitted: string | undefined;
  h.conn.createRecord = (async (_table: string, _data: Record<string, unknown>, key: string) => {
    writes++;
    submitted = key;
    throw { code: "workbook-write-unconfirmed" };
  }) as SurrealConn["createRecord"];
  const original = await openDataTableRuntime({ conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView });
  try {
    const result = await original.promoteDraft({ name: "synthetic draft", amount: 1 }, "draft-local");
    expect(result).toMatchObject({status:"failed",error:{code:"outcome-unknown"}});
    expect(submitted).toBeTruthy();
    const again = await original.promoteDraft({ name: "synthetic draft", amount: 1 }, "draft-local");
    expect(again).toMatchObject({status:"failed",error:{code:"outcome-unknown"}});
    expect(writes).toBe(1);
  } finally { await original.close(); }
});

test("preserved grid creation records its intent before sending and restored unknown outcome only reads back that record", async () => {
  const h = runtimeHarness([]);
  let writes = 0;
  const pending = new Map<string, string>();
  let captured: Map<string, string> | undefined;
  const draftId = "__draft:synthetic";
  const originalCreate = h.conn.createRecord.bind(h.conn);
  const originalQuery = h.conn.query.bind(h.conn);
  let deferReadback = true;
  h.conn.createRecord = (async (table: string, data: Record<string, unknown>, key: string) => {
    writes++;
    expect(captured?.get(draftId)).toBe(`${table}:${key}`);
    await originalCreate(table, data, key);
    throw { code: "workbook-write-unconfirmed" };
  }) as SurrealConn["createRecord"];
  h.conn.query = (async (sql: string, bindings?: Record<string, unknown>) => {
    if (deferReadback && sql === "SELECT * FROM $records") return [];
    return originalQuery(sql, bindings);
  }) as SurrealConn["query"];
  const original = await openDataTableRuntime({
    conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    pendingCreateIds: pending, persistDraftCreateIntent: () => { captured = new Map(pending); },
  });
  try {
    const result = await original.promoteDraft({ name: "Synthetic draft", amount: 1 }, draftId);
    expect(result).toMatchObject({ status: "failed", error: { code: "outcome-unknown" } });
    expect(writes).toBe(1);
    expect(captured?.size).toBe(1);
  } finally { await original.close(); }
  deferReadback = false;
  const restoredPending = new Map(captured);
  const restored = await openDataTableRuntime({
    conn: h.conn, workbookId: "workbook:w1", dataTableId: "sheet:s1", query: emptyView,
    pendingCreateIds: restoredPending,
  });
  try {
    const result = await restored.promoteDraft({ name: "Synthetic draft", amount: 1 }, draftId);
    expect(result).toMatchObject({ status: "promoted", reconciled: true });
    expect(writes).toBe(1);
    expect(restoredPending.size).toBe(0);
  } finally { await restored.close(); }
});
