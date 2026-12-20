import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeMigrationContent,
  buildSchemaStateFromSources,
  parseExceptionHeader,
} from "./check-migration-compat.mjs";
import { buildSeedStatement } from "./check-migration-existing-data.mjs";

const BASE_SCHEMA = [
  `
DEFINE TABLE IF NOT EXISTS workbook SCHEMAFULL
  PERMISSIONS
    FOR select WHERE $auth != NONE
    FOR create WHERE $auth.is_admin = true
    FOR update WHERE $auth.is_admin = true
    FOR delete WHERE $auth.is_admin = true;
DEFINE FIELD IF NOT EXISTS title ON TABLE workbook TYPE string;
DEFINE FIELD IF NOT EXISTS status ON TABLE workbook TYPE string ASSERT $value INSIDE ["active", "archived"];
DEFINE FIELD IF NOT EXISTS note ON TABLE workbook TYPE option<string>;
DEFINE FIELD IF NOT EXISTS tags ON TABLE workbook TYPE array<string> DEFAULT [];

DEFINE TABLE IF NOT EXISTS audit_log SCHEMALESS PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::workbook_label($wb: record<workbook>, $lang: string) -> string {
  RETURN "ok";
} PERMISSIONS FULL;
`,
];

const priorState = buildSchemaStateFromSources(BASE_SCHEMA);

// --- 1. Positive (compatible) cases ---

