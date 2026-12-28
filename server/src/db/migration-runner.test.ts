import { describe, expect, test } from "bun:test";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { NATIVE_QUOTA_EXPECTED_CONTRACT } from "@surreal-ck/shared/native-quota";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionUnavailableError, QueryError, RecordId, ThrownError, ValidationError } from "surrealdb";
import { migrateAllWorkspaces } from "./migration-runner";
import { currentResourceLibrarySnapshot } from "./resource-library-repair";

type QueryCall = {
  sql: string;
  params?: Record<string, unknown>;
};

type WorkspaceFixture = {
  id: string;
  dbName: string;
  schemaVersion: number;
  status?: string;
  hostedPurgeStartedAt?: string;
  testOrigin?: string;
  quotaMigrationState?: string;
  legacyCleanupAfter?: string;
  lastMigrationError?: string | null;
  lastMigrationVersion?: number | null;
};

class FakeMigrationClient {
  readonly useCalls: Array<{ namespace: string; database: string }> = [];
  readonly queryCalls: QueryCall[] = [];
  readonly removedDatabases = new Set<string>();
  onMigration?: (database: string, sql: string) => void;
  currentDatabase = "_system";

  constructor(
    private readonly workspaces: WorkspaceFixture[],
    private readonly failOnDb?: string,
    private readonly missingResourceLibrary = new Set<string>(),
    private readonly resourceProbeError?: string,
    private readonly legacyResourceIdentity = new Set<string>(),
  ) {}

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
    this.currentDatabase = scope.database;
  }

  async query(sql: string, params?: Record<string, unknown>): Promise<unknown[]> {
    this.queryCalls.push({ sql, params });

    if (sql.endsWith("RETURN $resource_before_snapshot;")) return [currentResourceLibrarySnapshot()];

    if (sql === "SELECT VALUE count() FROM workspace GROUP ALL;") {
      return [[this.workspaces.length]];
    }

    if (sql.includes("SELECT") && (sql.includes("FROM workspace") || sql.includes("FROM $range"))) {
      return [
        this.workspaces.map((workspace) => ({
          id: workspace.id,
          db_name: workspace.dbName,
          status: workspace.status,
          hosted_purge_started_at: workspace.hostedPurgeStartedAt,
          test_origin: workspace.testOrigin,
          quota_migration_state: workspace.quotaMigrationState ?? "not_started",
          legacy_cleanup_after: workspace.legacyCleanupAfter,
        })),
      ];
    }

    if (sql === "SELECT id FROM $workspace;" && this.currentDatabase === "_system") {
      return [this.workspaces.filter((row) => row.id === params?.workspace).map(({ id }) => ({ id }))];
    }

    if (sql === "INFO FOR NS;" && this.currentDatabase === "_system") {
      return [{ databases: Object.fromEntries(this.workspaces
        .filter(({ dbName }) => !this.removedDatabases.has(dbName))
        .map(({ dbName }) => [dbName, `DEFINE DATABASE ${dbName}`])) }];
    }

    if (sql.includes("schema_version:current") && sql.includes("workspace_embedding_profile:default") && sql.includes("INFO FOR TABLE research_session")) {
      if (this.resourceProbeError && this.currentDatabase === this.failOnDb) {
        throw new Error(this.resourceProbeError);
      }
      if (this.missingResourceLibrary.has(this.currentDatabase)) {
        throw new Error("The table 'workspace_embedding_profile' does not exist");
      }
      const workspace = this.workspaces.find((entry) => entry.dbName === this.currentDatabase);
      const defaultExpression = this.legacyResourceIdentity.has(this.currentDatabase)
        ? "$auth"
        : "fn::current_user()";
      return [
        [{ version: workspace?.schemaVersion ?? 0 }],
        null,
        { fields: { created_by: `DEFINE FIELD created_by ON research_session TYPE record<user> DEFAULT ${defaultExpression}` } },
      ];
    }

    if (sql.includes("SELECT") && sql.includes("schema_version:current")) {
      const workspace = this.workspaces.find((entry) => entry.dbName === this.currentDatabase);
      return [[{ version: workspace?.schemaVersion ?? 0 }]];
    }

    if (sql.includes("FROM ONLY workspace_embedding_profile:default")) {
      if (this.resourceProbeError && this.currentDatabase === this.failOnDb) {
        throw new Error(this.resourceProbeError);
      }
      if (this.missingResourceLibrary.has(this.currentDatabase)) {
        throw new Error("The table 'workspace_embedding_profile' does not exist");
      }
      return [[null]];
    }

    if (sql.includes("INFO FOR TABLE research_session")) {
      const defaultExpression = this.legacyResourceIdentity.has(this.currentDatabase)
        ? "$auth"
        : "fn::current_user()";
      return [{ fields: { created_by: `DEFINE FIELD created_by ON research_session TYPE record<user> DEFAULT ${defaultExpression}` } }];
    }

    if (sql.startsWith("-- migration")) {
      this.onMigration?.(this.currentDatabase, sql);
      if (this.currentDatabase === this.failOnDb) {
        throw new ValidationError({ kind: "Validation", message: "invalid migration SQL" });
      }
    }

    if (sql.includes("UPSERT schema_version:current")) {
      const workspace = this.workspaces.find((entry) => entry.dbName === this.currentDatabase);
      if (workspace) workspace.schemaVersion = Number(params?.version ?? 0);
      return [[]];
    }

    if (sql.includes("UPDATE $workspace SET") || sql.includes("UPDATE $workspace SET")) {
      const workspace = this.workspaces.find((entry) => entry.id === params?.workspace);
      if (workspace) {
        if (params?.version !== undefined && params?.version !== null) {
          workspace.lastMigrationVersion = Number(params.version);
        }
        if ("error" in (params ?? {})) {
          workspace.lastMigrationError = (params?.error as string | null) ?? null;
        }
        if (params?.quotaMigrationState === "cleanup_done") {
          workspace.quotaMigrationState = "cleanup_done";
        }
      }
      return [[]];
    }

    return [[]];
  }
}

