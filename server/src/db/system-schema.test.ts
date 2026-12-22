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

    if (sql.includes("SELECT") && sql.includes("_system_schema_version:current")) {
      return [[{ version: this.currentVersion }]];
    }

    if (sql.includes("UPSERT _system_schema_version:current")) {
      this.currentVersion = Number(params?.version ?? 0);
      return [[]];
    }

    return [[]];
  }
}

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
      "-- first migration",
      "UPSERT _system_schema_version:current CONTENT { version: $version, applied_at: time::now() };",
      "-- second migration",
      "UPSERT _system_schema_version:current CONTENT { version: $version, applied_at: time::now() };",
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
    expect(result).toEqual({ fromVersion: 82, toVersion: 104, appliedVersions: [83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104] });
    const checkpoint102 = db.queryCalls.findIndex(({ params }) => params?.version === 102);
    expect(checkpoint102).toBeGreaterThan(42);
    expect(db.queryCalls[3]?.sql).toContain("DEFINE TABLE IF NOT EXISTS exit_intake_slot SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[3]?.sql).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT)\b/iu);
    expect(db.queryCalls[4]?.params).toEqual({ version: 83 });
    expect(db.queryCalls[19]?.sql).toContain("DEFINE TABLE IF NOT EXISTS test_kit_expiry_day SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[19]?.sql).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT)\b/iu);
    expect(db.queryCalls[20]?.params).toEqual({ version: 91 });
    expect(db.queryCalls[21]?.sql).toContain("DEFINE TABLE IF NOT EXISTS workspace_selection_receipt SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[22]?.params).toEqual({ version: 92 });
    expect(db.queryCalls[23]?.sql).toContain("DEFINE TABLE IF NOT EXISTS provisioning_write_gate SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[24]?.params).toEqual({ version: 93 });
    expect(db.queryCalls[25]?.sql).toContain("DEFINE FIELD IF NOT EXISTS purge_manifest");
    expect(db.queryCalls[26]?.params).toEqual({ version: 94 });
    expect(db.queryCalls[27]?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_sandbox_change_attempt SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[28]?.params).toEqual({ version: 95 });
    expect(db.queryCalls[29]?.sql).toContain("paddle_period_end_change SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[30]?.params).toEqual({ version: 96 });
    expect(db.queryCalls[31]?.sql).toContain("DEFINE FUNCTION OVERWRITE fn::project_paddle_quota");
    expect(db.queryCalls[32]?.params).toEqual({ version: 97 });
    expect(db.queryCalls[34]?.params).toEqual({ version: 98 });
    expect(db.queryCalls[35]?.sql).toContain("paddle_sandbox_charge_audit SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[36]?.params).toEqual({ version: 99 });
    expect(await ensureSystemSchema(db, options)).toEqual({ fromVersion: 104, toVersion: 104, appliedVersions: [] });
    expect(db.queryCalls[39]?.params).toEqual({ version: 100 });
    expect(db.queryCalls[40]?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_event_lane SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[41]?.params).toEqual({ version: 101 });
    expect(db.queryCalls[42]?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_checkout_slot");
    expect(db.queryCalls[42]?.sql).not.toContain("DEFINE INDEX");
    expect(db.queryCalls[43]?.sql).toContain("DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace");
    expect(db.queryCalls[checkpoint102 - 1]?.sql).toContain("DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota");
    expect(db.queryCalls[checkpoint102 + 1]?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_checkout_return_probe");
    expect(db.queryCalls[checkpoint102 + 2]?.params).toEqual({ version: 103 });
    const checkpoint104 = db.queryCalls.findIndex(({ params }) => params?.version === 104);
    expect(checkpoint104).toBe(checkpoint102 + 4);
    expect(db.queryCalls.slice(checkpoint104 + 1).map(({ sql }) => sql.trim())).toEqual(["SELECT version FROM _system_schema_version:current;"]);
  });

  test("104 只新增退款／拒付续费告警状态和到期索引", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 103;
    expect(await ensureSystemSchema(db, { namespace: "main" })).toEqual({
      fromVersion: 103, toVersion: 104, appliedVersions: [104],
    });
    expect(db.queryCalls).toHaveLength(4);
    const ddl = db.queryCalls[2]?.sql;
    expect(ddl).toContain("DEFINE TABLE IF NOT EXISTS paddle_revoked_renewal_watch SCHEMAFULL PERMISSIONS NONE");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS company_open ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS urgent_for ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS episode ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE FIELD IF NOT EXISTS recovery_queue ON TABLE paddle_revoked_renewal_watch");
    expect(ddl).toContain("DEFINE INDEX IF NOT EXISTS paddle_revoked_renewal_due");
    expect(ddl).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT)\b/iu);
    expect(db.queryCalls[3]?.params).toEqual({ version: 104 });
  });

  test("upgrades an existing system database through quota migrations and is restart-safe", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 3;
    const firstRun = await ensureSystemSchema(db, { namespace: "main" });

    expect(firstRun).toEqual({
      fromVersion: 3,
      toVersion: 104,
      appliedVersions: Array.from({ length: 101 }, (_, index) => index + 4),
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
      fromVersion: 104,
      toVersion: 104,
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
    expect((await ensureSystemSchema(db, { namespace: "main", onPaddleCheckoutMigrationStep: s => steps.push(s) })).appliedVersions).toEqual([102, 103, 104]);
    expect(steps.find(s => s.step === "definitions")).toMatchObject({ attempts: 1, outcome: "completed" });
    expect(steps.find(s => s.step === "define-index:paddle_checkout_slot_workspace")).toMatchObject({ attempts: 3, outcome: "completed" });
    expect(steps.at(-1)).toMatchObject({ step: "checkpoint-102", attempts: 1, outcome: "completed" });
    expect(db.currentVersion).toBe(104);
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
    expect(db.currentVersion).toBe(104);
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
});
