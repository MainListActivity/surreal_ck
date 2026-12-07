import { expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { Surreal } from "surrealdb";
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
