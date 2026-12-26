import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "bun:test";
import { NotFoundError, QueryError } from "surrealdb";
import type { PaddleCheckoutMigrationStep } from "./paddle-checkout-migration";
import { ensureSystemSchema } from "./system-schema";

type QueryCall = {
  sql: string;
  params?: Record<string, unknown>;
};

class FakeSystemSchemaClient {
  readonly useCalls: Array<{ namespace: string; database: string }> = [];
  readonly queryCalls: QueryCall[] = [];
  currentVersion = 0;
  onQuery?: (sql: string) => void;
  readonly indexStates: Record<string, string[]> = {};

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
  }

  async query(sql: string, params?: Record<string, unknown>): Promise<unknown[]> {
    this.queryCalls.push({ sql, params });
    this.onQuery?.(sql);
    const index = /^INFO FOR INDEX (\w+) ON TABLE/u.exec(sql)?.[1];
    if (index) return [{ building: { status: this.indexStates[index]?.shift() ?? "ready" } }];
    if (sql.startsWith("INFO FOR TABLE paddle_checkout_slot")) return [
      { indexes: { paddle_checkout_slot_workspace: "DEFINE INDEX paddle_checkout_slot_workspace ON paddle_checkout_slot FIELDS workspace UNIQUE" } },
      { indexes: { paddle_checkout_attempt_transaction: "DEFINE INDEX paddle_checkout_attempt_transaction ON paddle_checkout_attempt FIELDS transaction_key UNIQUE" } },
    ];

    // 检查点语句同时含 SELECT 与 UPSERT，必须先于版本读判定。
    if (sql.includes("UPSERT _system_schema_version:current")) {
      const target = Number(params?.version ?? 0);
      if (target > this.currentVersion) this.currentVersion = target;
      return [[]];
    }

    if (sql.includes("SELECT") && sql.includes("_system_schema_version:current")) {
      return [[{ version: this.currentVersion }]];
    }

    return [[]];
  }
}

// 检查点只能前进：低于已记录版本的写入必须被拒绝。
const CHECKPOINT_SQL = `BEGIN TRANSACTION;
      LET $current = (SELECT VALUE version FROM _system_schema_version:current LIMIT 1)[0] ?? 0;
      IF $current < $version {
        UPSERT _system_schema_version:current CONTENT { version: $version, applied_at: time::now() };
      };
    COMMIT TRANSACTION;`;

let tempDir: string | undefined;

