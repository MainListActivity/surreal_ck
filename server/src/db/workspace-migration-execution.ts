import {
  buildEntityTableMemberPermissionsAlter,
  buildLegacyQuotaCleanupSurql,
  buildLegacyQuotaGuardResidualSurql,
  ENTITY_TABLE_MEMBER_PERMISSION_WHERE,
  isSafeSheetTableName,
} from "@surreal-ck/shared";
import { buildWorkbookRecordActivity, isGeneratedWorkbookRecordActivity } from "@surreal-ck/shared/workbook-record-activity";
import type { WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import { escapeIdent } from "surrealdb";
import { z } from "zod";
import {
  LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
  LEGACY_QUOTA_GUARD_RESIDUAL_MIGRATION_VERSION,
} from "@surreal-ck/shared/workspace-migration-manifest";

export type WorkspaceMigrationExecutionClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

const RECORD_UPDATE_ACTIVITY_MIGRATION_VERSION = 29;
const ENTITY_MEMBER_PERMISSIONS_MIGRATION_VERSION = 43;
const ROSTER_MEETING_GATEWAY_MIGRATION_VERSION = 74;
const SYSTEM_WORKBOOK_MIGRATION_VERSION = 89;
export const WORKBOOK_TRASH_MIGRATION_VERSION = 106;
export const WORKBOOK_TRASH_INDEX_MIGRATION_VERSION = 107;
export const WORKBOOK_ENTITY_LIFECYCLE_MIGRATION_VERSION = 119;
export const WORKSPACE_WRITE_STATE_MIGRATION_VERSION = 92;
export const PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION = 104;
const PAPER_ASSIGNMENTS_VERSION = 122;
const runtimeMigrationVersions = new Set([
  PAPER_ASSIGNMENTS_VERSION,
  LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
  RECORD_UPDATE_ACTIVITY_MIGRATION_VERSION,
  LEGACY_QUOTA_GUARD_RESIDUAL_MIGRATION_VERSION,
  ENTITY_MEMBER_PERMISSIONS_MIGRATION_VERSION,
  ROSTER_MEETING_GATEWAY_MIGRATION_VERSION,
  SYSTEM_WORKBOOK_MIGRATION_VERSION,
  WORKSPACE_WRITE_STATE_MIGRATION_VERSION,
  PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION,
  WORKBOOK_TRASH_MIGRATION_VERSION,
  WORKBOOK_TRASH_INDEX_MIGRATION_VERSION,
  WORKBOOK_ENTITY_LIFECYCLE_MIGRATION_VERSION,
]);

export function isRuntimeWorkspaceMigration(version: number): boolean {
  return runtimeMigrationVersions.has(version);
}

const rosterGatewayTables = new Set([
  "roster_meeting_gateway", "roster_meeting", "roster_meeting_pass", "roster_meeting_audit", "roster_meeting_event",
  "roster_meeting_poll", "roster_meeting_ballot", "roster_meeting_ballot_head", "roster_meeting_statement",
  "meeting_evidence_archive",
]);
const dml = ["select", "create", "update", "delete"] as const;
const permission = z.union([z.boolean(), z.string().min(1)]);
const tableCatalog = z.tuple([z.object({ tables: z.array(z.object({
  name: z.string().min(1),
  permissions: z.object({ select: permission, create: permission, update: permission, delete: permission }),
})) })]);
const gatewayGuard = "IF session::ac() = 'roster_meeting_gateway' { false } ELSE";

const privateRecordTables = new Set([
  "memory_message", "memory_resource", "memory_thread", "observability_event_raw", "observability_span",
  "research_session", "user_notification", "workflow_run",
]);
const employeeOwnedTables = new Set(["employee_token_usage", "employee_window", "employee_effect"]);
const recordAdminPredicate = /(?:\$auth|fn::current_user\(\))\.is_admin\s*=\s*true\b/gu;

export async function buildWorkspaceRecordPermissionAlters(
  db: WorkspaceMigrationExecutionClient,
  onlyTables?: ReadonlySet<string>,
): Promise<string[]> {
  const [{ tables }] = tableCatalog.parse(await db.query("INFO FOR DB STRUCTURE;"));
  return tables.flatMap(({ name, permissions }) => {
    if (onlyTables && !onlyTables.has(name)) return [];
    if (dml.every(action => permissions[action] === false)) return [];
    const gateway = name === "meeting_v2_room" ? "" : "session::ac() != 'meeting_v2_gateway' AND ";
    const clauses = dml.map(action => {
      let predicate = permissions[action];
      if (predicate === false) return `FOR ${action} NONE`;
      if (action !== "select" && employeeOwnedTables.has(name)) {
        if (action === "delete") return "FOR delete NONE";
        predicate = "fn::workspace_writes_allowed() AND session::ac() = 'employee' AND employee = $auth";
      } else if (action !== "select" && !privateRecordTables.has(name) && typeof predicate === "string") {
        predicate = predicate.replace(recordAdminPredicate, "false");
      }
      const guard = `${gateway}fn::record_member_active()`;
      if (typeof predicate === "string" && predicate.startsWith(guard)) return `FOR ${action} WHERE ${predicate}`;
      return `FOR ${action} WHERE ${guard}${predicate === true ? "" : ` AND (${predicate})`}`;
    });
    return `ALTER TABLE ${escapeIdent(name)} PERMISSIONS ${clauses.join(" ")};`;
  });
}

async function restrictWorkspaceWrites(db: WorkspaceMigrationExecutionClient, sql: string): Promise<string> {
  const [{ tables }] = tableCatalog.parse(await db.query("INFO FOR DB STRUCTURE;"));
  const alters = tables.flatMap(({ name, permissions }) => {
    if (dml.slice(1).every(action => permissions[action] === false)) return [];
    const clauses = dml.map(action => {
      const predicate = permissions[action];
      if (predicate === false) return `FOR ${action} NONE`;
      if (action === "select") return predicate === true ? "FOR select FULL" : `FOR select WHERE ${predicate}`;
      if (typeof predicate === "string" && predicate.includes("fn::workspace_writes_allowed()")) {
        return `FOR ${action} WHERE ${predicate}`;
      }
      return `FOR ${action} WHERE fn::workspace_writes_allowed()${predicate === true ? "" : ` AND (${predicate})`}`;
    });
    return `ALTER TABLE ${escapeIdent(name)} PERMISSIONS ${clauses.join(" ")};`;
  });
  return `BEGIN TRANSACTION;
${sql}
${alters.join("\n")}
COMMIT TRANSACTION;`;
}

async function restrictGateway(
  db: WorkspaceMigrationExecutionClient,
  sql: string,
  excluded: Set<string>,
  guard: string,
): Promise<string> {
  const [{ tables }] = tableCatalog.parse(await db.query("INFO FOR DB STRUCTURE;"));
  const alters = tables.flatMap(({ name, permissions }) => {
    // STRUCTURE 返回数据库已解析并序列化的权限表达式，保留自定义表上其他身份的规则。
    if (excluded.has(name) || dml.every((action) => permissions[action] === false)) return [];
    const clauses = dml.map((action) => {
      const existing = permissions[action];
      if (existing === false) return `FOR ${action} NONE`;
      const normalized = typeof existing === "string" ? existing.replace(/^\((IF session::ac\(\).*)\)$/u, "$1") : existing;
      const predicate = typeof normalized === "string" && normalized.startsWith(`${guard} `)
        ? normalized : `${guard} { ${normalized} }`;
      return `FOR ${action} WHERE ${predicate}`;
    });
    return `ALTER TABLE ${escapeIdent(name)} PERMISSIONS ${clauses.join(" ")};`;
  });
  return `BEGIN TRANSACTION;
${alters.join("\n")}
${sql}
COMMIT TRANSACTION;`;
}

function stringRows(result: unknown): string[] {
  const rows = Array.isArray(result) ? result[0] : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is string => typeof row === "string");
}

