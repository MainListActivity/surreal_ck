import { describe, expect, test } from "bun:test";
import { buildWorkbookRecordActivity } from "@surreal-ck/shared/workbook-record-activity";
import { materializeWorkspaceMigrationSql } from "./workspace-migration-execution";

describe("materializeWorkspaceMigrationSql", () => {
  test("builds one explicit transaction for every dynamic legacy guard", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      {
        async query() {
          return [["ent_beta", "ent_alpha", "ent_alpha"]];
        },
      },
      {
        version: 21,
        name: "021-legacy-quota-cleanup.surql",
        sql: "-- marker",
      },
    );

    expect(sql).toContain("BEGIN TRANSACTION");
    expect(sql).toContain(
      "REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE ent_alpha",
    );
    expect(sql).toContain(
      "REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE ent_beta",
    );
    expect(sql).toContain("REMOVE TABLE IF EXISTS workspace_resource_quota");
    expect(sql).toContain("COMMIT TRANSACTION");
  });

  test("skips persisted table names that are not safe identifiers instead of aborting", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      {
        async query() {
          return [["ent_ok", "sheet; REMOVE DATABASE main"]];
        },
      },
      {
        version: 21,
        name: "021-legacy-quota-cleanup.surql",
        sql: "-- marker",
      },
    );

    expect(sql).toContain("ON TABLE ent_ok");
    expect(sql).not.toContain("REMOVE DATABASE main");
    expect(sql).toContain("REMOVE TABLE IF EXISTS workspace_resource_quota");
  });

  test("materializes the residual guard sweep for post-cleanup entity tables", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      {
        async query() {
          return [["ent_beta_main", "ent_alpha_main"]];
        },
      },
      {
        version: 39,
        name: "039-legacy-quota-guard-residual.surql",
        sql: "-- marker",
      },
    );

    expect(sql).toContain("REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE ent_alpha_main");
    expect(sql).toContain("REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE ent_beta_main");
    expect(sql).toContain("REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE sheet");
    expect(sql).not.toContain("REMOVE TABLE");
  });

  test("residual sweep covers non-ent_ sheet tables and skips unsafe names", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      {
        async query() {
          return [["qa_ver03_materials", "ent_ok", "bad name; DROP TABLE x"]];
        },
      },
      { version: 39, name: "039-legacy-quota-guard-residual.surql", sql: "-- marker" },
    );

    expect(sql).toContain(
      "REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE qa_ver03_materials",
    );
    expect(sql).toContain(
      "REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE ent_ok",
    );
    expect(sql).not.toContain("bad name");
    expect(sql).not.toContain("DROP TABLE x");
  });

  test("upgrades existing dynamic tables to record update activity evidence", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      { async query() { return [["ent_beta_main", "ent_alpha_main"]]; } },
      { version: 29, name: "029-record-update-activity.surql", sql: "-- marker" },
    );
    expect(sql).toContain("ON TABLE ent_alpha_main");
    expect(sql).toContain('$event = "UPDATE"');
    expect(sql).toContain('ELSE { "record.write" }');
  });

  test("activity backfill covers non-ent_ sheet tables and skips unsafe names", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      { async query() { return [["qa_ver03_materials", "ent_ok_main", "ent_bad; DELETE user"]]; } },
      { version: 29, name: "029-record-update-activity.surql", sql: "-- marker" },
    );
    expect(sql).toContain("ON TABLE ent_ok_main");
    expect(sql).toContain("ON TABLE qa_ver03_materials");
    expect(sql).not.toContain("ent_bad");
  });

  test("materializes workbook trash guards for every safe sheet table", async () => {
    const sql = await materializeWorkspaceMigrationSql(
      { async query() { return [["ent_claims", "qa_materials", "bad name; DROP TABLE user"]]; } },
      { version: 106, name: "106-workbook-trash.surql", sql: "-- marker" },
    );
    expect(sql).toContain("fn::workbook_is_active");
    expect(sql).toContain("ON TABLE ent_claims");
    expect(sql).toContain("ON TABLE qa_materials");
    expect(sql).not.toContain("bad name");
    expect(sql).not.toContain("DROP TABLE user");
  });

  describe("119 workbook entity activity", () => {
    const migration = { version: 119, name: "119-workbook-entity-lifecycle.surql", sql: "-- static marker" };
    function fixture(bound: string[], events: Record<string, string | undefined>) {
      const queries: string[] = [];
      return { queries, db: { async query(sql: string) {
        queries.push(sql);
        if (sql === "SELECT VALUE table_name FROM sheet;") return [bound];
        if (sql === "INFO FOR DB;") return [{ tables: Object.fromEntries(Object.keys(events).map(name => [name, `DEFINE TABLE ${name}`])) }];
        const names = [...sql.matchAll(/INFO FOR TABLE ([a-z0-9_]+);/gu)].map(match => match[1]);
        if (!names.length) throw new Error("unexpected metadata query");
        return names.map(name => ({ events: events[name] === undefined ? {} : { record_activity: events[name] } }));
      } } };
    }
    test("actual generated/bound tables are handled once, without creating dangling bindings or altering other definitions", async () => {
      const { db, queries } = fixture(["ent_bound", "ent_bound", "qa_registered", "qa_missing", "invalid name", "creditor_roster"], {
        ent_bound: undefined, ent_unbound: undefined, qa_registered: undefined,
        mtg_arch_0123456789abcdef: undefined, qa_legacy: buildWorkbookRecordActivity("qa_legacy"),
        nonbusiness: undefined, creditor_roster: undefined,
      });
      const sql = await materializeWorkspaceMigrationSql(db, migration);
      expect(sql.startsWith("BEGIN TRANSACTION;\n-- static marker")).toBe(true);
      expect(sql.endsWith("COMMIT TRANSACTION;")).toBe(true);
      for (const name of ["ent_bound", "ent_unbound", "qa_registered", "mtg_arch_0123456789abcdef", "qa_legacy"]) expect(sql.match(new RegExp(`ON TABLE ${name}\\b`, "gu"))).toHaveLength(1);
      for (const name of ["qa_missing", "invalid name", "nonbusiness", "creditor_roster"]) expect(sql).not.toContain(name);
      expect(queries.every(query => query.startsWith("SELECT VALUE table_name FROM sheet") || query.startsWith("INFO FOR DB") || query.startsWith("INFO FOR TABLE"))).toBe(true);
      expect(sql).not.toContain("ALTER TABLE");
    });
    test("an unclassified existing activity event stops before any DDL", async () => {
      const { db, queries } = fixture(["ent_example"], { ent_example: 'DEFINE EVENT record_activity ON ent_example WHEN $event = "CREATE" THEN { RETURN NONE; }' });
      await expect(materializeWorkspaceMigrationSql(db, migration)).rejects.toThrow("1 custom activity definitions");
      expect(queries.every(query => !query.includes("DEFINE EVENT"))).toBe(true);
    });
  });

  describe("entity member permissions (043)", () => {
    const script = { version: 43, name: "043-entity-member-permissions.surql", sql: "-- marker" };

    function fakeDb(tableNames: string[], tables: Record<string, string>) {
      return {
        async query(sql: string) {
          if (sql.includes("FROM sheet")) return [tableNames];
          if (sql.includes("INFO FOR DB")) return [{ tables }];
          throw new Error(`unexpected query: ${sql}`);
        },
      };
    }

    test("registered entity tables without PERMISSIONS get the member DML clause", async () => {
      const sql = await materializeWorkspaceMigrationSql(
        fakeDb(
          ["ent_beta_main", "ent_alpha_main"],
          {
            ent_alpha_main: "DEFINE TABLE ent_alpha_main TYPE ANY SCHEMALESS CHANGEFEED 1w",
            ent_beta_main: "DEFINE TABLE ent_beta_main TYPE ANY SCHEMALESS CHANGEFEED 1w PERMISSIONS NONE",
          },
        ),
        script,
      );
      expect(sql).toContain("BEGIN TRANSACTION");
      expect(sql).toContain(
        "ALTER TABLE ent_alpha_main PERMISSIONS FOR select, create, update, delete WHERE fn::current_user() != NONE AND fn::current_user().disabled_at = NONE;",
      );
      expect(sql).toContain("ALTER TABLE ent_beta_main");
      expect(sql).toContain("COMMIT TRANSACTION");
    });

    test("custom PERMISSIONS are preserved untouched and reported", async () => {
      const sql = await materializeWorkspaceMigrationSql(
        fakeDb(
          ["ent_fixed", "ent_custom", "ent_full"],
          {
            ent_fixed: "DEFINE TABLE ent_fixed TYPE ANY SCHEMALESS",
            ent_custom: "DEFINE TABLE ent_custom TYPE ANY SCHEMALESS PERMISSIONS FOR select WHERE $auth.is_admin = true, FOR create, update, delete NONE",
            ent_full: "DEFINE TABLE ent_full TYPE ANY SCHEMALESS PERMISSIONS FULL",
          },
        ),
        script,
      );
      expect(sql).toContain("ALTER TABLE ent_fixed");
      expect(sql).not.toContain("ALTER TABLE ent_custom");
      expect(sql).not.toContain("ALTER TABLE ent_full");
    });

    test("unregistered tables are untouched; unsafe names and dangling registry rows are skipped", async () => {
      const sql = await materializeWorkspaceMigrationSql(
        fakeDb(
          ["ent_registered", "ent_missing", "bad; DROP TABLE user"],
          {
            ent_registered: "DEFINE TABLE ent_registered TYPE ANY SCHEMALESS",
            ent_unregistered: "DEFINE TABLE ent_unregistered TYPE ANY SCHEMALESS",
          },
        ),
        script,
      );
      expect(sql).toContain("ALTER TABLE ent_registered");
      expect(sql).not.toContain("ent_missing");
      expect(sql).not.toContain("ent_unregistered");
      expect(sql).not.toContain("DROP TABLE");
    });

    test("nothing to apply emits a harmless no-op marker", async () => {
      const sql = await materializeWorkspaceMigrationSql(
        fakeDb(["ent_custom"], {
          ent_custom: "DEFINE TABLE ent_custom TYPE ANY SCHEMALESS PERMISSIONS FOR select WHERE $auth != NONE",
        }),
        script,
      );
      expect(sql).toContain("RETURN");
      expect(sql).not.toContain("ALTER TABLE");
    });
  });
});