async function createMigrations(files: Record<string, string>): Promise<string> {
  tempDir = await mkdtemp(join(tmpdir(), "surreal-ck-system-sql-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(tempDir, name), content, "utf8");
  }
  return tempDir;
}

describe("system schema seed", () => {
  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test("applies pending system migrations in version order and records the current version", async () => {
    const migrationsDir = await createMigrations({
      "002-second.surql": "-- second migration",
      "001-init.surql": "-- first migration",
    });
    const db = new FakeSystemSchemaClient();

    const result = await ensureSystemSchema(db, { migrationsDir, namespace: "main" });

    expect(result).toEqual({ fromVersion: 0, toVersion: 2, appliedVersions: [1, 2] });
    expect(db.useCalls).toEqual([{ namespace: "main", database: "_system" }]);
    expect(db.queryCalls.map((call) => call.sql.trim())).toEqual([
      "DEFINE DATABASE IF NOT EXISTS _system;",
      "SELECT version FROM _system_schema_version:current;",
      "-- first migration;",
      CHECKPOINT_SQL,
      "-- second migration;",
      CHECKPOINT_SQL,
    ]);
  });

  test("does not reapply migrations when the current version is already up to date", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "-- first migration",
    });
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 1;

    const result = await ensureSystemSchema(db, { migrationsDir, namespace: "main" });

    expect(result).toEqual({ fromVersion: 1, toVersion: 1, appliedVersions: [] });
    expect(db.queryCalls.map((call) => call.sql.trim())).toEqual([
      "DEFINE DATABASE IF NOT EXISTS _system;",
      "SELECT version FROM _system_schema_version:current;",
    ]);
  });

  test("082 补 083 受理结构与 084 邀请索引，启动只读核验不重放写入", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 82;
    const options = { namespace: "main", readinessOnly: true };
    await expect(ensureSystemSchema(db, options)).rejects.toThrow("System schema is not ready (version 82)");
    expect(db.queryCalls.map(({ sql }) => sql.trim())).toEqual(["SELECT version FROM _system_schema_version:current;"]);
    const result = await ensureSystemSchema(db, { namespace: "main" });
    expect(result).toEqual({ fromVersion: 82, toVersion: 111, appliedVersions: [83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111] });
    const checkpoint = (version: number) => db.queryCalls.findIndex(({ params }) => params?.version === version);
    const statementsBefore = (version: number) => {
      const end = checkpoint(version);
      const start = version === 83 ? 0 : checkpoint(version - 1) + 1;
      return db.queryCalls.slice(start, end).map(({ sql }) => sql);
    };
    const expectBefore = (version: number, snippet: string, ddlOnly = false) => {
      const statements = statementsBefore(version);
      expect(statements.some((sql) => sql.includes(snippet))).toBeTrue();
      if (ddlOnly) expect(statements.join("\n")).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT)\b/iu);
      expect(db.queryCalls[checkpoint(version)]?.params).toEqual({ version });
    };
    expect(checkpoint(102)).toBeGreaterThan(42);
    expectBefore(83, "DEFINE TABLE IF NOT EXISTS exit_intake_slot SCHEMAFULL PERMISSIONS NONE", true);
    expectBefore(91, "DEFINE TABLE IF NOT EXISTS test_kit_expiry_day SCHEMAFULL PERMISSIONS NONE", true);
    expectBefore(92, "DEFINE TABLE IF NOT EXISTS workspace_selection_receipt SCHEMAFULL PERMISSIONS NONE");
    expectBefore(93, "DEFINE TABLE IF NOT EXISTS provisioning_write_gate SCHEMAFULL PERMISSIONS NONE");
    expectBefore(94, "DEFINE FIELD IF NOT EXISTS purge_manifest");
    expectBefore(95, "DEFINE TABLE IF NOT EXISTS paddle_sandbox_change_attempt SCHEMAFULL PERMISSIONS NONE");
    expectBefore(96, "paddle_period_end_change SCHEMAFULL PERMISSIONS NONE");
    expectBefore(97, "DEFINE FUNCTION OVERWRITE fn::project_paddle_quota");
    expect(db.queryCalls[checkpoint(98)]?.params).toEqual({ version: 98 });
    expectBefore(99, "paddle_sandbox_charge_audit SCHEMAFULL PERMISSIONS NONE");
    expect(await ensureSystemSchema(db, options)).toEqual({ fromVersion: 111, toVersion: 111, appliedVersions: [] });
    expect(db.queryCalls[checkpoint(100)]?.params).toEqual({ version: 100 });
    expectBefore(101, "DEFINE TABLE IF NOT EXISTS paddle_event_lane SCHEMAFULL PERMISSIONS NONE");
    const checkoutDefinitions = db.queryCalls.find(({ sql }) => sql.includes("DEFINE TABLE IF NOT EXISTS paddle_checkout_slot"));
    expect(checkoutDefinitions?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_checkout_slot");
    expect(checkoutDefinitions?.sql).not.toContain("DEFINE INDEX");
    expect(db.queryCalls.some(({ sql }) => sql.includes("DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace"))).toBeTrue();
    const checkpoint102 = checkpoint(102);
    expect(db.queryCalls[checkpoint102 - 1]?.sql).toContain("DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota");
    expectBefore(103, "DEFINE TABLE IF NOT EXISTS paddle_checkout_return_probe");
    const checkpoint104 = checkpoint(104);
    expect(checkpoint104).toBeGreaterThan(checkpoint102);
    expectBefore(105, "DEFINE TABLE IF NOT EXISTS roster_meeting_settlement SCHEMAFULL PERMISSIONS NONE");
    expectBefore(106, "DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_snapshot SCHEMAFULL PERMISSIONS NONE");
    expectBefore(107, "DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_alert SCHEMAFULL PERMISSIONS NONE");
    expectBefore(108, "DEFINE TABLE IF NOT EXISTS roster_meeting_ballot_basis SCHEMAFULL PERMISSIONS NONE");
    expectBefore(109, "DEFINE FIELD IF NOT EXISTS upgrade_hold ON TABLE workspace", true);
    expectBefore(110, "DEFINE EVENT OVERWRITE quota_materialization_attempt_immutable");
    expectBefore(111, "DEFINE FIELD IF NOT EXISTS purge_member_manifest", true);
    expectBefore(111, "DEFINE FIELD IF NOT EXISTS test_kit_member_cleanup_at", true);
    expect(db.queryCalls.slice(checkpoint(111) + 1).map(({ sql }) => sql.trim())).toEqual(["SELECT version FROM _system_schema_version:current;"]);
  });

  test("104 只新增退款／拒付续费告警状态和到期索引", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 103;
    expect(await ensureSystemSchema(db, { namespace: "main" })).toEqual({
      fromVersion: 103, toVersion: 111, appliedVersions: [104, 105, 106, 107, 108, 109, 110, 111],
    });
    const checkpoint = db.queryCalls.findIndex(({ params }) => params?.version === 104);
    expect(checkpoint).toBeGreaterThan(2);
    const ddl = db.queryCalls.slice(2, checkpoint).map(({ sql }) => sql).join("\n");
    expect(ddl).toContain("DEFINE TABLE IF NOT EXISTS paddle_revoked_renewal_watch SCHEMAFULL PERMISSIONS NONE");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS company_open ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS urgent_for ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS episode ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS recovery_queue ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE INDEX IF NOT EXISTS paddle_revoked_renewal_due");
    expect(ddl).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT)\b/iu);
    expect(db.queryCalls[checkpoint]?.params).toEqual({ version: 104 });
  });

  test("upgrades an existing system database through quota migrations and is restart-safe", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 3;
    const firstRun = await ensureSystemSchema(db, { namespace: "main" });

    expect(firstRun).toEqual({
      fromVersion: 3,
      toVersion: 111,
      appliedVersions: Array.from({ length: 108 }, (_, index) => index + 4),
    });
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS platform_operator_temporary_grant "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS platform_operator_temporary_grant_request "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE FIELD IF NOT EXISTS route_gaps "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS internal_ai_window "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS internal_ai_envelope "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS internal_ai_free_basis "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS quota_plan "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS resource_entitlement "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS platform_operator "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("quota_migration_state"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("legacy_cleanup_after"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("alert_kind"))).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS quota_migration_run")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS workspace_activation_summary")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS activation_follow_up")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS ops_proposal")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS ops_agent_policy")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS ops_agent_run")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS product_plan ")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS quota_worker_heartbeat ")
    )).toBeTrue();
    expect(db.queryCalls.some((call) =>
      call.sql.includes("DEFINE TABLE IF NOT EXISTS content_grant_revocation ")
    )).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE FIELD IF NOT EXISTS assignment_item "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS billing_event "))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE FUNCTION IF NOT EXISTS fn::project_paddle_sandbox_quota"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS ops_legal_billing_audit"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE FIELD IF NOT EXISTS pending_claim_alerted_at"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("pro_trial_revision:pro_trial_r2"))).toBeTrue();
    expect(db.queryCalls.some((call) => call.sql.includes("DEFINE TABLE IF NOT EXISTS csp_report_aggregate "))).toBeTrue();

    const callsAfterFirstRun = db.queryCalls.length;
    const secondRun = await ensureSystemSchema(db, { namespace: "main" });

    expect(secondRun).toEqual({
      fromVersion: 111,
      toVersion: 111,
      appliedVersions: [],
    });
    expect(db.queryCalls.slice(callsAfterFirstRun).map((call) => call.sql.trim())).toEqual([
      "DEFINE DATABASE IF NOT EXISTS _system;",
      "SELECT version FROM _system_schema_version:current;",
    ]);
  });

  test("migration 102 only retries definite conflicts within the failed phase and checkpoints last", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 101;
    const steps: PaddleCheckoutMigrationStep[] = [];
    let tries = 0;
    db.onQuery = (sql) => {
      if (sql.startsWith("DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace") && ++tries < 3) {
        throw new QueryError({ kind: "Query", message: "Cannot COMMIT: Transaction conflict: fixture-table. This transaction can be retried" });
      }
    };
    expect((await ensureSystemSchema(db, { namespace: "main", onPaddleCheckoutMigrationStep: s => steps.push(s) })).appliedVersions).toEqual([102, 103, 104, 105, 106, 107, 108, 109, 110, 111]);
    expect(steps.find(s => s.step === "definitions")).toMatchObject({ attempts: 1, outcome: "completed" });
    expect(steps.find(s => s.step === "define-index:paddle_checkout_slot_workspace")).toMatchObject({ attempts: 3, outcome: "completed" });
    expect(steps.at(-1)).toMatchObject({ step: "checkpoint-102", attempts: 1, outcome: "completed" });
    expect(db.currentVersion).toBe(111);
  });

  test("migration 102 rejects an unknown result immediately, and bounds documented conflicts at four attempts", async () => {
    for (const definite of [false, true]) {
      const db = new FakeSystemSchemaClient();
      db.currentVersion = 101;
      let calls = 0;
      const error = definite
        ? new QueryError({ kind: "Query", message: "Cannot COMMIT: Transaction conflict: fixture-table. This transaction can be retried" })
        : new Error("connection lost; write result unknown");
      db.onQuery = (sql) => {
        if (!sql.startsWith("DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace")) return;
        calls++;
        throw error;
      };
      await expect(ensureSystemSchema(db, { namespace: "main" })).rejects.toBe(error);
      expect(calls).toBe(definite ? 4 : 1);
      expect(db.currentVersion).toBe(101);
      expect(db.queryCalls.some(({ sql }) => sql.startsWith("DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota"))).toBeFalse();
    }
  });

  test("migration 102 does not activate through an errored index; a known index is rebuilt and verified", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 101;
    db.indexStates.paddle_checkout_slot_workspace = ["error", "ready"];
    await ensureSystemSchema(db, { namespace: "main" });
    const rebuild = db.queryCalls.findIndex(({ sql }) => sql === "REBUILD INDEX paddle_checkout_slot_workspace ON TABLE paddle_checkout_slot;");
    const activate = db.queryCalls.findIndex(({ sql }) => sql.startsWith("DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota"));
    expect(rebuild).toBeGreaterThan(0);
    expect(activate).toBeGreaterThan(rebuild);
    expect(db.currentVersion).toBe(111);
  });

  test("only the exact missing version table identifies a fresh system database", async () => {
    const migrationsDir = await createMigrations({ "001-init.surql": "-- fresh system" });
    for (const name of ["_system_schema_version", "other_table"]) {
      const db = new FakeSystemSchemaClient();
      const missing = new NotFoundError({
        kind: "NotFound", message: `The table '${name}' does not exist`, details: { kind: "Table", details: { name } },
      });
      db.onQuery = sql => { if (sql.startsWith("SELECT version")) throw missing; };
      const run = ensureSystemSchema(db, { migrationsDir, namespace: "main" });
      if (name === "_system_schema_version") {
        expect(await run).toEqual({ fromVersion: 0, toVersion: 1, appliedVersions: [1] });
      } else {
        await expect(run).rejects.toBe(missing);
        expect(db.queryCalls).toHaveLength(2);
      }
    }
  });

  test("a transport failure reading the schema version is not treated as a fresh database", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 101;
    const error = new Error("connection not available");
    db.onQuery = sql => { if (sql.startsWith("SELECT version")) throw error; };
    await expect(ensureSystemSchema(db, { namespace: "main" })).rejects.toBe(error);
    expect(db.queryCalls).toHaveLength(2);
    expect(db.currentVersion).toBe(101);
  });

  test("checkpoint only advances and only while the startup lease is still held", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "-- first migration",
      "002-second.surql": "-- second migration",
    });
    let version = 1;
    const queries: QueryCall[] = [];
    const db = {
      async use(_scope: { namespace: string; database: string }) {},
      async query(sql: string, params?: Record<string, unknown>) {
        queries.push({ sql, params });
        if (sql.includes("UPSERT _system_schema_version:current")) {
          const target = Number(params?.version ?? 0);
          // 只有仍持有租约的进程才能把检查点向前推进。
          if (params?.lease_owner === "lease-owner" && target > version) version = target;
          return [[]];
        }
        if (sql.includes("SELECT") && sql.includes("_system_schema_version:current")) {
          return [[{ version }]];
        }
        return [[]];
      },
    };

    await expect(ensureSystemSchema(db, {
      migrationsDir, namespace: "main", leaseOwner: "stale-owner",
    })).rejects.toThrow("System schema checkpoint was refused for version 2 (stored 1)");
    expect(version).toBe(1);

    const checkpoint = queries.find(({ sql }) => sql.includes("UPSERT _system_schema_version:current"));
    expect(checkpoint?.sql).toContain("_system_startup_lease:current");
    expect(checkpoint?.sql).toContain("$current < $version");
    expect(checkpoint?.params).toEqual({ version: 2, lease_owner: "stale-owner" });

    expect(await ensureSystemSchema(db, {
      migrationsDir, namespace: "main", leaseOwner: "lease-owner",
    })).toEqual({ fromVersion: 1, toVersion: 2, appliedVersions: [2] });
    expect(version).toBe(2);
  });

  test("rejects a migration gap before writing anything", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "-- first migration",
      "003-third.surql": "-- third migration",
    });
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 1;
    await expect(ensureSystemSchema(db, { migrationsDir, namespace: "main" }))
      .rejects.toThrow("expected version 2 before 003-third.surql");
    expect(db.queryCalls).toEqual([]);
  });

  test("retries a definite conflict on a regular migration statement then checkpoints", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "DEFINE TABLE IF NOT EXISTS t SCHEMAFULL PERMISSIONS NONE;\nDEFINE INDEX IF NOT EXISTS t_x ON TABLE t FIELDS id;",
    });
    const db = new FakeSystemSchemaClient();
    let attempts = 0;
    const error = new QueryError({
      kind: "Query",
      message: "Cannot COMMIT: Transaction conflict: fixture-table. This transaction can be retried",
    });
    db.onQuery = (sql) => {
      if (sql.includes("DEFINE INDEX IF NOT EXISTS t_x") && ++attempts === 1) throw error;
    };
    expect(await ensureSystemSchema(db, { migrationsDir, namespace: "main" })).toEqual({
      fromVersion: 0, toVersion: 1, appliedVersions: [1],
    });
    expect(attempts).toBe(2);
    expect(db.currentVersion).toBe(1);
    expect(db.queryCalls.filter(({ sql }) => sql.includes("DEFINE INDEX IF NOT EXISTS t_x"))).toHaveLength(2);
  });

  test("retries checkpoint conflicts without skipping an unfinished migration", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "DEFINE TABLE IF NOT EXISTS t SCHEMAFULL PERMISSIONS NONE;",
    });
    const db = new FakeSystemSchemaClient();
    let checkpointAttempts = 0;
    const error = new QueryError({
      kind: "Query",
      message: "Cannot COMMIT: Transaction conflict: fixture-table. This transaction can be retried",
    });
    db.onQuery = (sql) => {
      if (!sql.includes("UPSERT _system_schema_version:current")) return;
      checkpointAttempts += 1;
      if (checkpointAttempts === 1) throw error;
    };
    expect(await ensureSystemSchema(db, { migrationsDir, namespace: "main" })).toEqual({
      fromVersion: 0, toVersion: 1, appliedVersions: [1],
    });
    expect(checkpointAttempts).toBe(2);
    expect(db.currentVersion).toBe(1);
  });

  test("two concurrent ensureSystemSchema callers converge on one applied version", async () => {
    const migrationsDir = await createMigrations({
      "001-init.surql": "DEFINE TABLE IF NOT EXISTS shared SCHEMAFULL PERMISSIONS NONE;",
    });
    let version = 0;
    let checkpointHolder: string | undefined;
    let defineCount = 0;
    const conflict = () => new QueryError({
      kind: "Query",
      message: "Cannot COMMIT: Transaction conflict: _system_schema_version. This transaction can be retried",
    });

    const makeDb = (owner: string) => ({
      async use(_scope: { namespace: string; database: string }) {},
      async query(sql: string, params?: Record<string, unknown>) {
        // 检查点语句同时含 SELECT 与 UPSERT，必须先于版本读判定。
        if (sql.includes("UPSERT _system_schema_version:current")) {
          const target = Number(params?.version ?? 0);
          while (checkpointHolder !== undefined && checkpointHolder !== owner) {
            throw conflict();
          }
          if (version >= target) return [[]];
          checkpointHolder = owner;
          await Bun.sleep(5);
          version = target;
          checkpointHolder = undefined;
          return [[]];
        }
        if (sql.includes("SELECT") && sql.includes("_system_schema_version:current")) {
          return [[{ version }]];
        }
        if (sql.includes("DEFINE TABLE IF NOT EXISTS shared")) {
          defineCount += 1;
          return [[]];
        }
        return [[]];
      },
    });

    const results = await Promise.all([
      ensureSystemSchema(makeDb("a"), { migrationsDir, namespace: "main" }),
      ensureSystemSchema(makeDb("b"), { migrationsDir, namespace: "main" }),
    ]);
    expect(version).toBe(1);
    expect(defineCount).toBeGreaterThan(0);
    expect(results.every((result) => result.toVersion === 1)).toBeTrue();
    expect(results.some((result) => result.appliedVersions.includes(1))).toBeTrue();
  });
});