/** `INFO FOR DB` 的 `tables` 键是「表名 → DEFINE 定义文本」映射。 */
function readInfoTableDefinitions(result: unknown): Record<string, string> {
  const info = Array.isArray(result) ? result[0] : undefined;
  const tables = typeof info === "object" && info !== null
    ? Reflect.get(info, "tables")
    : undefined;
  if (typeof tables !== "object" || tables === null) return {};
  const definitions: Record<string, string> = {};
  for (const [name, definition] of Object.entries(tables)) {
    if (typeof definition === "string") definitions[name] = definition;
  }
  return definitions;
}

/**
 * 定义文本里是否存在「自定义」PERMISSIONS：无子句（动态实体表缺省形态）与
 * 显式 PERMISSIONS NONE（登记在册的业务表上等于同一缺陷形态）都需要回填；
 * 带 FOR 子句或 FULL 的既有策略视为自定义，保留原样交由经理裁定，不在
 * 迁移里扩大也不收窄他人授权面。
 */
function hasCustomTablePermissions(definition: string): boolean {
  const index = definition.indexOf("PERMISSIONS");
  if (index === -1) return false;
  return !/^PERMISSIONS\s+NONE\s*$/i.test(definition.slice(index).trim());
}

function buildWorkbookTrashEntityGuards(tableNames: readonly string[]): string {
  return tableNames.map((tableName) => `DEFINE EVENT OVERWRITE workbook_trash_write_guard ON TABLE ${escapeIdent(tableName)}
  WHEN $event IN ["CREATE", "UPDATE", "DELETE"]
  THEN {
    LET $binding = SELECT VALUE workbook FROM sheet WHERE table_name = "${tableName}" LIMIT 1;
    IF array::len($binding) > 0 AND !fn::workbook_is_active($binding[0]) {
      THROW "workbook:trash-read-only";
    };
  };`).join("\n");
}

