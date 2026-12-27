// 真实公司 fork + 全量工作区迁移：工作簿里的每张表、每个可编辑列都必须能改一格并读回。
// 表来自数据库的 sheet 登记，新增核心表或模板包会自动进入本测试。
//   SURREAL_BINARY="$HOME/.surrealdb/surreal" RUN_LOCAL_SURREALDB_TESTS=1 bun test ./src/lib/system-table-edit.integration.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { GridColumnDef } from "@surreal-ck/shared";
import { gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import { compileOfficeDdl } from "@surreal-ck/shared/office-ddl";
import { buildCreateArchiveSheetsTransaction } from "@surreal-ck/shared/roster-archive-provisioning";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { ARCHIVE_SHEET_SPECS, type ArchiveKind, LEDGER_COLUMN_DEFS, ROSTER_COLUMN_DEFS } from "@surreal-ck/shared/workbook-system-specs";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { readdirSync } from "node:fs";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Surreal } from "surrealdb";
import { buildRosterXlsx, importCreditorRoster } from "./claims-excel-import";
import { openDataTableRuntime } from "./data-table-runtime";
import { loadFullRecordHistory, loadRecordHistory } from "./record-history";
import { monitorWorkbookLifecycle, type WorkbookLifecycle } from "./workbook-lifecycle";
import { toRecordId } from "./record-id";
import { createBrowserConn, type SurrealConn } from "./surreal";
import { createWorkbookTemplatesStore, templateSheetsForCreate } from "./workbook-templates";
import { createWorkbooksStore } from "./workbooks";

const local = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const scope = { namespace: "main", database: "ws_system_table_edit" };
const clients: Surreal[] = [];
let stop: () => Promise<void> = async () => undefined;
let root: Surreal;
let templateCount = 0;
const conns = {} as Record<"admin" | "participant", SurrealConn>;