function fakeScripts(...versions: number[]): WorkspaceTemplateScript[] {
  return versions.map((version) => ({
    version,
    name: `${String(version).padStart(3, "0")}-fixture.surql`,
    sql: `-- migration ${version}`,
  }));
}

describe("workspace migration runner", () => {
  test("已有工作区只应用加载器自动发现的更高版本 SurQL 脚本", async () => {
    const migrationsDir = await mkdtemp(join(tmpdir(), "surreal-ck-migrate-workspace-"));
    try {
      await writeFile(join(migrationsDir, "001-base.surql"), "-- base migration", "utf8");
      await writeFile(join(migrationsDir, "002-existing.surql"), "-- existing migration", "utf8");
      await writeFile(join(migrationsDir, "003-auto-discovered.surql"), "-- newly added fixture", "utf8");
      const db = new FakeMigrationClient([
        { id: "workspace:behind", dbName: "ws_behind", schemaVersion: 2 },
      ]);

      const result = await migrateAllWorkspaces(db, {
        namespace: "main",
        loadScripts: () => loadTemplateScripts({ migrationsDir }),
      });

      expect(result.migrated).toEqual([
        { dbName: "ws_behind", fromVersion: 2, toVersion: 3 },
      ]);
      const appliedScripts = db.queryCalls
        .map((call) => call.sql.trim())
        .filter((sql) => sql.startsWith("--"));
      expect(appliedScripts).toEqual(["-- newly added fixture"]);
    } finally {
      await rm(migrationsDir, { recursive: true });
    }
  });

  test("migrates a workspace db that is behind up to the latest template version", async () => {
    const db = new FakeMigrationClient([
      { id: "workspace:behind", dbName: "ws_behind", schemaVersion: 1 },
    ]);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => fakeScripts(1, 2, 3),
    });

    expect(result.total).toBe(1);
    expect(result.migrated).toEqual([{ dbName: "ws_behind", fromVersion: 1, toVersion: 3 }]);

    expect(db.useCalls[0]).toEqual({ namespace: "main", database: "_system" });
    expect(db.useCalls).toContainEqual({ namespace: "main", database: "ws_behind" });
    expect(db.useCalls.at(-1)).toEqual({ namespace: "main", database: "_system" });

    const migrationSql = db.queryCalls
      .map((call) => call.sql.trim())
      .filter((sql) => sql.startsWith("-- migration") || sql.startsWith("UPSERT schema_version"));
    expect(migrationSql).toEqual([
      "-- migration 2",
      "UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };",
      "-- migration 3",
      "UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };",
    ]);
  });

  test("does not reapply templates to a workspace db already at the latest version", async () => {
    const db = new FakeMigrationClient([
      { id: "workspace:current", dbName: "ws_current", schemaVersion: 3 },
    ]);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => fakeScripts(1, 2, 3),
    });

    expect(result).toEqual({ total: 1, migrated: [], held: [] });

    const migrationSql = db.queryCalls
      .map((call) => call.sql.trim())
      .filter((sql) => sql.startsWith("-- migration") || sql.startsWith("UPSERT schema_version"));
    expect(migrationSql).toEqual([]);
  });

  test("不再在 version>=20 时重装动态 quota events", async () => {
    const db = new FakeMigrationClient([
      { id: "workspace:quota", dbName: "ws_quota", schemaVersion: 20 },
    ]);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => fakeScripts(...Array.from({ length: 20 }, (_, index) => index + 1)),
    });

    expect(result).toEqual({ total: 1, migrated: [], held: [] });
    expect(
      db.queryCalls.some((call) => call.sql.includes("install") || call.sql.includes("sheet_resource")),
    ).toBe(false);
  });

  test("repairs a missing resource library without advancing the migration version", async () => {
    const workspace: WorkspaceFixture = {
      id: "workspace:drifted",
      dbName: "ws_drifted",
      schemaVersion: 20,
    };
    const db = new FakeMigrationClient(
      [workspace],
      undefined,
      new Set([workspace.dbName]),
    );
    const scripts = fakeScripts(...Array.from({ length: 20 }, (_, index) => index + 1));
    scripts[7] = {
      version: 8,
      name: "008-resource-library.surql",
      sql: "-- repair resource library",
    };

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => scripts,
    });

    expect(result).toEqual({ total: 1, migrated: [], held: [] });
    expect(workspace.schemaVersion).toBe(20);
    expect(db.queryCalls.some((call) => call.sql.includes("-- repair resource library"))).toBe(true);
    expect(db.queryCalls.some((call) => call.sql.includes("UPSERT schema_version"))).toBe(false);
  });

  test("does not treat an unrelated resource probe failure as schema drift", async () => {
    const db = new FakeMigrationClient(
      [{ id: "workspace:offline", dbName: "ws_offline", schemaVersion: 20 }],
      "ws_offline",
      new Set(),
      "connection closed",
    );

    await expect(migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => fakeScripts(...Array.from({ length: 20 }, (_, index) => index + 1)),
    })).rejects.toThrow("workspace migration failed on ws_offline");

    expect(db.queryCalls.some((call) => call.sql.includes("-- migration 8"))).toBe(false);
  });

  test("repairs JWT user attribution even while the v21 cleanup gate is blocked", async () => {
    const workspace: WorkspaceFixture = {
      id: "workspace:legacy-auth",
      dbName: "ws_legacy_auth",
      schemaVersion: 20,
      quotaMigrationState: "native_policy_active",
    };
    const scripts = fakeScripts(...Array.from({ length: 22 }, (_, index) => index + 1));
    scripts[21] = {
      version: 22,
      name: "022-resource-library-current-user.surql",
      sql: "-- repair resource identity",
    };
    const db = new FakeMigrationClient(
      [workspace],
      undefined,
      new Set(),
      undefined,
      new Set([workspace.dbName]),
    );

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => scripts,
    });

    expect(result.migrated[0]).toMatchObject({
      dbName: workspace.dbName,
      fromVersion: 20,
      toVersion: 20,
      blockedVersion: 21,
    });
    expect(workspace.schemaVersion).toBe(20);
    expect(db.queryCalls.some((call) => call.sql.includes("-- repair resource identity"))).toBe(true);
  });

  test("legacy cleanup stays blocked at native_policy_active and does not advance version", async () => {
    const workspaces: WorkspaceFixture[] = [
      {
        id: "workspace:legacy",
        dbName: "ws_legacy",
        schemaVersion: 20,
        quotaMigrationState: "native_policy_active",
      },
    ];
    const db = new FakeMigrationClient(workspaces);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      engineCapabilities: [NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName],
      loadScripts: async () => fakeScripts(...Array.from({ length: 21 }, (_, index) => index + 1)),
    });

    expect(result.migrated).toEqual([
      {
        dbName: "ws_legacy",
        fromVersion: 20,
        toVersion: 20,
        blockedVersion: 21,
        blockedReason: "quota_migration_state",
      },
    ]);
    expect(workspaces[0]?.schemaVersion).toBe(20);
    expect(
      db.queryCalls.some((call) => call.sql.includes("-- migration 21")),
    ).toBe(false);
  });

  test("legacy cleanup stays blocked during the rollback stability window", async () => {
    const workspaces: WorkspaceFixture[] = [
      {
        id: "workspace:waiting",
        dbName: "ws_waiting",
        schemaVersion: 20,
        quotaMigrationState: "native_verified",
        legacyCleanupAfter: "2026-08-26T00:00:00.000Z",
      },
    ];
    const db = new FakeMigrationClient(workspaces);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      now: new Date("2026-07-27T00:00:00.000Z"),
      engineCapabilities: [NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName],
      loadScripts: async () => fakeScripts(...Array.from({ length: 21 }, (_, index) => index + 1)),
    });

    expect(result.migrated[0]).toMatchObject({
      dbName: "ws_waiting",
      fromVersion: 20,
      toVersion: 20,
      blockedVersion: 21,
      blockedReason: "legacy_cleanup_window",
    });
    expect(workspaces[0]?.schemaVersion).toBe(20);
  });

  test("legacy cleanup runs after the persisted stability window and marks cleanup_done", async () => {
    const workspaces: WorkspaceFixture[] = [
      {
        id: "workspace:ready",
        dbName: "ws_ready",
        schemaVersion: 20,
        quotaMigrationState: "native_verified",
        legacyCleanupAfter: "2026-07-26T00:00:00.000Z",
      },
    ];
    const db = new FakeMigrationClient(workspaces);

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      now: new Date("2026-07-27T00:00:00.000Z"),
      engineCapabilities: [NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName],
      loadScripts: async () => fakeScripts(...Array.from({ length: 21 }, (_, index) => index + 1)),
    });

    expect(result.migrated[0]?.toVersion).toBe(21);
    expect(workspaces[0]?.schemaVersion).toBe(21);
    expect(
      db.queryCalls.some((call) =>
        call.sql.includes(
          "REMOVE EVENT IF EXISTS resource_quota_guard ON TABLE sheet",
        )
      ),
    ).toBe(true);
  });

  test("returns immediately without loading templates when there are no workspaces", async () => {
    const db = new FakeMigrationClient([]);
    let loadScriptsCalls = 0;

    const result = await migrateAllWorkspaces(db, {
      namespace: "main",
      loadScripts: async () => {
        loadScriptsCalls += 1;
        return fakeScripts(1, 2, 3);
      },
    });

    expect(result).toEqual({ total: 0, migrated: [], held: [] });
    expect(loadScriptsCalls).toBe(0);
    expect(db.useCalls).toEqual([{ namespace: "main", database: "_system" }]);
  });

  test("skips unfinished provisioning and marked purges without opening those databases", async () => {
    const db = new FakeMigrationClient([
      { id: "workspace:new", dbName: "ws_new", schemaVersion: 0, status: "provisioning" },
      { id: "workspace:resume", dbName: "ws_resume", schemaVersion: 1, status: "provisioning_error" },
      { id: "workspace:purging", dbName: "ws_purging", schemaVersion: 1, status: "archived", hostedPurgeStartedAt: "2026-07-26T00:00:00Z" },
      { id: "workspace:test-purge", dbName: "ws_test_purge", schemaVersion: 1, status: "active", testOrigin: "test-teardown" },
      { id: "workspace:archived", dbName: "ws_archived", schemaVersion: 1, status: "archived" },
    ]);

    const result = await migrateAllWorkspaces(db, { loadScripts: async () => fakeScripts(1, 2) });

    expect(result).toEqual({ total: 5, migrated: [{ dbName: "ws_archived", fromVersion: 1, toVersion: 2 }], held: [] });
    expect(db.useCalls.filter(({ database }) => database !== "_system").map(({ database }) => database))
      .toEqual(["ws_archived"]);
  });

  test.each([true, false])("continues when a workspace is removed mid-migration (row gone: %s)", async (rowGone) => {
    const workspaces: WorkspaceFixture[] = [
      { id: "workspace:gone", dbName: "ws_gone", schemaVersion: 1 },
      { id: "workspace:next", dbName: "ws_next", schemaVersion: 1 },
    ];
    const db = new FakeMigrationClient(workspaces);
    db.onMigration = (database, sql) => {
      if (database !== "ws_gone" || sql !== "-- migration 3") return;
      db.removedDatabases.add(database);
      if (rowGone) workspaces.shift();
      throw new Error("The database 'ws_gone' does not exist");
    };

    const result = await migrateAllWorkspaces(db, { loadScripts: async () => fakeScripts(1, 2, 3) });

    expect(result).toEqual({ total: 2, migrated: [{ dbName: "ws_next", fromVersion: 1, toVersion: 3 }], held: [] });
    expect(db.queryCalls).toContainEqual({ sql: "SELECT id FROM $workspace;", params: { workspace: "workspace:gone" } });
    expect(db.queryCalls.some(({ sql, params }) => sql.includes("UPDATE $workspace SET") && params?.workspace === "workspace:gone")).toBe(false);
  });

  test("retries a transaction conflict without replaying a checkpointed migration", async () => {
    const db = new FakeMigrationClient([{ id: "workspace:busy", dbName: "ws_busy", schemaVersion: 1 }]);
    let attempts = 0;
    db.onMigration = (_database, sql) => {
      if (sql === "-- migration 3" && ++attempts === 1) {
        throw new QueryError({
          kind: "Query",
          message: "Cannot COMMIT: Transaction conflict: fixture!qm. This transaction can be retried",
        });
      }
    };

    const result = await migrateAllWorkspaces(db, { loadScripts: async () => fakeScripts(1, 2, 3) });

    expect(result.migrated).toEqual([{ dbName: "ws_busy", fromVersion: 1, toVersion: 3 }]);
    expect(db.queryCalls.filter(({ sql }) => sql.startsWith("-- migration")).map(({ sql }) => sql))
      .toEqual(["-- migration 2", "-- migration 3", "-- migration 3"]);
  });

  test("fails fast when a workspace db throws, keeps progress and writes error to _system", async () => {
    const workspaces: WorkspaceFixture[] = [
      { id: "workspace:ok", dbName: "ws_ok", schemaVersion: 1 },
      { id: "workspace:broken", dbName: "ws_broken", schemaVersion: 1 },
      { id: "workspace:untouched", dbName: "ws_untouched", schemaVersion: 1 },
    ];
    const db = new FakeMigrationClient(workspaces, "ws_broken");

    let thrown: unknown;
    try {
      await migrateAllWorkspaces(db, {
        namespace: "main",
        loadScripts: async () => fakeScripts(1, 2, 3),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("ws_broken");
    expect(message).toContain("1/3");
    expect((thrown as Error).cause).toBeInstanceOf(ValidationError);
    expect(db.queryCalls.filter(({ sql }) => sql === "INFO FOR NS;")).toHaveLength(1);

    expect(workspaces.find((entry) => entry.dbName === "ws_ok")?.schemaVersion).toBe(3);
    expect(workspaces.find((entry) => entry.dbName === "ws_broken")?.schemaVersion).toBe(1);
    expect(db.useCalls.some((call) => call.database === "ws_untouched")).toBe(false);
    expect(
      db.queryCalls.some(
        (call) =>
          call.sql.includes("last_migration_error")
          && call.params?.workspace === "workspace:broken",
      ),
    ).toBe(true);
  });

  /** 按真实方式分页，且只有停在系统库时才能读到工作区清单。 */
  class PagedClient extends FakeMigrationClient {
    readonly rows = Array.from({ length: 17 }, (_, index) => {
      const dbName = `ws_${String(index).padStart(2, "0")}`;
      return { id: new RecordId("workspace", dbName), db_name: dbName, status: "active" };
    });
    fault: (database: string) => unknown = () => undefined;
    constructor() {
      super(Array.from({ length: 17 }, (_, index) => ({
        id: `workspace:${index}`, dbName: `ws_${String(index).padStart(2, "0")}`, schemaVersion: 116,
      })));
    }
    override async query(sql: string, params?: Record<string, unknown>) {
      if (sql.includes("FROM $range")) {
        if (this.currentDatabase !== "_system") throw new Error(`workspace list read from ${this.currentDatabase}`);
        const first = this.queryCalls.every((call) => !call.sql.includes("FROM $range"));
        this.queryCalls.push({ sql, params });
        return [first ? this.rows.slice(0, 16) : this.rows.slice(16)];
      }
      if (sql === "SELECT id FROM $workspace;") return [[{ id: params?.workspace }]];
      if (sql.startsWith("-- migration")) {
        const fault = this.fault(this.currentDatabase);
        if (fault) throw fault;
      }
      return super.query(sql, params);
    }
  }

  test("一页末尾的工作区升级失败并转只读后，下一页仍从系统库读取，其余全部升级", async () => {
    const db = new PagedClient();
    db.fault = (database) => database === "ws_15" ? new ThrownError({ kind: "Thrown", message: "bad data" }) : undefined;
    const result = await migrateAllWorkspaces(db, { namespace: "main", holdFailures: true, loadScripts: async () => fakeScripts(116, 117) });
    expect(result.held).toEqual(["ws_15"]);
    expect(result.migrated.map(({ dbName }) => dbName)).toEqual(db.rows.map((row) => row.db_name).filter((name) => name !== "ws_15"));
    expect(db.queryCalls.filter(({ sql }) => sql.includes("SET upgrade_hold = {")).map(({ params }) => params))
      .toEqual([expect.objectContaining({ workspace: db.rows[15]!.id, version: 116, target: 117, reason: "ThrownError" })]);
  }, 20_000);

  test("连接中断和写冲突不算单个工作区的问题：立即停止，不转只读", async () => {
    for (const fault of [new ConnectionUnavailableError(), new Error("socket closed"),
      new QueryError({ kind: "Query", message: "Transaction conflict: fixture. This transaction can be retried" })]) {
      const db = new PagedClient();
      db.fault = (database) => database === "ws_03" ? fault : undefined;
      await expect(migrateAllWorkspaces(db, { namespace: "main", holdFailures: true, loadScripts: async () => fakeScripts(116, 117) }))
        .rejects.toThrow("workspace migration failed on ws_03");
      expect(db.queryCalls.some(({ sql }) => sql.includes("upgrade_hold ="))).toBeFalse();
    }
  }, 60_000);
});