test("positive: adding new table with required fields passes", () => {
  const sql = `
DEFINE TABLE IF NOT EXISTS workbook_snapshot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workbook ON TABLE workbook_snapshot TYPE record<workbook>;
DEFINE FIELD IF NOT EXISTS version ON TABLE workbook_snapshot TYPE int;
DEFINE INDEX IF NOT EXISTS wb_snap_ver ON TABLE workbook_snapshot FIELDS workbook, version UNIQUE;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-snap.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: adding optional field to existing table passes", () => {
  const sql = `
DEFINE FIELD IF NOT EXISTS lifecycle ON TABLE workbook TYPE option<string> DEFAULT "active"
  ASSERT $value = NONE OR $value INSIDE ["active", "trash"];
DEFINE FIELD IF NOT EXISTS deleted_at ON TABLE workbook TYPE option<datetime>;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-opt.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: adding non-optional field with DEFAULT and MIGRATE EXISTING ROWS passes", () => {
  const sql = `
DEFINE FIELD IF NOT EXISTS lifecycle_revision ON TABLE workbook TYPE int DEFAULT 0
  ASSERT $value >= 0
  MIGRATE EXISTING ROWS AS lifecycle_revision_106 USING 0;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-migrate.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: widening enum ASSERT on existing field passes", () => {
  const sql = `
DEFINE FIELD OVERWRITE status ON TABLE workbook TYPE string
  ASSERT $value INSIDE ["active", "archived", "trash"];
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-widen-assert.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: loosening table PERMISSIONS (NONE -> WHERE, WHERE -> WHERE OR ...) passes", () => {
  const sql = `
ALTER TABLE audit_log PERMISSIONS FOR select WHERE $auth.is_admin = true;
ALTER TABLE workbook PERMISSIONS FOR update WHERE $auth.is_admin = true OR $auth.is_owner = true;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-loosen-perm.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: updating function body while keeping parameter types identical passes", () => {
  const sql = `
DEFINE FUNCTION OVERWRITE fn::workbook_label($record: record<workbook>, $locale: string) -> string {
  RETURN "updated";
} PERMISSIONS FULL;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-fn-body.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

test("positive: ALTER FIELD FLEXIBLE without changing type or ASSERT passes", () => {
  const sql = `ALTER FIELD tags ON TABLE workbook FLEXIBLE;`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-flex.surql", sql, priorState);
  assert.deepEqual(res.findings, []);
});

// --- 2. Negative (incompatible) cases ---

test("negative: REMOVE TABLE, FIELD, INDEX, FUNCTION, EVENT, ACCESS all fail", () => {
  const sql = `
REMOVE TABLE IF EXISTS workbook;
REMOVE FIELD note ON TABLE workbook;
REMOVE INDEX IF EXISTS wb_idx ON TABLE workbook;
REMOVE FUNCTION fn::workbook_label;
REMOVE EVENT IF EXISTS wb_guard ON TABLE workbook;
REMOVE ACCESS IF EXISTS roster_meeting_gateway ON DATABASE;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-remove.surql", sql, priorState);
  assert.equal(res.findings.length, 6);
  for (const f of res.findings) {
    assert.equal(f.rule, "REMOVE-OBJECT");
    assert.match(f.message, /请先/);
  }
});

test("negative: modifying TYPE of existing field fails FIELD-TYPE-CHANGED", () => {
  const sql = `DEFINE FIELD OVERWRITE title ON TABLE workbook TYPE int;`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-type.surql", sql, priorState);
  const rules = res.findings.map((f) => f.rule);
  assert.ok(rules.includes("FIELD-TYPE-CHANGED"));
  assert.ok(rules.includes("EXISTING-DATA-INCOMPATIBLE"));
});

test("negative: tightening option<string> to string fails both FIELD-TYPE-CHANGED and EXISTING-DATA-INCOMPATIBLE", () => {
  const sql = `DEFINE FIELD OVERWRITE note ON TABLE workbook TYPE string;`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-tighten-type.surql", sql, priorState);
  const rules = res.findings.map((f) => f.rule);
  assert.ok(rules.includes("FIELD-TYPE-CHANGED"));
  assert.ok(rules.includes("EXISTING-DATA-INCOMPATIBLE"));
});

test("negative: adding required field without DEFAULT on existing table fails", () => {
  const sql = `DEFINE FIELD IF NOT EXISTS owner_id ON TABLE workbook TYPE string;`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-req.surql", sql, priorState);
  const rules = res.findings.map((f) => f.rule);
  assert.ok(rules.includes("REQUIRED-FIELD-NO-DEFAULT"));
  assert.ok(rules.includes("EXISTING-DATA-INCOMPATIBLE"));
});

test("negative (PR #1147 regression): adding non-optional field WITH DEFAULT but WITHOUT MIGRATE EXISTING ROWS on existing SCHEMAFULL table fails EXISTING-DATA-INCOMPATIBLE", () => {
  const sql = `
DEFINE FIELD IF NOT EXISTS lifecycle_revision ON TABLE workbook TYPE int DEFAULT 0
  ASSERT $value >= 0;
`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-workbook-trash.surql", sql, priorState);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].rule, "EXISTING-DATA-INCOMPATIBLE");
  assert.equal(res.findings[0].target, "workbook.lifecycle_revision");
  assert.match(res.findings[0].message, /MIGRATE EXISTING ROWS/);
});

test("negative: tightening ASSERT on existing field fails ASSERT-TIGHTENED", () => {
  const sqlNarrow = `
DEFINE FIELD OVERWRITE status ON TABLE workbook TYPE string
  ASSERT $value INSIDE ["active"];
`;
  const resNarrow = analyzeMigrationContent("shared/sql/workspace-template/106-narrow-assert.surql", sqlNarrow, priorState);
  assert.equal(resNarrow.findings.length, 1);
  assert.equal(resNarrow.findings[0].rule, "ASSERT-TIGHTENED");

  const sqlNewAssert = `
DEFINE FIELD OVERWRITE title ON TABLE workbook TYPE string
  ASSERT string::len($value) >= 3;
`;
  const resNew = analyzeMigrationContent("shared/sql/workspace-template/106-add-assert.surql", sqlNewAssert, priorState);
  assert.equal(resNew.findings.length, 1);
  assert.equal(resNew.findings[0].rule, "ASSERT-TIGHTENED");
});

test("negative: tightening table PERMISSIONS fails PERMISSIONS-TIGHTENED", () => {
  const sql = `ALTER TABLE workbook PERMISSIONS FOR delete NONE;`;
  const res = analyzeMigrationContent("shared/sql/workspace-template/106-perm.surql", sql, priorState);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].rule, "PERMISSIONS-TIGHTENED");
  assert.equal(res.findings[0].target, "workbook");
});

test("negative: modifying existing custom function parameters fails FUNCTION-PARAMS-CHANGED", () => {
  const sqlCount = `
DEFINE FUNCTION OVERWRITE fn::workbook_label($wb: record<workbook>) -> string {
  RETURN "short";
} PERMISSIONS FULL;
`;
  const resCount = analyzeMigrationContent("shared/sql/workspace-template/106-fn-count.surql", sqlCount, priorState);
  assert.equal(resCount.findings.length, 1);
  assert.equal(resCount.findings[0].rule, "FUNCTION-PARAMS-CHANGED");

  const sqlType = `
DEFINE FUNCTION OVERWRITE fn::workbook_label($wb: string, $lang: string) -> string {
  RETURN "typed";
} PERMISSIONS FULL;
`;
  const resType = analyzeMigrationContent("shared/sql/workspace-template/106-fn-type.surql", sqlType, priorState);
  assert.equal(resType.findings.length, 1);
  assert.equal(resType.findings[0].rule, "FUNCTION-PARAMS-CHANGED");
});

// --- 3. Structured exception cases ---

test("exception: valid single-line and multi-line headers are accepted and printed by CLI", () => {
  const single = parseExceptionHeader(`-- migration-compat-exception: reason=所有旧页面均已下线，清理废弃字段 | prior-step=PR #1140`);
  assert.equal(single.status, "valid");
  assert.equal(single.reason, "所有旧页面均已下线，清理废弃字段");
  assert.equal(single.priorStep, "PR #1140");

  const multi = parseExceptionHeader(`
-- migration-compat-exception:
--   reason: 旧版前端已于上个发布周期移除对 note 的读写
--   prior-step: 085-conversion-deposit-and-dossier-audit
REMOVE FIELD note ON TABLE workbook;
`);
  assert.equal(multi.status, "valid");
  assert.equal(multi.priorStep, "085-conversion-deposit-and-dossier-audit");

  // Verify CLI prints the exception and exits 0
  const tmp = mkdtempSync(path.join(os.tmpdir(), "mig-compat-"));
  try {
    const dir = path.join(tmp, "shared/sql/workspace-template");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "001-base.surql"), BASE_SCHEMA[0]);
    writeFileSync(
      path.join(dir, "002-cleanup.surql"),
      `-- migration-compat-exception: reason=旧页面已全部升级不再读写 note 字段 | prior-step=PR #1140\nREMOVE FIELD note ON TABLE workbook;\n`,
    );
    const scriptPath = path.resolve("scripts/ci/check-migration-compat.mjs");
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, "--files", "shared/sql/workspace-template/002-cleanup.surql"],
      { cwd: tmp, encoding: "utf8" },
    );
    assert.match(stdout, /EXCEPTION shared\/sql\/workspace-template\/002-cleanup\.surql/);
    assert.match(stdout, /prior-step: PR #1140/);
    assert.match(stdout, /REMOVE-OBJECT/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("exception: bare, incomplete, placeholder, or legacy skip tags are rejected", () => {
  const bare = parseExceptionHeader("-- migration-compat-exception\nREMOVE FIELD note ON TABLE workbook;");
  assert.equal(bare.status, "invalid");

  const noPrior = parseExceptionHeader("-- migration-compat-exception: reason=清理旧字段");
  assert.equal(noPrior.status, "invalid");

  const placeholder = parseExceptionHeader("-- migration-compat-exception: reason=todo | prior-step=none");
  assert.equal(placeholder.status, "invalid");

  const legacy = parseExceptionHeader("-- rollback-impact: reviewed safe");
  assert.equal(legacy.status, "invalid");
});

// --- 4. Seed statement synthesis for live DB existing-data check ---

test("existing-data seed builder generates valid seed statement for required fields and enum assertions", () => {
  const wb = priorState.tables.get("workbook");
  const seed = buildSeedStatement("workbook", wb);
  assert.match(seed, /^CREATE workbook:seed_legacy_1 CONTENT \{/);
  assert.match(seed, /title: "seed_legacy"/);
  assert.match(seed, /status: "active"/);
  assert.doesNotMatch(seed, /note:/);
  assert.doesNotMatch(seed, /tags:/);
});
