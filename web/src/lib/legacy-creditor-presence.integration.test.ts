import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { RecordId, Surreal } from "surrealdb";
import { ROSTER_COLUMN_DEFS } from "@surreal-ck/shared/workbook-system-specs";
import { gridColumnToStoredDef } from "@surreal-ck/shared/field-schema";
import { createBrowserConn } from "./surreal";
import { openDataTableRuntime } from "./data-table-runtime";
import type { LegacyCreditorPresence } from "./legacy-creditor-presence";

const binary = process.env.SURREAL_BINARY;
const view = { filters: [], filterMode: "and" as const, sorts: [], hiddenFields: [], groupBy: null };

// 独立内存 fork，真实 RECORD 权限、真实 LIVE；root 仅负责本地合成夹具。
test.skipIf(!binary)("真实 fork：历史值在 500 行窗口之外、被筛选排除，仍正确匹配；成员不可见记录不泄漏", async () => {
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") { server.close(); return reject(new Error("port unavailable")); }
      server.close(() => resolve(address.port));
    });
  });
  const password = crypto.randomUUID();
  const proc = Bun.spawn([binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  const root = new Surreal(), member = new Surreal();
  let runtime: Awaited<ReturnType<typeof openDataTableRuntime>> | undefined;
  let adminRuntime: Awaited<ReturnType<typeof openDataTableRuntime>> | undefined;
  let stop: (() => void) | undefined;
  let stopAdmin: (() => void) | undefined;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch { /* 独立进程启动 */ }
      await Bun.sleep(50);
    }
    expect(ready).toBe(true);
    const url = `ws://127.0.0.1:${port}/rpc`;
    const scope = { namespace: "legacy_fixture", database: "workspace_fixture" };
    await root.connect(url);
    await root.signin({ username: "test", password });
    await root.query("DEFINE NAMESPACE legacy_fixture; USE NS legacy_fixture; DEFINE DATABASE workspace_fixture;").collect();
    await root.use(scope);
    await root.query(`
      DEFINE TABLE user SCHEMALESS;
      DEFINE TABLE employee_credential SCHEMALESS PERMISSIONS NONE;
      DEFINE ACCESS fixture_access ON DATABASE TYPE RECORD SIGNIN (
        SELECT * FROM user WHERE subject = $subject AND id = (SELECT VALUE employee FROM employee_credential WHERE secret = $pass LIMIT 1)[0]
      );
      CREATE user:member CONTENT { subject: "member" };
      CREATE employee_credential:member CONTENT { employee: user:member, secret: "fixture-pass" };
      DEFINE TABLE sheet SCHEMALESS PERMISSIONS FOR select WHERE $auth != NONE;
      CREATE sheet:roster CONTENT { workbook: workbook:w, label: "名册", table_name: "creditor_roster", column_defs: $columns };
      CREATE sheet:ordinary CONTENT { workbook: workbook:w, label: "普通", table_name: "ent_fixture", column_defs: $columns };
      DEFINE TABLE creditor_roster SCHEMALESS PERMISSIONS FOR select WHERE $auth != NONE AND visible = true;
      DEFINE TABLE ent_fixture SCHEMALESS PERMISSIONS FOR select WHERE $auth != NONE;
      CREATE ent_fixture:ordinary CONTENT { subject_type: "individual" };
    `, { columns: ROSTER_COLUMN_DEFS.map(gridColumnToStoredDef) }).collect();
    await root.query("INSERT INTO creditor_roster $rows", { rows: Array.from({ length: 500 }, (_, i) => ({
      id: new RecordId("creditor_roster", `a${String(i).padStart(3, "0")}`),
      subject_type: "person", name: `Person ${i}`, identity_code: `SYN-${i}`, visible: true,
    })) }).collect();
    await root.query('CREATE creditor_roster:z_history CONTENT { subject_type: "individual", name: "Legacy", identity_code: "OLD-1", visible: true }').collect();
    await member.connect(url);
    await member.signin({ ...scope, access: "fixture_access", variables: { subject: "member", pass: "fixture-pass" } });
    await member.use(scope);
    const conn = createBrowserConn(member);
    const query = conn.query.bind(conn);
    const presenceQueries: string[] = [];
    conn.query = (async (sql, bindings) => {
      if (sql.includes("subject_type = $legacy")) presenceQueries.push(sql);
      return query(sql, bindings);
    }) as typeof conn.query;
    runtime = await openDataTableRuntime({ conn, workbookId: "workbook:w", dataTableId: "sheet:roster", query: view });
    expect(runtime.snapshot.records).toHaveLength(500);
    expect(runtime.snapshot.records.every(row => row.values.subject_type === "person")).toBe(true);
    expect(presenceQueries).toHaveLength(0);
    let present: LegacyCreditorPresence = null;
    const observed: LegacyCreditorPresence[] = [];
    stop = runtime.watchLegacyCreditorPresence(value => { present = value; observed.push(value); });
    async function until(expected: boolean) {
      for (let i = 0; i < 100 && present !== expected; i++) await Bun.sleep(30);
      expect(present).toBe(expected);
    }
    await until(true);
    expect(presenceQueries).toEqual(["SELECT id FROM type::table($tb) WHERE subject_type = $legacy LIMIT 1"]);
    await runtime.setQuery({ ...view, filters: [{ key: "subject_type", op: "eq", value: "person" }] });
    expect(runtime.snapshot.records).toHaveLength(500);
    expect(present).toBe(true);
    expect(presenceQueries).toHaveLength(1);
    await runtime.setQuery({ ...view, filters: [{ key: "subject_type", op: "eq", value: "individual" }] });
    expect(runtime.snapshot.records.map(row => row.values.subject_type)).toEqual(["individual"]);
    expect(present).toBe(true);
    expect(presenceQueries).toHaveLength(1);
    await root.query('UPDATE creditor_roster:a000 SET name = "ordinary edit"').collect();
    await Bun.sleep(650);
    expect(presenceQueries).toHaveLength(1);
    await root.query("DELETE creditor_roster:z_history").collect();
    await until(false);
    expect(presenceQueries).toHaveLength(2);
    // 原筛选仍精确针对被删历史值，而非悄悄改成 person。
    expect(runtime.snapshot.query.filters[0]?.value).toBe("individual");

    const beforeHidden = observed.length;
    await root.query('CREATE creditor_roster:z_hidden CONTENT { subject_type: "individual", name: "Hidden", identity_code: "OLD-2", visible: false }').collect();
    await Bun.sleep(650);
    expect(present).toBe(false);
    expect(observed.slice(beforeHidden)).not.toContain(true);
    await runtime.refresh();
    await until(false);
    // 非当前成员可读的记录不能成为筛选选项存在证据。
    expect(presenceQueries).toHaveLength(3);
    await root.query('CREATE creditor_roster:z_new CONTENT { subject_type: "individual", name: "New legacy fixture", identity_code: "OLD-3", visible: true }').collect();
    await until(true);
    // 已授权的真实 LIVE 持久化见证本身就能证明存在，无须再发存在查询。
    expect(presenceQueries).toHaveLength(3);
    await root.query('UPDATE creditor_roster:z_new SET subject_type = "person"').collect();
    await until(false);
    expect(presenceQueries).toHaveLength(4);
    adminRuntime = await openDataTableRuntime({ conn: createBrowserConn(root), workbookId: "workbook:w", dataTableId: "sheet:roster", query: view });
    let adminPresence: LegacyCreditorPresence = null;
    stopAdmin = adminRuntime.watchLegacyCreditorPresence(value => { adminPresence = value; });
    for (let i = 0; i < 100 && adminPresence !== true; i++) await Bun.sleep(30);
    expect(adminPresence).toBe(true);

    stop(); stop = undefined;
    await runtime.close(); runtime = undefined;
    const ordinary = await openDataTableRuntime({ conn, workbookId: "workbook:w", dataTableId: "sheet:ordinary", query: view });
    try {
      let ordinaryPresence: LegacyCreditorPresence = null;
      const off = ordinary.watchLegacyCreditorPresence(value => { ordinaryPresence = value; });
      expect(ordinaryPresence).toBe(false);
      expect(presenceQueries).toHaveLength(4);
      off();
    } finally { await ordinary.close(); }
  } finally {
    stop?.(); stopAdmin?.();
    await Promise.allSettled([runtime?.close(), adminRuntime?.close()]);
    await Promise.allSettled([member.close(), root.close()]);
    proc.kill();
    await proc.exited;
  }
}, 30_000);
