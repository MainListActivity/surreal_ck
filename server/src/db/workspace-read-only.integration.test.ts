import { expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";
import { migrateAllWorkspaces } from "./migration-runner";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1")(
  "同一 RECORD 会话随权益截止及恢复拒绝或允许写入，并始终可读",
  async () => {
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
    const namespace = "main";
    const database = `readonly_${crypto.randomUUID().replaceAll("-", "")}`;
    const root = new Surreal();
    const participant = new Surreal();
    try {
      await root.connect(url, { authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      } });
      await root.query(`DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE ${database};`);
      await root.use({ namespace, database });
      await root.query(`
        DEFINE TABLE fixture_user PERMISSIONS NONE;
        CREATE fixture_user:member;
        DEFINE ACCESS participant ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM fixture_user:member)
          DURATION FOR SESSION 1h;
        DEFINE ACCESS employee ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM fixture_user:member)
          DURATION FOR SESSION 1h;
        DEFINE TABLE fixture PERMISSIONS FULL;
      `);
      const migration = (await loadTemplateScripts()).find(({ version }) => version === 92)!;
      const sql = await materializeWorkspaceMigrationSql({ query: (query) => root.query(query).collect() }, migration);
      await root.query(sql);
      await participant.connect(url, { namespace, database });
      await participant.signin({ namespace, database, access: "participant", variables: {} });
      const employee = await participant.forkSession();
      await employee.signin({ namespace, database, access: "employee", variables: {} });
      await participant.query("CREATE fixture:kept SET value = 1;");
      await root.query("UPSERT workspace_write_state:current SET hosted = true, writable_until = time::now() - 1s;");
      for (const statement of [
        "CREATE fixture:blocked SET value = 2;",
        "UPDATE fixture:kept SET value = 3;",
        "DELETE fixture:kept;",
        "UPDATE workspace_write_state:current SET hosted = false;",
      ]) {
        await participant.query(statement).collect().catch(() => undefined);
      }
      expect(await participant.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[1]]);
      await employee.query("UPDATE fixture:kept SET value = 5;").collect().catch(() => undefined);
      expect(await employee.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[1]]);
      expect(await root.query("SELECT VALUE hosted FROM workspace_write_state:current;").collect()).toEqual([[true]]);
      await root.query("UPDATE workspace_write_state:current SET writable_until = time::now() + 1h;");
      await participant.query("UPDATE fixture:kept SET value = 4;");
      expect(await participant.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[4]]);
      await employee.query("UPDATE fixture:kept SET value = 5;").collect();
      expect(await employee.query("SELECT VALUE value FROM fixture;").collect()).toEqual([[5]]);
      await employee.closeSession();
    } finally {
      await Promise.allSettled([participant.close(), root.close()]);
    }
  },
);

test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1").each(["旧资源身份定义", "身份正常但缺嵌入表"])(
  "092 后修复%s仍拦截同一 RECORD 会话的写入",
  async (scenario) => {
    const missingEmbedding = scenario === "身份正常但缺嵌入表";
    const url = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
    const namespace = `readonly_repair_${crypto.randomUUID().replaceAll("-", "")}`;
    const database = "ws_resource_repair";
    const root = new Surreal();
    const participant = new Surreal();
    try {
      await root.connect(url, { authentication: {
        username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
        password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
      } });
      await root.query(`DEFINE NAMESPACE ${namespace}; USE NS ${namespace};
        DEFINE DATABASE _system; DEFINE DATABASE ${database};`);
      await root.use({ namespace, database: "_system" });
      await root.query("CREATE workspace:repair SET db_name = $database, status = 'active';", { database });
      await root.use({ namespace, database });
      await root.query(`
        DEFINE TABLE user PERMISSIONS NONE;
        CREATE user:member SET is_admin = true;
        DEFINE ACCESS participant ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM user:member)
          DURATION FOR SESSION 1h;
        CREATE schema_version:current SET version = 92;
      `);
      const scripts = await loadTemplateScripts();
      const migrationDb = {
        use: root.use.bind(root),
        query: (sql: string, bindings?: Record<string, unknown>) => root.query(sql, bindings).collect(),
      };
      for (const version of missingEmbedding ? [8, 9, 22, 92] : [8, 9, 92]) {
        await root.query(await materializeWorkspaceMigrationSql(migrationDb, scripts.find(script => script.version === version)!));
      }
      await participant.connect(url, { namespace, database });
      await participant.signin({ namespace, database, access: "participant", variables: {} });
      await participant.query("CREATE research_session:kept SET query = 'original', resource_type = 'fixture', status = 'open';");
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["original"]]);
      await root.query("UPDATE workspace_write_state:current SET hosted = true, writable_until = time::now() - 1s;");
      if (missingEmbedding) {
        await root.query("REMOVE TABLE resource_embedding; REMOVE TABLE workspace_embedding_profile;");
      }
      await migrateAllWorkspaces(migrationDb, { namespace, loadScripts: async () => scripts });
      await root.use({ namespace, database });

      const [identity] = await root.query<[{ fields: { created_by: string } }]>("INFO FOR TABLE research_session;").collect();
      expect(identity.fields.created_by).toContain("fn::current_user()");
      const [catalog] = await root.query<[{ tables: { name: string; permissions: Record<string, string> }[] }]>(
        "INFO FOR DB STRUCTURE;",
      ).collect();
      for (const table of ["research_session", "resource_item", "resource_embedding", "workspace_embedding_profile"]) {
        const permissions = catalog.tables.find(entry => entry.name === table)?.permissions;
        for (const action of ["create", "update", "delete"]) {
          expect(permissions?.[action]).toContain("fn::workspace_writes_allowed()");
        }
        expect(permissions?.select).not.toContain("fn::workspace_writes_allowed()");
      }
      await participant.query("UPDATE research_session:kept SET query = 'blocked';").collect().catch(() => undefined);
      await participant.query("DELETE research_session:kept;").collect().catch(() => undefined);
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["original"]]);
      const createEmbedding = () => participant.query(`CREATE resource_embedding:fixture SET
        resource = resource_item:fixture, profile_key = "default", provider = "fixture", model = "fixture",
        dimensions = 1, profile_version = "v1", embedding_text_hash = "fixture", status = "pending";`).collect();
      if (missingEmbedding) {
        await createEmbedding().catch(() => undefined);
        expect(await participant.query("SELECT VALUE status FROM resource_embedding;").collect()).toEqual([[]]);
      }
      await root.query("UPDATE workspace_write_state:current SET writable_until = time::now() + 1h;");
      await participant.query("UPDATE research_session:kept SET query = 'resumed';");
      expect(await participant.query("SELECT VALUE query FROM research_session;").collect()).toEqual([["resumed"]]);
      if (missingEmbedding) {
        await createEmbedding();
        expect(await participant.query("SELECT VALUE status FROM resource_embedding;").collect()).toEqual([["pending"]]);
      }
    } finally {
      await Promise.allSettled([participant.close(), root.close()]);
    }
  },
);