async function setup() {
  const binary = process.env.SURREAL_BINARY ?? `${process.env.HOME}/.surrealdb/surreal`;
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const key = { ...await exportJWK(publicKey), kid: "fixture", alg: "ES256" };
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ keys: [key] }) });
  const reservation = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const address = `127.0.0.1:${reservation.port}`;
  reservation.stop(true);
  const authentication = { username: "fixture", password: crypto.randomUUID() };
  const fork = Bun.spawn([binary, "start", "--no-banner", "--log", "none", "--allow-all", "--bind", address,
    "--user", authentication.username, "--pass", authentication.password, "memory"], { stdout: "ignore", stderr: "ignore" });
  stop = async () => {
    fork.kill("SIGKILL");
    await fork.exited;
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    jwks.stop(true);
  };
  const deadline = AbortSignal.timeout(10_000);
  while (!(await fetch(`http://${address}/health`).catch(() => undefined))?.ok) {
    if (deadline.aborted || fork.exitCode !== null) throw new Error("公司 fork 内存进程未就绪");
    await Bun.sleep(25);
  }
  const connect = async () => {
    const client = new Surreal();
    clients.push(client);
    await client.connect(`ws://${address}/rpc`, { reconnect: false });
    return client;
  };
  root = await connect();
  await root.signin(authentication);
  await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${scope.namespace}; USE NS ${scope.namespace}; DEFINE DATABASE IF NOT EXISTS ${scope.database};`).collect();
  await root.use(scope);
  for (const script of await loadTemplateScripts({ oidcJwksUrl: `http://127.0.0.1:${jwks.port}/jwks` })) {
    await root.query(script.sql).collect().catch((cause) => { throw new Error(script.name, { cause }); });
  }
  const packNames = readdirSync(new URL("../../../shared/sql/template-packs", import.meta.url))
    .flatMap((name) => name.endsWith(".surql") ? [name.slice(0, -6)] : []);
  for (const pack of await loadTemplatePackScripts({ selectedPacks: packNames })) await root.query(pack.sql).collect();
  const proof = crypto.randomUUID();
  await root.query(`
    UPDATE resource_quota_plan SET max_sheets = 1000, max_fields_per_sheet = 1000, max_records_per_sheet = 100000;
    UPDATE system_workbook:origin SET verifier = crypto::sha256($proof);
  `, { proof }).collect();
  const system = await connect();
  await system.signin({ ...scope, access: "system_workbook", variables: { proof } });
  await system.query(`BEGIN;
    CREATE workbook:claims_reconciliation CONTENT { name: "债权对账", last_opened_sheet: sheet:claims_creditor_roster };
    CREATE sheet:claims_creditor_roster CONTENT { workbook: workbook:claims_reconciliation, label: "债权人名册", table_name: "creditor_roster", column_defs: $roster };
    CREATE sheet:claims_enterprise_ledger CONTENT { workbook: workbook:claims_reconciliation, label: "企业账面", table_name: "enterprise_ledger", column_defs: $ledger };
    COMMIT;`, {
    roster: ROSTER_COLUMN_DEFS.map(gridColumnToStoredDef), ledger: LEDGER_COLUMN_DEFS.map(gridColumnToStoredDef),
  }).collect();
  for (const access of ["admin", "participant"] as const) {
    const token = await new SignJWT({ ns: scope.namespace, db: scope.database, ac: access, email: `${access}@example.test`,
      ...(access === "admin" ? { RL: ["Owner"] } : {}) })
      .setProtectedHeader({ alg: "ES256", kid: key.kid }).setSubject(access).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const client = await connect();
    await client.use(scope);
    await client.authenticate(token);
    conns[access] = createBrowserConn(client);
  }
  // 每个模板都走产品建簿代码，由管理员会话执行。
  const templates = createWorkbookTemplatesStore({ getConn: () => conns.admin });
  await templates.load();
  const workbooks = createWorkbooksStore({ getConn: () => conns.admin });
  for (const template of templates.templates) {
    const created = await workbooks.createFromTemplate({ ...template, sheets: templateSheetsForCreate(template) }, undefined,
      { includeSampleData: false });
    if (!created) throw new Error(`模板 ${template.key} 建簿失败：${workbooks.error}`);
  }
  templateCount = templates.templates.length;
  // 会议归档表与虚拟办公室审批建表各用自己的生产建表代码。
  const kinds = Object.keys(ARCHIVE_SHEET_SPECS) as ArchiveKind[];
  const archive = buildCreateArchiveSheetsTransaction("workbook:claims_reconciliation",
    kinds.map((kind) => ({ kind, ...ARCHIVE_SHEET_SPECS[kind] })));
  await root.query(archive.ddl).collect();
  await system.query(archive.createSheets, archive.bindings).collect();
  for (const ddl of [
    { op: "define_table", table: "ent_office" },
    { op: "define_field", table: "ent_office", field: "title", type: "string" },
    { op: "define_field", table: "ent_office", field: "amount", type: "decimal" },
  ]) await conns.admin.query(compileOfficeDdl(ddl));
  await root.query(`CREATE sheet:office CONTENT { workbook: workbook:claims_reconciliation, label: "办公室建表",
    table_name: "ent_office", column_defs: $columns }`, { columns: [
    { key: "title", label: "标题", field_type: "text" }, { key: "amount", label: "金额", field_type: "decimal" },
  ] }).collect();
}

const LEDGER = "sheet:claims_enterprise_ledger";
const open = (conn: SurrealConn, sheet: string, workbook = "workbook:claims_reconciliation") => openDataTableRuntime({
  conn, workbookId: workbook as never, dataTableId: sheet as never,
  query: { filters: [], filterMode: "and", sorts: [], hiddenFields: [], groupBy: null },
});
type Runtime = Awaited<ReturnType<typeof open>>;
type SheetRow = { id: unknown; workbook: unknown; table_name: string };
const allSheets = async () => (await root.query<[SheetRow[]]>("SELECT id, workbook, table_name FROM sheet ORDER BY table_name").collect())[0];

