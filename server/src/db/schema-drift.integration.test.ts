import { expect, test } from "bun:test";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { loadTemplatePackScripts } from "@surreal-ck/shared/template-packs";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";
import { ensureSystemSchema } from "./system-schema";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";
import { buildRepairSql, scanDatabase, type DriftQueryClient } from "./schema-drift";

const binary = process.env.SURREAL_BINARY;

async function start(executable: string) {
  const port = 34000 + Math.floor(Math.random() * 10000);
  const url = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn([executable, "start", "--allow-all", "--bind", `127.0.0.1:${port}`,
    "--user", "root", "--pass", "drift-test", "memory"], { stdout: "ignore", stderr: "ignore" });
  const db = new Surreal();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { ready = (await fetch(`${url}/health`)).ok; } catch { /* startup */ }
      if (ready) break;
      await Bun.sleep(100);
    }
    if (!ready) throw new Error("drift test database did not become ready");
    await db.connect(`${url}/rpc`, { reconnect: false });
    await db.signin({ username: "root", password: "drift-test" });
    return { db, async close() { await db.close(); proc.kill("SIGTERM"); await proc.exited; } };
  } catch (error) {
    await db.close(); proc.kill(); await proc.exited; throw error;
  }
}

test.skipIf(!binary)("漂移扫描：真实 schema 全量零误报 + 修复 SQL 幂等", async () => {
  const instance = await start(binary!);
  try {
    const db = instance.db;
    await db.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system;");
    await db.use({ namespace: "main", database: "_system" });
    const client = {
      use: async (scope: { namespace: string; database: string }) => db.use(scope),
      query: async (sql: string, params?: Record<string, unknown>) => db.query(sql, params).collect(),
    };
    await ensureSystemSchema(client, { namespace: "main" });

    for (const database of ["platform_content", "ws_drift"]) {
      await db.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
      await db.use({ namespace: "main", database });
      if (database === "platform_content") {
        for (const script of await loadPlatformContentScripts()) await db.query(script.sql).collect();
      } else {
        for (const script of await loadTemplateScripts({ oidcJwksUrl: "http://127.0.0.1:9/jwks" })) {
          await db.query(await materializeWorkspaceMigrationSql(client, script)).collect();
        }
        for (const pack of await loadTemplatePackScripts({ selectedPacks: ["legal-starter", "bankruptcy-claims"] })) {
          await db.query(pack.sql).collect();
        }
      }
    }

    // 保留字字段名（INFO 反引号错位，生产误报实证）：健康行必须零误报。
    await db.use({ namespace: "main", database: "ws_drift" });
    await db.query(`
      DEFINE TABLE IF NOT EXISTS seq_probe SCHEMAFULL;
      DEFINE FIELD IF NOT EXISTS sequence ON seq_probe TYPE int;
      DEFINE FIELD IF NOT EXISTS label ON seq_probe TYPE string;
    `).collect();
    await db.query("CREATE seq_probe:1 SET sequence = 5, label = 'x';").collect();

    // 零误报门禁：全部迁移落库后的种子数据必须干净——误报会阻断每一次发布。
    const scanner: DriftQueryClient = {
      use: async (scope) => db.use(scope),
      query: async (sql) => db.query(sql).collect(),
    };
    for (const database of ["_system", "platform_content", "ws_drift"]) {
      const scan = await scanDatabase(scanner, "main", database);
      expect(scan.errors).toEqual([]);
      if (scan.drifted.length > 0) {
        const detail = scan.drifted.map((d) =>
          `${d.table} rows=${d.rows} missing=${JSON.stringify(d.missingRequired)}`
          + ` mismatch=${JSON.stringify(d.typeMismatch)} extra=${d.extraFieldNames.join("+")}`).join("; ");
        throw new Error(`${database} 误报漂移: ${detail}`);
      }
      expect(scan.tables).toBeGreaterThan(0);
    }

    // 修复 SQL 对健康行幂等：执行后行内容不变（?? 合流 no-op，updated_at 类 VALUE 字段除外）。
    await db.use({ namespace: "main", database: "ws_drift" });
    const repair = buildRepairSql("workbook_template", { quick_tasks: "[]", sheet_defs: "[]", column_defs: "[]", builtin: "false", sort_order: "0" });
    expect(repair).not.toBeNull();
    const before = await db.query("SELECT key, quick_tasks, builtin, sort_order FROM workbook_template ORDER BY key;").collect();
    await db.query(repair!).collect();
    const after = await db.query("SELECT key, quick_tasks, builtin, sort_order FROM workbook_template ORDER BY key;").collect();
    expect(after).toEqual(before);
  } finally {
    await instance.close();
  }
}, 120_000);