const richActivityTables = new Set(["creditor_roster", "enterprise_ledger"]);
const generatedEntityName = /^(?:ent_[a-z0-9_]+|mtg_arch_[a-f0-9]{16})$/u;
const lifecycleDatabaseInfo = z.tuple([z.object({ tables: z.record(z.string(), z.string()) })]);
const lifecycleSheetRows = z.tuple([z.array(z.string())]);
const lifecycleTableInfo = z.array(z.object({ events: z.record(z.string(), z.string()) }));

async function materializeWorkbookEntityLifecycle(db: WorkspaceMigrationExecutionClient, sql: string): Promise<string> {
  const [rawNames] = lifecycleSheetRows.parse(await db.query("SELECT VALUE table_name FROM sheet;"));
  const [{ tables }] = lifecycleDatabaseInfo.parse(await db.query("INFO FOR DB;"));
  const bound = new Set(rawNames.filter(isSafeSheetTableName));
  const physical = Object.keys(tables).filter(isSafeSheetTableName).sort();
  const safePhysical = new Set(physical);
  const missingPhysical = [...bound].filter(name => !safePhysical.has(name)).length;
  const unsafe = new Set(rawNames.filter(name => !isSafeSheetTableName(name))).size;
  if (missingPhysical || unsafe) console.warn("[migration] workbook lifecycle catalog:", { missingPhysical, unsafe });

  // The catalog also includes previously generated legacy tables whose sheet
  // binding no longer exists. Inspect metadata (not business rows), and only
  // classify known generated activity or registered/prefixed entity tables.
  const inspected = physical.filter(name => !richActivityTables.has(name));
  const selected: string[] = [];
  let custom = 0;
  for (let offset = 0; offset < inspected.length; offset += 25) {
    const batch = inspected.slice(offset, offset + 25);
    const infos = lifecycleTableInfo.parse(await db.query(batch.map(name => `INFO FOR TABLE ${escapeIdent(name)};`).join("\n")));
    if (infos.length !== batch.length) throw new Error("workbook lifecycle catalog result count mismatch");
    for (let i = 0; i < batch.length; i++) {
      const name = batch[i];
      const activity = infos[i].events.record_activity;
      const generated = activity !== undefined && isGeneratedWorkbookRecordActivity(name, activity);
      if (!(bound.has(name) || generatedEntityName.test(name) || generated)) continue;
      if (activity !== undefined && !generated) { custom++; continue; }
      selected.push(name);
    }
  }
  // Replacing a custom event is neither an inferred business rule nor a safe
  // recovery. Stop before executing any DDL, reporting only the aggregate.
  if (custom) throw new Error(`workbook lifecycle catalog requires review: ${custom} custom activity definitions`);
  return `BEGIN TRANSACTION;\n${sql}\n${selected.map(buildWorkbookRecordActivity).join("\n")}\nCOMMIT TRANSACTION;`;
}