/** 两轮取值不同且都满足列约束；引用列指向目标表里真实存在的行。 */
async function sample(column: GridColumnDef, round: 0 | 1): Promise<unknown> {
  switch (column.fieldType) {
    case "single_select": return column.options?.[round] ?? column.options?.[0];
    case "number": case "decimal": return (column.constraints?.min ?? 0) + round + 1;
    case "checkbox": return round === 1;
    case "date": return round ? "2026-12-02T00:00:00.000Z" : "2026-12-01T00:00:00.000Z";
    case "reference": {
      const id = `${column.referenceTable}:ref_${round}`;
      return column.referenceMultiple ? [id] : id;
    }
    default: return `值${round}`;
  }
}

async function createRow(runtime: Runtime, suffix: string) {
  const values: Record<string, unknown> = {};
  for (const column of runtime.snapshot.columns) {
    if (column.fieldType !== "formula") values[column.key] = await sample(column, 0);
  }
  if ("identity_code" in values) values.identity_code = suffix;
  const draft = await runtime.promoteDraft(values);
  if (draft.status !== "promoted") throw new Error(`新增行失败：${JSON.stringify(draft)}`);
  await runtime.refresh();
  return draft.record;
}
const stored = async (id: string) =>
  (await root.query<[Record<string, unknown>[]]>("SELECT * FROM type::record($id)", { id }).collect())[0][0];

