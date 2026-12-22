import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test } from "bun:test";
import { ensureSystemSchema } from "./system-schema";

type QueryCall = {
  sql: string;
  params?: Record<string, unknown>;
};

class FakeSystemSchemaClient {
  readonly useCalls: Array<{ namespace: string; database: string }> = [];
  readonly queryCalls: QueryCall[] = [];
  currentVersion = 0;

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
  }

  async query(sql: string, params?: Record<string, unknown>): Promise<unknown[]> {
    this.queryCalls.push({ sql, params });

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
    expect(result).toEqual({ fromVersion: 82, toVersion: 102, appliedVersions: [83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102] });
    expect(db.queryCalls).toHaveLength(44);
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
    expect(await ensureSystemSchema(db, options)).toEqual({ fromVersion: 102, toVersion: 102, appliedVersions: [] });
    expect(db.queryCalls[39]?.params).toEqual({ version: 100 });
    expect(db.queryCalls[40]?.sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_event_lane SCHEMAFULL PERMISSIONS NONE");
    expect(db.queryCalls[41]?.params).toEqual({ version: 101 });
    expect(db.queryCalls[42]?.sql).toContain("DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace");
    expect(db.queryCalls[43]?.params).toEqual({ version: 102 });
    expect(db.queryCalls.slice(44).map(({ sql }) => sql.trim())).toEqual(["SELECT version FROM _system_schema_version:current;"]);
  });

  test("upgrades an existing system database through quota migrations and is restart-safe", async () => {
    const db = new FakeSystemSchemaClient();
    db.currentVersion = 3;
    const firstRun = await ensureSystemSchema(db, { namespace: "main" });

    expect(firstRun).toEqual({
      fromVersion: 3,
      toVersion: 102,
      appliedVersions: Array.from({ length: 99 }, (_, index) => index + 4),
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
      fromVersion: 102,
      toVersion: 102,
      appliedVersions: [],
    });
    expect(db.queryCalls.slice(callsAfterFirstRun).map((call) => call.sql.trim())).toEqual([
      "DEFINE DATABASE IF NOT EXISTS _system;",
      "SELECT version FROM _system_schema_version:current;",
    ]);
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