/**
 * Materialize migrations whose DDL needs runtime identifiers. All ordinary
 * migrations return their checked-in SQL unchanged.
 */
const paperTeamTables = new Set([
  "creditor_roster", "enterprise_ledger", "reconciliation_finding", "interest_calculation",
  "claim_access_token", "claim_submission", "claim_attachment", "claim_supplement",
  "claim_progress_event", "claim_decision", "claim_decision_draft", "claim_objection",
  "claim_portal_audit", "claim_transfer_record", "creditor_payout_account",
]);

// Preserve all existing DML, gateway and workspace state conditions.
async function scopePaperTeam(db: WorkspaceMigrationExecutionClient, sql: string): Promise<string> {
  const [{ tables }] = tableCatalog.parse(await db.query("INFO FOR DB STRUCTURE;"));
  const alters = tables.filter(table => paperTeamTables.has(table.name)).map(({ name, permissions }) => {
    const clauses = dml.map(action => {
      const current = permissions[action];
      if (current === false) return `FOR ${action} NONE`;
      const team = "fn::paper_team_access()";
      const condition = current === true ? team : current.includes(team) ? current : `${team} AND (${current})`;
      return `FOR ${action} WHERE ${condition}`;
    });
    return `ALTER TABLE ${escapeIdent(name)} PERMISSIONS ${clauses.join(" ")};`;
  });
  if (alters.length !== paperTeamTables.size) throw new Error("Incomplete paper workspace schema");
  return `BEGIN TRANSACTION;\n${sql}\n${alters.join("\n")}\nCOMMIT TRANSACTION;`;
}