describe("工作簿表单元格保存 · 真实 fork", () => {
  beforeAll(async () => { if (process.env.RUN_LOCAL_SURREALDB_TESTS === "1") await setup(); }, 180_000);
  afterAll(async () => { await stop(); });

  for (const role of ["admin", "participant"] as const) {
    local(`${role}：所有核心表与模板包的每一列都能改一格并读回`, async () => {
      const sheets = await allSheets();
      const names = sheets.map((sheet) => sheet.table_name);
      expect(names).toEqual(expect.arrayContaining(["creditor_roster", "enterprise_ledger", "ent_office"]));
      expect(names.filter((name) => name.startsWith("mtg_arch_"))).toHaveLength(Object.keys(ARCHIVE_SHEET_SPECS).length);
      expect(new Set(sheets.map((sheet) => String(sheet.workbook))).size).toBe(templateCount + 1);
      const failures: string[] = [];
      let edited = 0;
      for (const sheet of sheets) {
        // 单独打开：每列都在新的运行时里编辑，等同于刷新页面后的第一次更改。
        const probe = await open(conns[role], String(sheet.id), String(sheet.workbook));
        const columns = probe.snapshot.columns.filter((column) => column.fieldType !== "formula");
        const record = await createRow(probe, `${role}-${sheet.table_name}`);
        await probe.close();
        for (const column of columns) {
          const runtime = await open(conns[role], String(sheet.id), String(sheet.workbook));
          const before = runtime.snapshot.records.find((row) => row.id === record.id)?.values[column.key];
          const next = column.key === "identity_code" ? `${role}-${sheet.table_name}-2` : await sample(column, 1);
          const result = await runtime.updateRecords([{ id: record.id, values: { [column.key]: next } }]);
          await runtime.close();
          const reopened = await open(conns[role], String(sheet.id), String(sheet.workbook));
          const after = reopened.snapshot.records.find((row) => row.id === record.id)?.values[column.key];
          await reopened.close();
          edited += 1;
          // 独立读回必须是新值；仅有一个选项的单选列没有第二个值可改。
          const single = column.fieldType === "single_select" && (column.options?.length ?? 0) < 2;
          if (!result.ok || JSON.stringify(after) !== JSON.stringify(result.value[0]?.values[column.key]) ||
              (!single && JSON.stringify(after) === JSON.stringify(before))) {
            failures.push(`${sheet.table_name}.${column.key}: ${result.ok ? `读回 ${JSON.stringify(after)}` : result.error.message}`);
          }
        }
      }
      console.info(`[cell-save] ${role}: ${sheets.length} 张表，${edited} 列`);
      expect(failures).toEqual([]);
    }, 180_000);
  }


  local("normally created workbook opens, saves and follows trash and restore", async () => {
    const cases = [
      ["1234abcd5678ef90", "abc2d5ff11f4500c"],
      ["ab34abcd5678ef90", "bbc2d5ff11f4500c"],
      ["9876543210987654", "cbc2d5ff11f4500c"],
      ["0123456789012345", "dbc2d5ff11f4500c"],
    ];
    for (const [key, sheetKey] of cases) {
      const keys = [key!, sheetKey!];
      const store = createWorkbooksStore({ getConn: () => conns.admin, generateKey: () => {
        const key = keys.shift();
        if (!key) throw new Error("unexpected additional ID");
        return key;
      } });
      const fixtureName = `Identity fixture ${key}`;
      const created = await store.createBlank(fixtureName);
      expect(created?.id).toBe(`workbook:${key}`);
      const id = created!.id;
      const states: WorkbookLifecycle[] = [];
      const monitor = monitorWorkbookLifecycle(conns.admin, id, state => states.push(state));
      const wait = async (state: WorkbookLifecycle) => {
        const until = performance.now() + 5_000;
        while (states.at(-1) !== state && performance.now() < until) {
          if (states.at(-1) === "unverified" || states.at(-1) === "missing") break;
          await Bun.sleep(10);
        }
        expect(states.at(-1)).toBe(state);
      };
      try {
        await wait("active");
        const sheets = await conns.admin.query<{ id: unknown }>("SELECT id FROM sheet WHERE workbook = $wb", { wb: toRecordId(id) });
        expect(sheets).toHaveLength(1);
        const sheet = String(sheets[0]!.id);
        const runtime = await open(conns.admin, sheet, id);
        let rowId: string;
        try {
          const draft = await runtime.promoteDraft({ name: "before" });
          expect(draft.status).toBe("promoted");
          if (draft.status !== "promoted") throw new Error("fixture draft failed");
          rowId = String(draft.record.id);
          await runtime.refresh();
          const saved = await runtime.updateRecords([{ id: draft.record.id, values: { name: "after" } }]);
          if (!saved.ok) throw new Error(`normal update refused: ${saved.error.code}: ${saved.error.message}`);
          expect(saved.ok).toBe(true);
          expect((await stored(rowId))?.name).toBe("after");
        } finally { await runtime.close(); }
        expect(await store.trash(id)).toBe(true);
        await wait("trash");
        expect((await store.listTrash()).some(wb => wb.name === fixtureName)).toBe(true);
        expect(await store.restore(id)).toBe(true);
        await wait("active");
        const restored = await open(conns.admin, sheet, id);
        try {
          expect(restored.snapshot.records.find(row => String(row.id) === rowId)?.values.name).toBe("after");
          expect((await stored(rowId))?.name).toBe("after");
        } finally { await restored.close(); }
      } finally { monitor.stop(); }
    }
  }, 25_000);


  local("normal import retains confirmed row receipts and pauses on a lost acknowledgement", async () => {
    const source = await buildRosterXlsx([
      ["个人", "合成一", "SYN-OUTCOME-ONE", "", ""],
      ["个人", "合成二", "SYN-OUTCOME-TWO", "", ""],
      ["个人", "合成三", "SYN-OUTCOME-THREE", "", ""],
    ]);
    let submitted = 0;
    const conn = { ...conns.admin, createRecord: (async (table, values, id) => {
      submitted++;
      const row = await conns.admin.createRecord(table, values, id);
      // Only the synthetic caller acknowledgement is interrupted. The
      // underlying normal operation has really committed in the local DB.
      if (submitted === 2) throw { code: "workbook-write-unconfirmed" };
      return row;
    }) as SurrealConn["createRecord"] };
    const result = await importCreditorRoster(conn, source, {
      ensureWorkbook: async () => { throw new Error("halted import must not make another write"); },
    });
    expect(result.importedCount).toBe(1);
    expect(result.outcomeUnknownCount).toBe(1);
    expect(submitted).toBe(2);
    expect(result.rejected.map(row => row.writeIssue?.code)).toEqual(["unconfirmed", "not-submitted"]);
    const rows = await conns.admin.query<{identity_code: string}>(
      "SELECT identity_code FROM creditor_roster WHERE identity_code INSIDE $codes ORDER BY identity_code",
      { codes: ["SYN-OUTCOME-ONE", "SYN-OUTCOME-TWO", "SYN-OUTCOME-THREE"] },
    );
    expect(rows.map(row => row.identity_code)).toEqual(["SYN-OUTCOME-ONE", "SYN-OUTCOME-TWO"]);
  }, 30_000);

  local("两人改同一格：后写者收到冲突且不覆盖；确认后可以覆盖", async () => {
    const first = await open(conns.admin, LEDGER);
    const row = await createRow(first, "conflict");
    const second = await open(conns.participant, LEDGER);
    try {
      expect(await first.updateRecords([{ id: row.id, values: { principal: 700 } }])).toMatchObject({ ok: true });
      const late = await second.updateRecords([{ id: row.id, values: { principal: 800 }, baseValues: { principal: 1 } }]);
      expect(late).toMatchObject({ ok: false, error: { code: "conflict",
        conflict: { fieldKey: "principal", baseValue: 1, attemptedValue: 800, currentValue: 700 } } });
      expect((await stored(row.id))?.principal).toBe(700);
      expect(await second.updateRecords([{ id: row.id, values: { principal: 800 }, baseValues: { principal: 700 } }]))
        .toMatchObject({ ok: true });
      expect((await stored(row.id))?.principal).toBe(800);
    } finally { await first.close(); await second.close(); }
  }, 30_000);

  local("批量粘贴、清空与删除可用；部分失败时说明已保存行数", async () => {
    const runtime = await open(conns.participant, LEDGER);
    try {
      const rows = [];
      for (let index = 0; index < 25; index += 1) rows.push(await createRow(runtime, `bulk-${index}`));
      expect(await runtime.updateRecords(rows.map((row, index) => ({ id: row.id, values: { principal: 1000 + index, note: null } }))))
        .toMatchObject({ ok: true });
      const saved = await Promise.all(rows.map((row) => stored(row.id)));
      expect(saved.map((row) => row?.principal)).toEqual(rows.map((_, index) => 1000 + index));
      expect(saved.every((row) => row?.note === undefined)).toBe(true);
      const partial = await runtime.updateRecords([
        { id: rows[0]!.id, values: { principal: 5 } },
        { id: rows[1]!.id, values: { identity_code: "x".repeat(129) } },
      ]);
      expect(partial).toMatchObject({ ok: false, error: { writeIssue: { code: "schema", savedRows: 1 } } });
      expect((await stored(rows[0]!.id))?.principal).toBe(5);
      expect((await stored(rows[1]!.id))?.identity_code).toBe("bulk-1");
      expect(await runtime.deleteRecords(rows.map((row) => row.id))).toMatchObject({ ok: true });
      expect(await stored(rows[0]!.id)).toBeUndefined();
    } finally { await runtime.close(); }
  }, 60_000);

  local("改动历史由数据库记录：操作人、时间、列、前后值与来源；直连写入也不漏", async () => {
    const actor = String((await conns.participant.query("RETURN [fn::current_user()]"))[0]);
    for (const [sheet, column, next] of [[LEDGER, "principal", 99], ["sheet:claims_creditor_roster", "name", "改名"]] as const) {
      const runtime = await open(conns.participant, sheet);
      try {
        const row = await createRow(runtime, `history-${column}`);
        const before = row.values[column];
        expect(await runtime.updateRecords([{ id: row.id, values: { [column]: next } }])).toMatchObject({ ok: true });
        // 不声明来源的直连写入照样有前后值，且不沿用上一次的来源。
        await conns.admin.updateRecord(row.id, { [column]: before });
        const optional = column === "principal" ? "note" : "contact_name";
        await conns.admin.updateRecord(row.id, { [optional]: "只改这一列" });
        const history = (await loadFullRecordHistory(conns.participant, row.id)).toReversed();
        expect(history.map(({ kind, source, changes }) => ({ kind, source, changes }))).toEqual([
          { kind: "create", source: "sheet", changes: [] },
          { kind: "update", source: "sheet", changes: [{ field: column, before, after: next }] },
          { kind: "update", source: "direct", changes: [{ field: column, before: next, after: before }] },
          // 备注与联系方式只留下发生过改动，不复制内容。
          { kind: "update", source: "direct", changes: [] },
        ]);
        expect(history.every((entry) => entry.hasActor && Boolean(entry.at))).toBe(true);
        expect((await root.query<[unknown[]]>("SELECT VALUE actor FROM activity_event WHERE target = type::record($id) ORDER BY created_at LIMIT 2",
          { id: row.id }).collect())[0].map(String)).toEqual([actor, actor]);
        expect(await loadRecordHistory(conns.participant, row.id, { limit: 2, start: 1 })).toHaveLength(2);
      } finally { await runtime.close(); }
    }
  }, 30_000);

  local("管理员自行添加的列自动进入历史", async () => {
    await conns.admin.query("DEFINE FIELD currency ON TABLE enterprise_ledger TYPE option<string>");
    await conns.admin.query('CREATE enterprise_ledger:currency SET identity_code = "C", principal = 1, book_interest = 0, currency = "CNY"');
    await conns.admin.query('UPDATE enterprise_ledger:currency SET currency = "USD"');
    expect((await loadFullRecordHistory(conns.admin, "enterprise_ledger:currency"))[0]?.changes)
      .toEqual([{ field: "currency", before: "CNY", after: "USD" }]);
  }, 30_000);

  local("历史只增不改，成员不能伪造；删除行后只有管理员能看原值", async () => {
    await conns.participant.query('CREATE enterprise_ledger:locked SET identity_code = "L", principal = 5, book_interest = 0');
    await conns.participant.query("UPDATE enterprise_ledger:locked SET principal = 6");
    const id = "enterprise_ledger:locked";
    const before = await loadFullRecordHistory(conns.admin, id);
    // 数据库管理员会话也被拒绝；普通成员的写入不生效。
    for (const db of [root, conns.admin]) {
      for (const sql of ["UPDATE activity_event SET changes = [] WHERE change_kind != NONE", "DELETE activity_event WHERE change_kind != NONE"]) {
        await expect((async () => { const q = db.query(sql); await ("collect" in q ? q.collect() : q); })()).rejects.toThrow("append only");
      }
    }
    await conns.participant.query("UPDATE activity_event SET changes = [] WHERE change_kind != NONE").catch(() => undefined);
    await conns.participant.query("DELETE activity_event WHERE change_kind != NONE").catch(() => undefined);
    await conns.participant.query(`CREATE activity_event SET verb = "record.write", target = enterprise_ledger:locked,
      change_kind = "update", changes = [{ field: "principal", before: 1, after: 2 }]`).catch(() => undefined);
    expect(await loadFullRecordHistory(conns.admin, id)).toEqual(before);

    await conns.participant.deleteRecord(id);
    const removed = (await loadFullRecordHistory(conns.admin, id))[0];
    expect(removed?.kind).toBe("delete");
    expect(removed?.changes).toEqual(expect.arrayContaining([{ field: "principal", before: 6 }]));
    expect((await loadFullRecordHistory(conns.participant, id)).every((entry) => entry.changes.length === 0)).toBe(true);
  }, 30_000);

  local("登记债权转让会在名册历史中标明来源是债权审查", async () => {
    await conns.admin.query('CREATE creditor_roster:transfer SET subject_type = "enterprise", name = "原债权人", identity_code = "T-1"');
    await conns.admin.query(`CREATE claim_transfer_record SET roster_id = creditor_roster:transfer, original_creditor_name = "原债权人",
      transferee_name = "受让人", transferee_subject_type = "enterprise", transferee_identity_code = "T-2",
      transfer_amount = 10, notice_date = "2026-12-01"`);
    const [latest] = await loadRecordHistory(conns.participant, "creditor_roster:transfer", { limit: 1 });
    expect(latest?.source).toBe("review");
    expect(latest?.changes).toEqual(expect.arrayContaining([
      { field: "name", before: "原债权人", after: "受让人" }, { field: "identity_code", before: "T-1", after: "T-2" },
    ]));
  }, 30_000);
});