export async function materializeWorkspaceMigrationSql(
  db: WorkspaceMigrationExecutionClient,
  script: WorkspaceTemplateScript,
): Promise<string> {
  if (!isRuntimeWorkspaceMigration(script.version)) return script.sql;
  if (script.version === PAPER_ASSIGNMENTS_VERSION) return scopePaperTeam(db, script.sql);
  if (script.version === WORKBOOK_ENTITY_LIFECYCLE_MIGRATION_VERSION) {
    return materializeWorkbookEntityLifecycle(db, script.sql);
  }
  if (script.version === PARTICIPANT_PERMISSION_BOUNDARY_MIGRATION_VERSION) {
    const alters = await buildWorkspaceRecordPermissionAlters(db);
    return `BEGIN TRANSACTION;\n${script.sql}\n${alters.join("\n")}\nCOMMIT TRANSACTION;`;
  }
  if (script.version === WORKSPACE_WRITE_STATE_MIGRATION_VERSION) {
    return restrictWorkspaceWrites(db, script.sql);
  }
  if (script.version === ROSTER_MEETING_GATEWAY_MIGRATION_VERSION) {
    return restrictGateway(db, `${script.sql}\nINSERT INTO roster_meeting_gateway { id: roster_meeting_gateway:origin }
  ON DUPLICATE KEY UPDATE verifier = verifier RETURN NONE;`, rosterGatewayTables, gatewayGuard);
  }
  if (script.version === SYSTEM_WORKBOOK_MIGRATION_VERSION) {
    return restrictGateway(db, script.sql, new Set(["sheet", "workbook"]), "IF session::ac() = 'system_workbook' { false } ELSE");
  }
  if (script.version === WORKBOOK_TRASH_MIGRATION_VERSION) {
    const rawTableNames = stringRows(await db.query("SELECT VALUE table_name FROM sheet;"));
    const tableNames = [...new Set(rawTableNames)].filter(isSafeSheetTableName).sort();
    return `${script.sql}\n${buildWorkbookTrashEntityGuards(tableNames)}`;
  }
  if (script.version === WORKBOOK_TRASH_INDEX_MIGRATION_VERSION) {
    return script.sql;
  }
  const rawTableNames = stringRows(
    await db.query("SELECT VALUE table_name FROM sheet;"),
  );
  // sheet.table_name 是持久化数据而非纯 ent_* 命名（如 qa_ver03_materials）；
  // 无法安全拼进 DDL 的名字跳过并告警，不能让单行异常数据中止启动迁移。
  const tableNames = [...new Set(rawTableNames)].filter((tableName) => {
    if (isSafeSheetTableName(tableName)) return true;
    console.warn(
      "[migration]",
      `skipped unsafe sheet.table_name: ${JSON.stringify(tableName)}`,
    );
    return false;
  });
  if (script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION) {
    return buildLegacyQuotaCleanupSurql(tableNames);
  }
  if (script.version === LEGACY_QUOTA_GUARD_RESIDUAL_MIGRATION_VERSION) {
    return buildLegacyQuotaGuardResidualSurql(tableNames);
  }
  if (script.version === ENTITY_MEMBER_PERMISSIONS_MIGRATION_VERSION) {
    const tableDefinitions = readInfoTableDefinitions(
      await db.query("INFO FOR DB;"),
    );
    const alters: string[] = [];
    const preservedCustomPermissions: string[] = [];
    const missingTables: string[] = [];
    for (const tableName of [...tableNames].sort()) {
      const definition = tableDefinitions[tableName];
      if (definition === undefined) {
        missingTables.push(tableName);
        continue;
      }
      // 已带标准谓词的表是「已修复」，静默跳过使重跑为纯 no-op。
      if (definition.includes(ENTITY_TABLE_MEMBER_PERMISSION_WHERE)) {
        continue;
      }
      if (hasCustomTablePermissions(definition)) {
        preservedCustomPermissions.push(tableName);
        continue;
      }
      alters.push(buildEntityTableMemberPermissionsAlter(tableName));
    }
    if (preservedCustomPermissions.length > 0) {
      console.warn(
        "[migration]",
        `entity member permissions: preserved custom PERMISSIONS on ${preservedCustomPermissions.join(", ")}`,
      );
    }
    if (missingTables.length > 0) {
      console.warn(
        "[migration]",
        `entity member permissions: registered sheet tables missing: ${missingTables.join(", ")}`,
      );
    }
    if (alters.length === 0) {
      return `RETURN "entity-member-permissions-nothing-to-apply";`;
    }
    return `BEGIN TRANSACTION;\n${alters.join("\n")}\nCOMMIT TRANSACTION;`;
  }
  const safeNames = tableNames.sort();
  return `BEGIN TRANSACTION;\n${safeNames.map((tableName) =>
    `DEFINE EVENT OVERWRITE record_activity ON TABLE ${tableName}
      WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
      THEN {
        LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
        LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
        CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id };
      };`
  ).join("\n")}\nCOMMIT TRANSACTION;`;
}
