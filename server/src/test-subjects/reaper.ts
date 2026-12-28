import { purgeTestKitTrial } from "../test-kit/purge-trial";
import { duringWorkspaceRemoval } from "../db/workspace-removal";
// 测试主体到期清理：到期 workspace 连库删除，到期 test_subject 摘除运营能力与残留索引。
// 平台内容（platform_content 库与该主体写过的内容记录）不删除。
// 幂等：重复执行对已删除的行是 no-op；单对象失败不影响其它并记录日志。

import { DateTime, StringRecordId } from "surrealdb";
import type { Queryable } from "./store";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { IdpAdminError } from "../invitations/idp-admin-client";
import { runningTestKitProvisions, TEST_KIT_STALE_MS, testKitInviteKey } from "../test-kit/provision-state";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR } from "../workspaces/provisioning-conflict";
import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import { env } from "../env";
import { needsWorkspaceMarkerReview, reviewWorkspaceMarkers, workspaceMarkerUnverifiedSql, type WorkspaceMarkerReview } from "./workspace-marker-guard";
import { isProtectedFixtureEmail, normalizeProtectedEmails, ProtectedFixtureError } from "../test-kit/protected-fixtures";

type Log = (event: string, fields: Record<string, unknown>) => void;

const defaultLog: Log = (event, fields) => console.info(`[test-subject-reaper] ${event}`, fields);

/**
 * workspace 行在 _system 中的全部关联表（字段名 = 该表中指向 workspace 的 record 字段；
 * 值用字段名，record<workspace> 与 option<record<workspace>> 统一按等值删除）。
 * 逐表核对过 shared/sql/system/*.surql 后维护；新增引用表时同步补充。
 */
const WORKSPACE_REFERENCES: ReadonlyArray<readonly [table: string, field: string]> = [
  ["user_workspace_index", "workspace"],
  ["quota_subscription_item", "workspace"],
  ["quota_override_revision", "workspace"],
  ["workspace_quota_override", "workspace"],
  ["resource_entitlement", "workspace"],
  ["quota_policy_projection", "workspace"],
  ["entitlement_operation", "workspace"],
  ["quota_materialization_operation", "workspace"],
  ["workspace_quota_runtime", "workspace"],
  ["quota_operator_intent", "workspace"],
  ["quota_audit_event", "workspace"],
  ["quota_alert_state", "workspace"],
  ["quota_notification_outbox", "workspace"],
  ["quota_lifecycle_intent", "workspaces"], // array<record<workspace>>，用 CONTAINS 单独处理
  ["quota_migration_assignment", "workspace"],
  ["quota_migration_inventory", "workspace"],
  ["quota_migration_signal", "workspace"],
  ["quota_migration_workspace_operation", "workspace"],
  ["quota_operator_intent_state", "workspace"],
  ["workspace_activation_summary", "workspace"],
  ["workspace_activation_summary_audit", "workspace"],
  ["content_grant", "workspace"],
  ["workspace_product_entitlement", "workspace"],
  ["product_entitlement_audit", "workspace"],
];

/** 以字符串字段（非 record）引用 db_name 的表。
 * funnel_event_count.workspace_key 是 HMAC(db_name) 不是 db_name，等值删除永远
 * 命不中且聚合计数无需随库删除，不在此列。
 * ops_invitation 开通行不在此列：它是清理的审计凭证（test_kit_purged_at
 * 标记、重复 purge 的 alreadyPurged 判定、list/status 的 purged 展示都依赖它）。
 */
const DB_NAME_REFERENCES: ReadonlyArray<readonly [table: string, field: string]> = [];

export type TestSubjectPurgeStep = "mark" | "invitation" | "workspace_purge" | "subject_purge";

/** purge 失败只落稳定错误码/类型，不落错误正文（错误正文可能带邮箱、路径或上游细节）。 */
export function purgeFailureReason(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : error instanceof Error ? error.name : "NonError";
  return code.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120) || "unknown";
}

export async function markTestSubjectPurgeStep(systemDb: Queryable, subject: string, step: TestSubjectPurgeStep): Promise<void> {
  await systemDb.query(
    `UPDATE test_subject SET purge_in_progress = true, purge_step = $step, purge_error = NONE, purge_updated_at = time::now()
     WHERE subject = $subject;`,
    { subject, step },
  );
}

export async function markTestSubjectPurgeFailure(systemDb: Queryable, subject: string, step: TestSubjectPurgeStep, error: unknown): Promise<void> {
  await systemDb.query(
    `UPDATE test_subject SET purge_in_progress = true, purge_step = $step, purge_error = $reason, purge_updated_at = time::now()
     WHERE subject = $subject;`,
    { subject, step, reason: purgeFailureReason(error) },
  );
}

export interface TestSubjectReaperDeps {
  /** _system 库会话（root）。 */
  systemDb: Queryable;
  /** 供外成员栅栏使用；缺省时现查 test_subject 全量。 */
  testSubjects?: string[];
  /** 删除一个 database 的客户端（root 平台维护身份）。 */
  dropDatabase: (dbName: string) => Promise<void>;
  cancelIdpProvision?: (cancellationToken: string, expected?: { id: string; email: string }) => Promise<void | "disabled">;
  /** 禁用 IdP 用户（test-kit 主体 purge 收尾时尽力调用）；缺省或失败都不阻塞清理。 */
  disableIdpUser?: (userId: string) => Promise<void>;
  /** IdP 受限用户查询（按邮箱）：null=不存在。供 subject=NONE 残留索引行判定——
   * 邮箱在 IdP 不存在的待加入行是可清理残留而非外部成员；查不到/出错一律按外部成员保守处理。 */
  findIdpUserByEmail?: (email: string) => Promise<unknown>;
  /** 按库名连接 workspace 业务库（root 平台维护身份），供摘除幽灵成员行用；
   * 有已登记成员清理目标时必须可用；任何未核实的目标阻止最终完成回执。 */
  workspaceDb?: (dbName: string) => Promise<Queryable>;
  /** 受保护夹具邮箱：手动/批量/到期清理默认拒绝或跳过。 */
  protectedEmails?: readonly string[];
  /** 仅人工显式 force 时由高层入口设置；自动清理永不设置。 */
  allowProtectedPurge?: boolean;
  /** 运营告警出口（半态只告警不动手）；缺省只记日志。 */
  alert?: (alert: { key: string; severity: "info" | "warning" | "critical"; title: string; detail?: Record<string, unknown> }) => Promise<void>;
  now?: () => Date;
  log?: Log;
}

interface ExpiredWorkspaceRow {
  id: string;
  hosted_retention_hold?: boolean;
  slug: string;
  db_name: string;
  owner_subject: string;
  test_origin: string | null;
  test_expires_at?: unknown;
  status?: string;
}

function firstArray(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
  return result[0] as Record<string, unknown>[];
}

export type WorkspacePurgeHold = "foreign_members" | "retention" | "transient" | "workspace_marker_unverified";
function checkedRows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result) || result.length !== 1 || !Array.isArray(result[0])
      || result[0].some((row: unknown) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("purge_preflight_unavailable");
  }
  return result[0] as Record<string, unknown>[];
}

const markerInventorySql="SELECT id, db_name, owner_subject, test_origin, test_expires_at FROM workspace WHERE owner_subject=$subject LIMIT 65;";
async function markerInventory(db:Queryable,subject:string) {
  const workspaces=checkedRows(await db.query(markerInventorySql,{subject}));
  if(workspaces.length>64) throw new Error("purge_manifest_unavailable");
  const owners=checkedRows(await db.query("SELECT id, origin FROM test_subject WHERE subject=$subject LIMIT 2;",{subject}));
  return {workspaces,review:reviewWorkspaceMarkers(workspaces,owners)};
}
class WorkspaceMarkerReviewError extends Error {
  readonly code="workspace_marker_unverified";
  constructor(readonly count:number,readonly review:WorkspaceMarkerReview){super("workspace_marker_unverified");this.name="WorkspaceMarkerReviewError";}
}
/** Read-only hold summary for an already authorized test-subject/invitation result. */
export async function readWorkspaceMarkerHold(db:Queryable,subject:string) {
  const evidence=await markerInventory(db,subject);
  if(!needsWorkspaceMarkerReview(evidence.review)) return null;
  // A failed invitation can still have a transient reservation but no physical
  // database; leave the existing no-database convergence/cancellation path alone.
  for(const row of evidence.workspaces) {
    if(typeof row.db_name!=="string"||!/^ws_[a-zA-Z0-9_]{1,120}$/u.test(row.db_name)) throw new Error("purge_manifest_unavailable");
    const present=await db.query("RETURN (INFO FOR NS).databases[$database]!=NONE;",{database:row.db_name});
    if(!Array.isArray(present)||present.length!==1||typeof present[0]!=="boolean") throw new Error("purge_preflight_unavailable");
    if(present[0]) return {workspacesSkipped:evidence.workspaces.length,markerReview:evidence.review};
  }
  return null;
}
async function requireMarkerInventory(db:Queryable,subject:string) {
  const evidence=await markerInventory(db,subject);
  if(needsWorkspaceMarkerReview(evidence.review)) throw new WorkspaceMarkerReviewError(evidence.workspaces.length,evidence.review);
  return evidence;
}
/** 只读预检；全批通过后才允许认领；实际拆除前再查。 */
async function inspectWorkspacePurge(deps: TestSubjectReaperDeps, workspaceId: string):
Promise<{ row?: ExpiredWorkspaceRow; hold?: WorkspacePurgeHold; members?:Record<string,unknown>[] }> {
  const wid = new StringRecordId(workspaceId);
  const found = checkedRows(await deps.systemDb.query(
    `SELECT id, slug, db_name, owner_subject, test_origin, test_expires_at, status, hosted_retention_hold FROM workspace WHERE id = $wid LIMIT 1;`,
    { wid },
  ))[0];
  if (!found) return {};
  const row = found as unknown as ExpiredWorkspaceRow;
  const testRows = checkedRows(await deps.systemDb.query(`SELECT subject, email, origin FROM test_subject;`));
  if(needsWorkspaceMarkerReview(reviewWorkspaceMarkers([row],testRows.filter(r=>r.subject===row.owner_subject))))
    return {row,hold:"workspace_marker_unverified"};
  if (row.status === "provisioning" || row.status === "provisioning_error") return { row, hold: "transient" };
  if (found.hosted_retention_hold === true || checkedRows(await deps.systemDb.query(
    `SELECT id FROM privacy_request WHERE exit_workspace = $wid LIMIT 1;`, { wid },
  )).length) return { row, hold: "retention" };
  const members = checkedRows(await deps.systemDb.query(
    `SELECT id, subject, email, idp_user_id, role FROM user_workspace_index WHERE workspace = $wid;`,{ wid },
  ));
  const protectedEmails=normalizeProtectedEmails(deps.protectedEmails);
  const testSubjects=new Set(testRows.map(r=>String(r.subject)));
  const protectedSubjects=new Set(testRows.filter(r=>isProtectedFixtureEmail(r.email,protectedEmails)).map(r=>String(r.subject)));
  const testEmails=new Set(testRows.filter(r=>typeof r.origin==="string"&&r.origin.startsWith("test-kit:"))
    .map(r=>typeof r.email==="string"?r.email.toLowerCase():"").filter(Boolean));
  for (const member of members) {
    if (typeof member.subject==="string") {
      if (protectedSubjects.has(member.subject) && !(deps.allowProtectedPurge && member.subject===row.owner_subject))
        return {row,hold:"retention"};
      if (!testSubjects.has(member.subject)) return {row,hold:"foreign_members"};
      continue;
    }
    const email=typeof member.email==="string"?member.email.toLowerCase():"";
    if (email && isProtectedFixtureEmail(email,protectedEmails)) return {row,hold:"retention"};
    if (email && testEmails.has(email)) continue;
    if (email && deps.findIdpUserByEmail) {
      try { if ((await deps.findIdpUserByEmail(email))==null) continue; }
      catch { /* 查不清就保留。 */ }
    }
    return {row,hold:"foreign_members"};
  }
  return {row,members};
}

export async function preflightLegacyPurgeWorkspaces(deps: TestSubjectReaperDeps, refs: string[]) {
  if (refs.length>64) throw new Error("purge_manifest_unavailable");
  const blocked: WorkspacePurgeHold[]=[];
  for (const ref of refs) {
    const {hold}=await inspectWorkspacePurge(deps,ref);
    if (hold) blocked.push(hold);
  }
  return blocked;
}

/** 删除一个经核对的测试库；物理拆除与 _system 回执不是同一事务。 */
export async function purgeTestWorkspace(deps: TestSubjectReaperDeps, workspaceId: string,
  expected?: {database:string;owner:string}): Promise<"purged"|"skipped"|"transient"> {
  const log=deps.log??defaultLog;
  const wid=new StringRecordId(workspaceId);
  const {row:workspace,hold}=await inspectWorkspacePurge(deps,workspaceId);
  if (!workspace) return "purged";
  if (expected && (workspace.db_name!==expected.database || workspace.owner_subject!==expected.owner))
    throw new Error("purge_workspace_identity_changed");
  if (hold==="transient") return "transient";
  if (hold) {
    log(hold==="foreign_members"?"workspace.skip_foreign_members":"workspace.skip_retention",{reason:hold});
    return "skipped";
  }

  // Missing markers are never filled in by a cleanup. All held owner workspaces
  // must still qualify before the archive and immediately before the physical drop.
  await requireMarkerInventory(deps.systemDb,workspace.owner_subject);
  await teardownWorkspace({...deps,dropDatabase:async name=>{
    const current=await requireMarkerInventory(deps.systemDb,workspace.owner_subject);
    if(name!==workspace.db_name||!current.workspaces.some(row=>String(row.id)===workspaceId&&row.db_name===name&&row.owner_subject===workspace.owner_subject))
      throw new Error("purge_workspace_identity_changed");
    await deps.dropDatabase(name);
  }}, wid, workspace.db_name, env.CONTENT_DATABASE, "verify-test-purge");

  log("workspace.purged", {
    slug: workspace.slug,
    db_name: workspace.db_name,
    owner_subject: workspace.owner_subject,
    origin: workspace.test_origin,
  });
  return "purged";
}

// 从未定义 schema 的可选旧表：缺失属预期，探测门控后直接跳过（不对服务端发出会报错的 DELETE）。
const OPTIONAL_REFERENCE_TABLES: ReadonlySet<string> = new Set(["quota_lifecycle_intent"]);

export async function teardownWorkspace(
  deps: Pick<TestSubjectReaperDeps, "systemDb" | "dropDatabase" | "log">,
  wid: StringRecordId,
  dbName: string,
  contentDatabase = env.CONTENT_DATABASE,
  verification?: "verify-test-purge" | "test-expiry",
): Promise<void> {
  await retryAtomicConflict(() => deps.systemDb.query(`
    BEGIN TRANSACTION;
    ${verification ? `LET $target=SELECT * FROM ONLY $wid WHERE db_name=$dbName;
    IF $target=NONE { THROW 'purge_workspace_identity_changed'; };
    LET $owners=(SELECT origin FROM test_subject WHERE subject=$target.owner_subject LIMIT 2);
    IF array::len($owners)!=1 { THROW 'purge_workspace_marker_changed'; };
    LET $origin=$owners[0].origin;
    IF $origin=NONE OR string::trim($origin ?? '')='' OR
      array::len((SELECT id FROM workspace WHERE owner_subject=$target.owner_subject AND (${workspaceMarkerUnverifiedSql}) LIMIT 1))>0
      { THROW 'purge_workspace_marker_changed'; };` : ""}
    UPDATE $wid SET status = "archived" WHERE status != "archived" RETURN NONE;
    USE DB ${contentDatabase};
    LET $authorityId = type::record("content_entitlement_authority", [$dbName]);
    UPSERT $authorityId CONTENT { generation: rand::uuid(), write_nonce: rand::uuid() } RETURN NONE;
    UPDATE content_authorization_projection SET status = "closed"
      WHERE workspace_id = $dbName AND status = "active" RETURN NONE;
    UPDATE content_read_gate SET status = "closed"
      WHERE workspace_id = $dbName AND status = "active" RETURN NONE;
    COMMIT TRANSACTION;
  `, { wid, dbName }));
  // 归档提交后立即终止旧目录中的后台工作，直到最后删除登记为止。
  return duringWorkspaceRemoval(dbName, () => removeArchivedWorkspace(deps, wid, dbName, verification));
}

async function removeArchivedWorkspace(
  deps: Pick<TestSubjectReaperDeps, "systemDb" | "dropDatabase" | "log">,
  wid: StringRecordId,
  dbName: string,
  verification?: "verify-test-purge" | "test-expiry",
) {
  const log = deps.log ?? defaultLog;
  await deps.dropDatabase(dbName);
  // 已有 hosted retention / 到期任务共用拆库工具，但不改变其流程。
  if (verification === "verify-test-purge") {
    const gone = await deps.systemDb.query(`RETURN (INFO FOR NS).databases[$dbName] = NONE;`, { dbName });
    if (!Array.isArray(gone) || gone[0] !== true) throw new Error("purge_database_still_present");
  }
  // 先探测目录：缺失的可选表根本不发 DELETE（服务端报错会产生噪声日志）；
  // 缺失的必要表是控制面异常，不静默——告警后跳过（对不存在的表 DELETE 没有意义）。
  const catalogResult = await deps.systemDb.query(`RETURN (INFO FOR DB).tables;`);
  const catalogTables = (Array.isArray(catalogResult) ? catalogResult[0] : undefined) as Record<string, unknown> | undefined;
  const existingTables = new Set(Object.keys(catalogTables ?? {}));
  // 拆库成功后终止调度，不把未封存的会议标成已封存。保留回执、出席记录和存证。
  if (existingTables.has("roster_meeting_settlement")) {
    await retryAtomicConflict(() => deps.systemDb.query(`
      UPDATE roster_meeting_settlement SET completed_at = time::now(), last_failure = 'workspace-removed',
        lease_token = NONE, lease_until = NONE
      WHERE database = $dbName AND workspace = $wid AND completed_at = NONE RETURN NONE;
    `, { wid, dbName }));
  }
  // 两类子记录没有 workspace。必须在父记录尚在时认定归属，子表与父表一起提交。
  // 仅 test-kit 的显式清理和到期清理进入此分支，托管客户保留期拆库维持原规则。
  if (verification === "verify-test-purge" || verification === "test-expiry") {
    await retryAtomicConflict(() => deps.systemDb.query(`
      BEGIN TRANSACTION;
      LET $row = (SELECT * FROM ONLY $wid WHERE db_name = $dbName AND status = "archived"
        AND test_origin != NONE AND test_expires_at != NONE);
      IF $row = NONE { THROW "purge_workspace_identity_changed"; };
      LET $owners=(SELECT origin FROM test_subject WHERE subject=$row.owner_subject LIMIT 2);
      IF array::len($owners)!=1 { THROW 'purge_workspace_marker_changed'; };
      LET $origin=$owners[0].origin;
      IF $origin=NONE OR string::trim($origin ?? '')='' OR
        array::len((SELECT id FROM workspace WHERE owner_subject=$row.owner_subject AND (${workspaceMarkerUnverifiedSql}) LIMIT 1))>0
        { THROW 'purge_workspace_marker_changed'; };
      LET $target=$row.id;
      LET $operations = (SELECT VALUE id FROM quota_materialization_operation WHERE workspace = $target);
      LET $notifications = (SELECT VALUE id FROM quota_notification_outbox WHERE workspace = $target);
      DELETE quota_materialization_attempt WHERE operation IN $operations;
      DELETE quota_notification_delivery WHERE notification IN $notifications;
      DELETE $operations;
      DELETE $notifications;
      COMMIT TRANSACTION;
    `, { wid, dbName }));
  }
  for (const [table, field] of WORKSPACE_REFERENCES) {
    if (verification && (table === "quota_materialization_operation" || table === "quota_notification_outbox")) continue;
    if (!existingTables.has(table)) {
      if (!OPTIONAL_REFERENCE_TABLES.has(table)) {
        log("workspace.reference_table_missing", { table, db_name: dbName });
      }
      continue;
    }
    if (table === "quota_lifecycle_intent") {
      await deps.systemDb.query(
        `DELETE ${table} WHERE workspace = $wid OR workspaces CONTAINS $wid;`,
        { wid },
      );
      continue;
    }
    await deps.systemDb.query(`DELETE ${table} WHERE ${field} = $wid;`, { wid });
  }
  for (const [table, field] of DB_NAME_REFERENCES) {
    if (!existingTables.has(table)) {
      if (!OPTIONAL_REFERENCE_TABLES.has(table)) {
        log("workspace.reference_table_missing", { table, db_name: dbName });
      }
      continue;
    }
    await deps.systemDb.query(`DELETE ${table} WHERE ${field} = $dbName;`, { dbName });
  }
  if (verification === "verify-test-purge") {
    const clean = await deps.systemDb.query(
      `RETURN array::len((SELECT id FROM user_workspace_index WHERE workspace=$wid OR db_name=$dbName LIMIT 1))=0;`,
      { wid, dbName },
    );
    if (!Array.isArray(clean) || clean[0] !== true) throw new Error("purge_workspace_index_still_present");
    await deps.systemDb.query(`DELETE workspace WHERE id=$wid AND status='archived' AND db_name=$dbName;`, { wid, dbName });
    return;
  }
  await deps.systemDb.query(`DELETE workspace WHERE id = $wid;`, { wid });
}

/** 删除一个测试主体：摘除 platform_operator/能力行与残留成员索引，最后删 test_subject 行。 */
/** 收尾扫描命中暂态（dot 复核 2026-12-11）：purgeTestSubject 内部第二遍扫描若见
 * provisioning/provisioning_error 库（可能卡在两遍扫描之间登记），必须中断收尾——
 * 否则主体行被删后再清走 alreadyPurged，暂态库转 active 后永远没人清。 */
export class PurgeIncompleteTransientError extends Error {
  constructor(public readonly transientCount: number) {
    super(`${transientCount} 个 workspace 仍在 provisioning/provisioning_error 暂态，收尾中断`);
    this.name = "PurgeIncompleteTransientError";
  }
}

/** IdP 禁用尽力而为（老板终裁 2026-12-12）：purge 不再以「主体不能登录」为轮换语义——
 * 数据清干净后登录进去也没有任何工作区可进。禁用只在受限禁用路径（ma_hono #51：
 * 目标由本主体创建+开户测试标记+邮箱命中规则）可用时生效；存量无来源标记账号
 * 或任何失败一律跳过，返回 false 由调用方如实上报，绝不再阻塞清理。 */
export type IdpDisableReason =
  | "policy_rejected" | "upstream_unconfirmed" | "disable_not_configured"
  | "preserved" | "preserve_status_unavailable" | "not_test_kit_subject"
  | "purge_incomplete" | "cancellation_unconfirmed";

export type IdpDisableOutcome =
  | { idpDisabled: true }
  | { idpDisabled: false; idpDisableReason: IdpDisableReason };

export async function bestEffortDisableIdpUser(
  deps: Pick<TestSubjectReaperDeps, "disableIdpUser" | "log">,
  subject: string,
): Promise<IdpDisableOutcome> {
  if (!deps.disableIdpUser) return { idpDisabled: false, idpDisableReason: "disable_not_configured" };
  try {
    await deps.disableIdpUser(subject);
    return { idpDisabled: true };
  } catch (error) {
    (deps.log ?? defaultLog)("subject.idp_disable_skipped", {
      subject, errorName: error instanceof Error ? error.name : typeof error,
    });
    // Only a structured response can identify a rejected disable operation.
    // Other failures remain unconfirmed; never relay the upstream response body.
    const reason = error instanceof IdpAdminError && error.code === "idp-admin-not-configured"
      ? "disable_not_configured"
      : error instanceof IdpAdminError && error.code === "idp-admin-disable-failed" && error.status === 403
        ? "policy_rejected" : "upstream_unconfirmed";
    return { idpDisabled: false, idpDisableReason: reason };
  }
}

/** 只清已持久认领的一个业务库内的目标成员。返回值未知或读回仍有目标行都不算完成。 */
async function scrubWorkspaceUserRows(
  deps: Pick<TestSubjectReaperDeps, "workspaceDb" | "log">,
  dbName: string,
  subject: string,
  email: string | null,
): Promise<number> {
  if (!deps.workspaceDb) throw new Error("purge_member_database_unavailable");
  const log = deps.log ?? defaultLog;
  const predicate = `kind = "human" AND disabled_at = NONE
    AND (subject = $subject OR ($email != NONE AND subject = NONE AND string::lowercase(email) = $email))`;
  const params = { subject, email: email ?? undefined };
  const wsDb = await deps.workspaceDb(dbName);
  const inventory=await wsDb.query("RETURN (INFO FOR DB).tables;");
  const tables=Array.isArray(inventory)&&inventory.length===1?inventory[0]:undefined;
  if(!tables||typeof tables!=="object"||Array.isArray(tables)) throw new Error("purge_member_table_inventory_unavailable");
  // 尚未登录的合成成员可能根本没有 user 表。真实数据库目录证明不存在时属于零行，
  // 不能将普通的连接失败/查询拒绝或未知结果当作同一事实。
  if(!Object.hasOwn(tables,"user")) return 0;
  const updated = checkedRows(await wsDb.query(
    `UPDATE user SET disabled_at = time::now(), updated_at = time::now() WHERE ${predicate} RETURN AFTER;`, params));
  const remaining = checkedRows(await wsDb.query(`SELECT id FROM user WHERE ${predicate} LIMIT 1;`,params));
  if(remaining.length) throw new Error("purge_member_cleanup_unconfirmed");
  log("subject.workspace_user_rows_disabled", { rows: updated.length });
  return updated.length;
}

type PurgeTarget={ref:string;database:string};
type FailedInvitationEnrollment={key:string; actor:string; email:string; receiptRef:string; workspaceSlug:string};
type PurgeOptions = {skipIdpDisable?:boolean; preserveAudit?:{actor:string;domain:string}; failedInvite?:FailedInvitationEnrollment};
export type TestSubjectPurgeResult = {
  workspacesPurged:number; workspacesSkipped:number; userRowsScrubbed:number;
  markerReview?: WorkspaceMarkerReview;
  physicalDropAttempts?: number;
  skipReason?: WorkspacePurgeHold | "billing_hold" | "subject_retention" | "legacy_claim_unverified" | "competing_claim" | "receipt_unverified";
} & IdpDisableOutcome;
const lease="time::now() + 180s";
const claimed="purge_attempt=$attempt AND purge_in_progress=true AND expiry_claim=NONE";
function purgeManifest(value:unknown, limit=64):PurgeTarget[] {
  if (!Array.isArray(value)||value.length>limit) throw new Error("purge_manifest_unavailable");
  const list=value.map((entry:unknown)=>{
    const r=entry as Partial<PurgeTarget>|null;
    if (!r || typeof r.ref!=="string" || !r.ref.startsWith("workspace:")
        || typeof r.database!=="string" || !/^ws_[a-zA-Z0-9_]{1,120}$/u.test(r.database))
      throw new Error("purge_manifest_unavailable");
    return {ref:r.ref,database:r.database};
  });
  if(new Set(list.map(r=>r.ref)).size!==list.length||new Set(list.map(r=>r.database)).size!==list.length)
    throw new Error("purge_manifest_unavailable");
  return list.sort((a,b)=>a.ref.localeCompare(b.ref));
}

/** 拆库不是回执事务的一部分。持久清单保留到最后；拆除不全时不得落「已清理」。 */
export async function purgeTestSubject(deps:TestSubjectReaperDeps, subject:string,
  options:PurgeOptions={}):Promise<TestSubjectPurgeResult> {
  const log=deps.log??defaultLog, db=deps.systemDb;
  const skip=(reason:NonNullable<TestSubjectPurgeResult["skipReason"]>, workspaceCount=0,markerReview?:WorkspaceMarkerReview,workspacesPurged=0,physicalDropAttempts=0):TestSubjectPurgeResult=>{
    log("subject.purge_held",{reason,workspaceCount,...(markerReview??{}),...(markerReview?{physicalDropAttempts}:{})});
    return {workspacesPurged,workspacesSkipped:workspaceCount,idpDisabled:false,idpDisableReason:"purge_incomplete",userRowsScrubbed:0,skipReason:reason,...(markerReview?{markerReview,physicalDropAttempts}:{})};
  };
  const registeredRows=checkedRows(await db.query(
    `SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject WHERE subject=$subject LIMIT 2;`,{subject},
  ));
  const registered=registeredRows[0];
  const failed=options.failedInvite;
  if(!registered&&!failed) throw new Error("purge_subject_not_registered");
  const enrollment=registered?undefined:failed;
  const own:Record<string,unknown>=registered??{id:new StringRecordId("test_subject:purge_"+crypto.randomUUID().replaceAll("-","")),origin:"test-kit:"+enrollment!.actor,email:enrollment!.email};
  if(failed&&(own.origin!=="test-kit:"+failed.actor||own.email!==failed.email)) return skip("receipt_unverified");
  if(!deps.allowProtectedPurge&&isProtectedFixtureEmail(own.email,normalizeProtectedEmails(deps.protectedEmails)))
    throw new ProtectedFixtureError();
  if(own.expiry_claim!=null) return skip("competing_claim");
  const ownedRows=checkedRows(await db.query(markerInventorySql,{subject}));
  const owned=purgeManifest(ownedRows.map(r=>({ref:String(r.id),database:r.db_name})));
  const markerReview=reviewWorkspaceMarkers(ownedRows,registeredRows);
  // A managed failed invite with physical workspaces cannot enroll its own owner to
  // become eligible. The existing no-workspace cancellation path is left alone.
  if(needsWorkspaceMarkerReview(markerReview)) return skip("workspace_marker_unverified",owned.length,markerReview);
  if(own.purge_in_progress===true&&(own.purge_manifest==null||own.purge_member_manifest==null)) return skip("legacy_claim_unverified");
  const held:WorkspacePurgeHold[]=[];
  const workspaceSnapshot:ExpiredWorkspaceRow[]=[];
  const indexSnapshot:Record<string,unknown>[]=[];
  for(const target of owned){
    const {row,hold,members}=await inspectWorkspacePurge(deps,target.ref);
    if(!row||row.owner_subject!==subject||row.db_name!==target.database) throw new Error("purge_workspace_identity_changed");
    if(failed&&row.slug!==failed.workspaceSlug) return skip("receipt_unverified");
    if(hold) held.push(hold);
    else {workspaceSnapshot.push(row);indexSnapshot.push(...(members??[]));}
  }
  if(held.includes("workspace_marker_unverified")) {
    const current=await markerInventory(db,subject);
    return skip("workspace_marker_unverified",current.workspaces.length,current.review);
  }
  if(held.length) return skip(held[0]!,held.length);
  if(checkedRows(await db.query(`SELECT id FROM privacy_request WHERE exit_subject=$subject LIMIT 1;`,{subject})).length ||
     checkedRows(await db.query(`SELECT id FROM platform_operator WHERE subject=$subject AND kind!="agent" LIMIT 1;`,{subject})).length)
    return skip("subject_retention");
  const accounts=checkedRows(await db.query(`SELECT id FROM billing_account WHERE account_key=$personal LIMIT 2;`,{personal:"personal:"+subject}));
  if(accounts.length>1) return skip("billing_hold");
  const bids=accounts.map(x=>x.id);
  const billMembers="array::len((SELECT id FROM billing_account_member WHERE billing_account IN $bids AND (subject=NONE OR subject!=$subject) LIMIT 1))>0";
  if(bids.length&&checkedRows(await db.query(
    `SELECT id FROM billing_account_member WHERE billing_account IN $bids AND (subject=NONE OR subject!=$subject) LIMIT 1;`,{bids,subject},
  )).length) return skip("billing_hold");

  const kit=typeof own.origin==="string"&&own.origin.startsWith("test-kit:");
  const email=typeof own.email==="string"?own.email.trim().toLowerCase():undefined;
  const actor=kit ? String(own.origin).slice(9) : undefined;
  if(kit&&(!email||!actor)) return skip("receipt_unverified");
  const inviteKey=kit&&email ? testKitInviteKey(email) : undefined;
  const receiptSql="SELECT id, idp_user_id, operator_subject, email, status, test_kit_managed, workspace_slug, workspace_db, repair_workspace, test_kit_purged_at, test_kit_member_cleanup_at, test_kit_cancel_state FROM ops_invitation WHERE idempotency_key=$inviteKey LIMIT 2";
  const receipt=inviteKey ? checkedRows(await db.query(receiptSql,{inviteKey})) : [];
  if(receipt.length>1||receipt.some(x=>x.idp_user_id!==subject || x.operator_subject!==actor
      || typeof x.email!=="string" || x.email.toLowerCase()!==email || x.status==="processing"
      || x.test_kit_purged_at!=null || x.test_kit_member_cleanup_at!=null)) return skip("receipt_unverified");
  if(failed&&(failed.key!==inviteKey||receipt.length!==1||String(receipt[0]!.id)!==failed.receiptRef
      ||receipt[0]!.status!=="failed"||receipt[0]!.test_kit_managed!==true||receipt[0]!.workspace_slug!==failed.workspaceSlug
      ||receipt[0]!.repair_workspace!=null||receipt[0]!.test_kit_purged_at!=null||receipt[0]!.test_kit_cancel_state!=null))
    return skip("receipt_unverified");

  const prior=own.purge_manifest==null?[]:purgeManifest(own.purge_manifest);
  const joined=new Map(prior.map(x=>[x.ref,x]));
  for(const w of owned){
    const before=joined.get(w.ref);
    if(before&&before.database!==w.database) throw new Error("purge_workspace_identity_changed");
    joined.set(w.ref,w);
  }
  const plan=purgeManifest([...joined.values()]);
  const wids=plan.map(x=>new StringRecordId(x.ref)), names=plan.map(x=>x.database);
  const receiptDb=receipt[0]?.workspace_db;
  if(receiptDb!=null&&(typeof receiptDb!=="string"||!/^ws_[a-zA-Z0-9_]{1,120}$/u.test(receiptDb))) return skip("receipt_unverified");
  const untrackedDb=typeof receiptDb==="string"&&!names.includes(receiptDb)?receiptDb:undefined;
  const untrackedSql="(INFO FOR NS).databases[$untrackedDb]!=NONE OR array::len((SELECT id FROM user_workspace_index WHERE db_name=$untrackedDb LIMIT 1))>0";
  if(untrackedDb) {
    const missing=await db.query(`RETURN NOT (${untrackedSql});`,{untrackedDb});
    if(!Array.isArray(missing)||missing[0]!==true) return skip("receipt_unverified");
  }
  const memberWhere = `subject=$subject OR ($kit AND $email!=NONE AND subject=NONE AND email!=NONE
       AND string::lowercase(email)=$email AND workspace.test_expires_at!=NONE)`;
  const memberSelect = `SELECT id, workspace, db_name, subject, email FROM user_workspace_index
    WHERE (${memberWhere}) LIMIT 501`;
  const scopeParams={subject,kit,email};
  const memberIndexes=checkedRows(await db.query(memberSelect,scopeParams));
  if(memberIndexes.length>500) return skip("receipt_unverified");
  const memberTargets: PurgeTarget[]=[];
  const externalIndexes: Record<string,unknown>[]=[];
  for(const index of memberIndexes){
    const ref=String(index.workspace);
    const ownedTarget=plan.find(x=>x.ref===ref);
    if(ownedTarget){
      if(index.db_name!==ownedTarget.database) return skip("receipt_unverified");
      continue;
    }
    if(typeof index.db_name!=="string" || names.includes(index.db_name)) return skip("receipt_unverified");
    externalIndexes.push(index);
    if(!memberTargets.some(x=>x.ref===ref&&x.database===index.db_name)) memberTargets.push({ref,database:index.db_name});
  }
  const currentMembers=purgeManifest(memberTargets,500);
  // 已认领的成员清单不随索引删减、过期或第二次请求扩大。
  const memberPlan=own.purge_member_manifest==null ? currentMembers : purgeManifest(own.purge_member_manifest,500);
  if(memberPlan.some(x=>plan.some(w=>w.ref===x.ref||w.database===x.database))
      ||currentMembers.some(x=>!memberPlan.some(p=>p.ref===x.ref&&p.database===x.database))) return skip("receipt_unverified");
  const memberWids=memberPlan.map(x=>new StringRecordId(x.ref));
  const memberNames=memberPlan.map(x=>x.database);
  async function checkMemberTarget(target:PurgeTarget):Promise<boolean> {
    const wid=new StringRecordId(target.ref), database=target.database;
    const found=checkedRows(await db.query(`SELECT id,db_name FROM workspace WHERE id=$wid OR db_name=$database LIMIT 2;`,{wid,database}));
    const exists=await db.query("RETURN (INFO FOR NS).databases[$database]!=NONE;",{database});
    if(!Array.isArray(exists)||exists.length!==1||typeof exists[0]!=="boolean") throw new Error("purge_member_database_unavailable");
    // 原目标已确实不存在时无需再开库。不能凭失去登记但库仍存在猜测归属。
    if(!found.length&&!exists[0]) return false;
    if(found.length!==1||String(found[0]!.id)!==target.ref||found[0]!.db_name!==database||!exists[0])
      throw new Error("purge_member_workspace_changed");
    return true;
  }
  const memberWorkspaceSnapshot=checkedRows(await db.query(
    "SELECT id,db_name FROM workspace WHERE id IN $memberWids OR db_name IN $memberNames;",
    {memberWids,memberNames}));
  for(const t of memberPlan){
    const present=await checkMemberTarget(t);
    if(present!==memberWorkspaceSnapshot.some(x=>String(x.id)===t.ref&&x.db_name===t.database)) return skip("receipt_unverified");
    if(!present&&currentMembers.some(x=>x.ref===t.ref)) return skip("receipt_unverified");
  }

  const params={
    subject, rid:own.id, attempt:crypto.randomUUID(), origin:own.origin??undefined,
    oldMemberPlan:own.purge_member_manifest??undefined,memberPlan,memberWids,memberNames,memberIndexes,externalIndexes,memberWorkspaceSnapshot,
    old:own.purge_manifest??undefined, oldOwned:owned.map(x=>new StringRecordId(x.ref)),
    plan, wids, names, bids, workspaceSnapshot,indexSnapshot, personal:"personal:"+subject,
    email, kit, actor, inviteKey, receipt, untrackedDb, enroll:enrollment!==undefined, ...(options.preserveAudit?
      {preserveActor:options.preserveAudit.actor,domain:options.preserveAudit.domain}:{}),
  };
  // 同一事务比较原始范围和登记；保全审计也必须在全量预检通过后写。
  try { await retryAtomicConflict(()=>db.query(`BEGIN;
    LET $owned=(SELECT VALUE id FROM workspace WHERE owner_subject=$subject LIMIT 65);
    IF array::len(array::difference($owned,$oldOwned))!=0 { THROW 'purge_workspace_set_changed'; };
    LET $current=(SELECT id, slug, db_name, owner_subject, test_origin, test_expires_at, status, hosted_retention_hold FROM workspace WHERE id IN $oldOwned);
    IF array::len($oldOwned)>0 {
      IF array::len((SELECT id FROM test_subject WHERE id=$rid AND subject=$subject AND origin=$origin LIMIT 2))!=1 OR
        $origin=NONE OR string::trim($origin ?? '')='' OR
        array::len((SELECT id FROM workspace WHERE owner_subject=$subject AND (${workspaceMarkerUnverifiedSql}) LIMIT 1))>0
        { THROW 'purge_workspace_marker_changed'; };
    };
    LET $indexes=(SELECT id, subject, email, idp_user_id, role FROM user_workspace_index WHERE workspace IN $oldOwned);
    IF array::len(array::difference($current,$workspaceSnapshot))!=0 OR array::len(array::difference($workspaceSnapshot,$current))!=0 OR array::len(array::difference($indexes,$indexSnapshot))!=0
      { THROW 'purge_preflight_changed'; };
    LET $currentMembers=(${memberSelect});
    LET $currentMemberWorkspaces=(SELECT id,db_name FROM workspace WHERE id IN $memberWids OR db_name IN $memberNames);
    IF array::len(array::difference($currentMembers,$memberIndexes))!=0
      OR array::len(array::difference($memberIndexes,$currentMembers))!=0
      OR array::len(array::difference($currentMemberWorkspaces,$memberWorkspaceSnapshot))!=0
      OR array::len(array::difference($memberWorkspaceSnapshot,$currentMemberWorkspaces))!=0
      { THROW 'purge_member_scope_changed'; };
    IF ${billMembers} OR array::len((SELECT id FROM privacy_request WHERE exit_subject=$subject OR exit_workspace IN $oldOwned LIMIT 1))>0
      OR array::len((SELECT id FROM platform_operator WHERE subject=$subject AND kind!="agent" LIMIT 1))>0
      { THROW 'purge_preflight_changed'; };
    IF $kit {
      LET $currentReceipt=(${receiptSql});
      IF array::len(array::difference($currentReceipt,$receipt))!=0 { THROW 'purge_receipt_changed'; };
    };
    IF $untrackedDb!=NONE AND (${untrackedSql}) { THROW 'purge_receipt_database_untracked'; };
    IF $enroll {
      IF array::len((SELECT id FROM test_subject WHERE subject=$subject LIMIT 1))!=0 { THROW 'purge_competing_claim'; };
      CREATE $rid CONTENT {subject:$subject,email:$email,origin:$origin,expires_at:time::now()} RETURN NONE;
    };
    LET $got=(UPDATE $rid SET purge_in_progress=true,purge_manifest=$plan,purge_member_manifest=$memberPlan,purge_attempt=$attempt,
      purge_attempt_until=${lease},purge_step="workspace_purge",purge_error=NONE,purge_updated_at=time::now()
      WHERE subject=$subject AND origin=$origin AND purge_manifest=$old AND purge_member_manifest=$oldMemberPlan AND expiry_claim=NONE
        AND (purge_attempt=NONE OR purge_attempt_until<=time::now()) RETURN id);
    IF array::len($got)!=1 { THROW 'purge_competing_claim'; };
    ${options.preserveAudit ? "INSERT IGNORE INTO test_subject_purge_audit { subject:$subject, actor_subject:$preserveActor, action:'idp_user_preserved', email_domain:$domain, idempotency_key:string::concat('purge-preserve-idp:', $subject) };" : ""}
    COMMIT;`,params)); } catch(error) {
    const current=await markerInventory(db,subject).catch(()=>null);
    if(current&&needsWorkspaceMarkerReview(current.review)) return skip("workspace_marker_unverified",current.workspaces.length,current.review);
    throw error;
  }
  let step:TestSubjectPurgeStep="workspace_purge";
  async function extend() {
    const result=checkedRows(await db.query(
      `UPDATE $rid SET purge_attempt_until=${lease},purge_step=$step,purge_updated_at=time::now()
        WHERE ${claimed} AND purge_attempt_until>time::now() RETURN id;`,{...params,step}));
    if(result.length!==1) throw new Error("purge_competing_claim");
  }
  let workspacesPurged=0,physicalDropAttempts=0;
  try {
    for(const w of owned){
      await requireMarkerInventory(db,subject);
      await extend();
      const outcome=await purgeTestWorkspace({...deps,dropDatabase:async name=>{
        await extend();
        const current=await inspectWorkspacePurge(deps,w.ref);
        if(name!==w.database || current.hold || current.row?.db_name!==name || current.row.owner_subject!==subject)
          throw new Error("purge_workspace_held_after_claim");
        await requireMarkerInventory(db,subject);
        physicalDropAttempts++;
        await deps.dropDatabase(name);
      }},w.ref,{database:w.database,owner:subject});
      if(outcome==="transient") throw new PurgeIncompleteTransientError(1);
      if(outcome!=="purged") {await requireMarkerInventory(db,subject);throw new Error("purge_workspace_held_after_claim");}
      workspacesPurged++;
    }
    step="subject_purge";
    const late=checkedRows(await db.query(`SELECT status FROM workspace WHERE owner_subject=$subject LIMIT 65;`,{subject}));
    if(late.length) {
      const transient=late.filter(x=>x.status==="provisioning"||x.status==="provisioning_error").length;
      if(transient) throw new PurgeIncompleteTransientError(transient);
      throw new Error("purge_workspace_set_changed");
    }
    await extend();
    // 每个目标仍匹配持久登记时才打开该库；已不存在的目标也有物理目录证据，
    // 不用当前索引猜测原目标、更不全库补扫。
    let userRowsScrubbed=0;
    const verifiedMemberWorkspaces: Record<string,unknown>[]=[];
    const verifiedMissingNames: string[]=[];
    for(const target of memberPlan){
      await extend();
      if(await checkMemberTarget(target)){
        userRowsScrubbed+=await scrubWorkspaceUserRows(deps,target.database,subject,params.email??null);
        if(!await checkMemberTarget(target)) throw new Error("purge_member_workspace_changed");
        verifiedMemberWorkspaces.push({id:new StringRecordId(target.ref),db_name:target.database});
      }else verifiedMissingNames.push(target.database);
    }
    await extend();

    await retryAtomicConflict(()=>db.query(`BEGIN;
      IF array::len((SELECT id FROM test_subject WHERE id=$rid AND ${claimed} AND purge_attempt_until>time::now() LIMIT 1))!=1
        { THROW 'purge_competing_claim'; };
      IF array::len((SELECT id FROM workspace WHERE owner_subject=$subject OR id IN $wids LIMIT 1))>0
        { THROW 'purge_workspace_still_present'; };
      LET $catalog=(INFO FOR NS).databases;
      FOR $database IN $names { IF $catalog[$database]!=NONE { THROW 'purge_database_still_present'; }; };
      IF $untrackedDb!=NONE AND (${untrackedSql}) { THROW 'purge_receipt_database_untracked'; };
      IF array::len((SELECT id FROM user_workspace_index WHERE workspace IN $wids OR db_name IN $names LIMIT 1))>0
        { THROW 'purge_workspace_index_still_present'; };
      LET $remainingMemberIndexes=(SELECT id,workspace,db_name,subject,email FROM user_workspace_index WHERE (${memberWhere}) LIMIT 501);
      FOR $link IN $remainingMemberIndexes { IF $link NOT IN $externalIndexes { THROW 'purge_member_scope_changed'; }; };
      LET $finalMemberWorkspaces=(SELECT id,db_name FROM workspace WHERE id IN $memberWids OR db_name IN $memberNames);
      IF array::len(array::difference($finalMemberWorkspaces,$verifiedMemberWorkspaces))!=0
        OR array::len(array::difference($verifiedMemberWorkspaces,$finalMemberWorkspaces))!=0
        { THROW 'purge_member_workspace_changed'; };
      FOR $database IN $verifiedMissingNames { IF $catalog[$database]!=NONE { THROW 'purge_member_database_changed'; }; };
      IF ${billMembers} OR array::len((SELECT id FROM billing_account WHERE account_key=$personal AND id NOT IN $bids LIMIT 1))>0
        { THROW 'purge_billing_changed'; };
      IF array::len((SELECT id FROM privacy_request WHERE exit_subject=$subject OR exit_workspace IN $wids LIMIT 1))>0
        OR array::len((SELECT id FROM platform_operator WHERE subject=$subject AND kind!="agent" LIMIT 1))>0
        { THROW 'purge_retention_changed'; };
      DELETE platform_operator_capability WHERE operator IN (SELECT VALUE id FROM platform_operator WHERE subject=$subject);
      DELETE platform_operator WHERE subject=$subject;
      DELETE user_workspace_index WHERE subject=$subject OR
        ($kit AND $email!=NONE AND subject=NONE AND email!=NONE AND string::lowercase(email)=$email AND workspace.test_expires_at!=NONE);
      IF array::len((SELECT id FROM user_workspace_index WHERE subject=$subject OR workspace IN $wids OR db_name IN $names OR
          ($kit AND $email!=NONE AND subject=NONE AND email!=NONE AND string::lowercase(email)=$email AND workspace.test_expires_at!=NONE) LIMIT 1))>0
        { THROW 'purge_subject_index_still_present'; };
      LET $trialSubject = $subject;
      ${purgeTestKitTrial}
      DELETE quota_subscription_item WHERE subscription IN (SELECT VALUE id FROM quota_subscription WHERE billing_account IN $bids);
      DELETE quota_subscription WHERE billing_account IN $bids;
      DELETE billing_account_member WHERE billing_account IN $bids;
      DELETE billing_account WHERE id IN $bids AND account_key=$personal;
      IF $kit AND $email!=NONE {
        LET $currentReceipt=(${receiptSql});
        IF array::len(array::difference($currentReceipt,$receipt))!=0 { THROW 'purge_receipt_changed'; };
        LET $marked=(UPDATE ops_invitation SET test_kit_member_cleanup_at=time::now(),
          test_kit_purged_at=IF test_kit_managed=NONE OR test_kit_managed=false OR status='completed' THEN time::now() ELSE NONE END
          WHERE idempotency_key=$inviteKey AND idp_user_id=$subject AND operator_subject=$actor
            AND string::lowercase(email)=$email AND test_kit_purged_at=NONE RETURN AFTER);
        IF array::len($marked)!=array::len($receipt) { THROW 'purge_receipt_changed'; };
      };
      LET $removed=(DELETE $rid WHERE ${claimed} RETURN BEFORE);
      IF array::len($removed)!=1 { THROW 'purge_subject_not_removed'; };
      COMMIT;`,{...params,verifiedMemberWorkspaces,verifiedMissingNames}));

    log("subject.purged",{workspaceCount:workspacesPurged});
    const preserveReason = options.skipIdpDisable ? "preserved" : await db.query(
      `SELECT id FROM test_subject_purge_audit WHERE subject=$subject AND action='idp_user_preserved' LIMIT 1;`,{subject},
    ).then(r=>checkedRows(r).length>0 ? "preserved" as const : null).catch(()=>"preserve_status_unavailable" as const);
    const idpOutcome: IdpDisableOutcome = preserveReason
      ? {idpDisabled:false,idpDisableReason:preserveReason}
      : params.kit ? await bestEffortDisableIdpUser(deps,subject)
        : {idpDisabled:false,idpDisableReason:"not_test_kit_subject"};
    return {workspacesPurged,workspacesSkipped:0,...idpOutcome,userRowsScrubbed};
  } catch(error) {
    await db.query(`UPDATE $rid SET purge_step=$step,purge_error=$reason,purge_updated_at=time::now(),
      purge_attempt=NONE,purge_attempt_until=NONE WHERE ${claimed};`,
      {...params,step,reason:purgeFailureReason(error)}).catch(()=>{});
    if(error instanceof WorkspaceMarkerReviewError) return skip("workspace_marker_unverified",error.count,error.review,workspacesPurged,physicalDropAttempts);
    const current=await markerInventory(db,subject).catch(()=>null);
    if(current&&needsWorkspaceMarkerReview(current.review)) return skip("workspace_marker_unverified",current.workspaces.length,current.review,workspacesPurged,physicalDropAttempts);
    throw error;
  }
}


const failedInvitationCleanups = new Map<string, Promise<boolean>>();
const CANCEL_MAX_ATTEMPTS = 6;
const CANCEL_CLAIM_MS = 120_000;
const CANCEL_MAX_DELAY_MS = 15 * 60_000;
const CANCEL_DUE = `test_kit_cancel_state = NONE
  AND (test_kit_cancel_next_attempt_at = NONE OR test_kit_cancel_next_attempt_at <= $now)`;
const CANCEL_FENCE = `status = "failed" AND test_kit_managed = true AND test_kit_purged_at = NONE
  AND repair_workspace = NONE AND test_kit_cancel_state = NONE`;
const LEGACY_INVITE_RESERVATION = `execution = NONE AND execution_until = NONE AND idp_user_id != NONE
  AND array::len((SELECT VALUE id FROM workspace
    WHERE slug = $parent.workspace_slug AND owner_subject = $parent.idp_user_id
      AND status INSIDE ["provisioning", "provisioning_error"] AND provisioning_operation = NONE LIMIT 1)) > 0`;
const STALE_TEST_KIT_EXECUTION = `(execution_until = NONE OR execution_until <= time::now())
  AND ((processing_since ?? created_at) < $stale OR (repair_workspace != NONE AND execution_until != NONE))`;
const KEEP_INVITE_FOR_REPAIR = `repair_workspace != NONE OR (${LEGACY_INVITE_RESERVATION})`;

/** 失败行本身是持久清理队列，不依赖调用方再次轮询。 */
export function purgeFailedTestKitInvitation(deps: TestSubjectReaperDeps, key: string, onDefer?: (reason: string) => void): Promise<boolean> {
  const existing = failedInvitationCleanups.get(key);
  if (existing) return existing;
  const cleanup = purgeFailedTestKitInvitationOnce(deps, key, onDefer).finally(() => failedInvitationCleanups.delete(key));
  failedInvitationCleanups.set(key, cleanup);
  return cleanup;
}

async function purgeFailedTestKitInvitationOnce(deps: TestSubjectReaperDeps, key: string, onDefer?: (reason: string) => void): Promise<boolean> {
  const defer = (reason: string): false => {
    onDefer?.(reason);
    return false;
  };
  const db: Queryable = { query: (sql, params) => retryAtomicConflict(() => deps.systemDb.query(sql, params)) };
  const repaired = firstArray(await db.query(
    `UPDATE ops_invitation SET error_code = $repair
     WHERE idempotency_key = $key AND test_kit_managed = true AND test_kit_purged_at = NONE
       AND status = "failed" AND error_code = "invite-interrupted" AND (${LEGACY_INVITE_RESERVATION})
     RETURN AFTER;`,
    { key, repair: INVITE_PROVISIONING_REPAIR },
  ));
  if (repaired.length) return defer("awaiting_repair");
  const [row] = firstArray(await db.query(
    `SELECT id, record::id(id) AS record_key, operator_subject, email, idp_user_id, workspace_slug, workspace_db, test_kit_purged_at, test_kit_member_cleanup_at, test_kit_cancellation_token,
       test_kit_cancel_state, test_kit_cancel_attempt_count, provisioning_recovery_failed,
       (${CANCEL_DUE}) AS cancel_due
     FROM ops_invitation WHERE idempotency_key = $key AND test_kit_managed = true AND status = "failed"
       AND repair_workspace = NONE
       AND (error_code = NONE OR error_code NOT IN [$repair, $conflict]) LIMIT 1;`,
    { key, now: cancelClock(deps), repair: INVITE_PROVISIONING_REPAIR, conflict: INVITE_PROVISIONING_CONFLICT },
  ));
  if (!row) return defer("no_eligible_row");
  if (row.test_kit_purged_at) return row.test_kit_member_cleanup_at!=null || defer("receipt_unverified");
  if (!deps.allowProtectedPurge && isProtectedFixtureEmail(row.email, normalizeProtectedEmails(deps.protectedEmails))) {
    return defer("protected_fixture");
  }
  if (row.test_kit_cancel_state === "failed" || !row.cancel_due) return false;
  if (!deps.cancelIdpProvision || typeof row.test_kit_cancellation_token !== "string") return defer("missing_cancellation_token");
  const subject=typeof row.idp_user_id==="string"?row.idp_user_id:undefined;
  if (subject && row.test_kit_member_cleanup_at==null) {
    const workspaces = firstArray(await db.query(
      `SELECT id, slug, provisioning_operation FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    ));
    if (workspaces.some((workspace) => workspace.slug !== row.workspace_slug)) return defer("foreign_workspace_present");
    if (row.provisioning_recovery_failed && workspaces.some((workspace) => workspace.provisioning_operation !== `ops_invitation:${String(row.record_key)}`)) {
      return defer("foreign_workspace_present");
    }

    if(typeof row.operator_subject!=="string"||typeof row.email!=="string"||typeof row.workspace_slug!=="string") return defer("receipt_unverified");
    try {
      // 需要补登记时，登记与全量重验和 purge 认领在同一事务；遇阻不补登记、不取消 IdP。
      const r=await purgeTestSubject({...deps,systemDb:db},subject,{skipIdpDisable:true,failedInvite:{
        key,actor:row.operator_subject,email:row.email,receiptRef:String(row.id),workspaceSlug:row.workspace_slug,
      }});
      if(r.skipReason) return defer(r.skipReason);
    } catch (error) {
      if (error instanceof PurgeIncompleteTransientError) return false;
      throw error;
    }
  }
  // 已有核对标记代表本地成员处理结束，不重新招生/扩大清理范围。
  // 尚无 IdP subject 的失败开通，仅在确实没有登记的本工作区或邮箱待加入记录时继续。
  const email=typeof row.email==="string"?row.email.toLowerCase():undefined;
  if(!email||typeof row.workspace_slug!=="string") return defer("receipt_unverified");
  const localEvidence={subject,email,slug:row.workspace_slug,workspaceDb:row.workspace_db??undefined};
  const localScopeGuard=`(SELECT id FROM workspace WHERE ($subject!=NONE AND owner_subject=$subject)
    OR slug=$slug OR ($workspaceDb!=NONE AND db_name=$workspaceDb) LIMIT 1)`;
  const localMemberGuard=`(SELECT id FROM user_workspace_index WHERE ($subject!=NONE AND subject=$subject)
    OR (subject=NONE AND email!=NONE AND string::lowercase(email)=$email AND workspace.test_expires_at!=NONE) LIMIT 1)`;
  const localRegistrationGuard=`(SELECT id FROM test_subject WHERE $subject!=NONE AND subject=$subject LIMIT 1)`;
  if(checkedRows(await db.query(localScopeGuard.slice(1,-1),localEvidence)).length||
      checkedRows(await db.query(localMemberGuard.slice(1,-1),localEvidence)).length||
      checkedRows(await db.query(localRegistrationGuard.slice(1,-1),localEvidence)).length) return defer("receipt_unverified");
  if(!subject&&typeof row.workspace_db==="string"){
    const check=await db.query("RETURN (INFO FOR NS).databases[$workspaceDb]=NONE;",localEvidence);
    if(!Array.isArray(check)||check[0]!==true) return defer("receipt_unverified");
  }
  const id = new StringRecordId(String(row.id));
  const previous = Number(row.test_kit_cancel_attempt_count ?? 0);
  const attempt = previous + 1;
  let state: "cancelled" | "disabled" | "failed" | undefined;
  let error: string | undefined;
  let next: DateTime | undefined;
  const now = cancelClock(deps);
  if (previous >= CANCEL_MAX_ATTEMPTS) {
    state = "failed";
    error = "cancel-attempt-limit";
  } else {
    // 先消耗一次尝试并落库占用时间：进程重启、状态轮询和桥接 origin 同样受栅栏约束。
    const claimed = firstArray(await db.query(
      `UPDATE $id SET test_kit_cancel_attempt_count = $attempt, test_kit_cancel_next_attempt_at = $until
       WHERE ${CANCEL_FENCE} AND ${CANCEL_DUE}
         AND (test_kit_cancel_attempt_count ?? 0) = $previous RETURN id;`,
      { id, previous, attempt, now, until: cancelClock(deps, CANCEL_CLAIM_MS) },
    ));
    if (!claimed.length) return false;
    const expected = typeof row.idp_user_id === "string" && typeof row.email === "string"
      ? { id: row.idp_user_id, email: row.email } : undefined;
    try {
      const result = await deps.cancelIdpProvision(row.test_kit_cancellation_token, expected);
      state = result === "disabled" ? "disabled" : "cancelled";
      if (state === "disabled") error = "cancel-http-409";
    } catch (cause) {
      const status = cause instanceof IdpAdminError ? cause.status : undefined;
      const retryable = !(cause instanceof IdpAdminError) || status === 429 || (status !== undefined && status >= 500);
      error = status !== undefined ? `cancel-http-${status}` : retryable ? "cancel-transport" : "cancel-configuration";
      if (retryable && attempt < CANCEL_MAX_ATTEMPTS) {
        next = cancelClock(deps, Math.min(CANCEL_CLAIM_MS * 2 ** (attempt - 1), CANCEL_MAX_DELAY_MS));
      } else {
        state = "failed";
      }
    }
  }
  const cleaned = state === "cancelled" || state === "disabled";
  const finished = firstArray(await db.query(
    `UPDATE $id SET test_kit_cancel_state = $state, test_kit_cancel_error = $error, test_kit_cancel_next_attempt_at = $next,
       test_kit_purged_at = IF $cleaned THEN time::now() ELSE NONE END,
       test_kit_member_cleanup_at = IF $cleaned THEN (test_kit_member_cleanup_at ?? time::now()) ELSE test_kit_member_cleanup_at END,
       test_kit_cancellation_token = IF $cleaned THEN NONE ELSE test_kit_cancellation_token END
     WHERE ${CANCEL_FENCE} AND test_kit_cancel_attempt_count = $attempt${previous >= CANCEL_MAX_ATTEMPTS ? ` AND ${CANCEL_DUE}` : ""}
       AND (!$cleaned OR (($subject=NONE OR test_kit_member_cleanup_at!=NONE)
           AND array::len(${localScopeGuard})=0 AND array::len(${localMemberGuard})=0 AND array::len(${localRegistrationGuard})=0))
     RETURN id;`,
    { id, state, error, next, cleaned, now, attempt: Math.min(attempt, CANCEL_MAX_ATTEMPTS),...localEvidence },
  ));
  if (finished.length && state === "failed") (deps.log ?? defaultLog)("test_kit.cancel_terminal", { id: String(row.id), error });
  return finished.length > 0 && cleaned;
}

function cancelClock(deps: TestSubjectReaperDeps, delayMs = 0): DateTime {
  return new DateTime(new Date((deps.now?.() ?? new Date()).getTime() + delayMs));
}

// 每分钟的失败开通清理心跳里，同一批卡住行每轮重复打 deferred 是纯噪声
// （生产实证 140 行/天，几乎全是同一少量行重复）；改为只在集合变化时打一行，
// 并带上每行的卡住原因——持续卡住这一信号本身不丢。
let lastDeferredCleanupKeys: string | undefined;

export async function runFailedTestKitInvitationReaper(deps: TestSubjectReaperDeps): Promise<void> {
  const log = deps.log ?? defaultLog;
  const deferredRows: { key: string; reason: string }[] = [];
  const stale = new DateTime(new Date((deps.now?.() ?? new Date()).getTime() - TEST_KIT_STALE_MS));
  const query: Queryable["query"] = (sql, params) => retryAtomicConflict(() => deps.systemDb.query(sql, params));
  const protectedEmails = [...normalizeProtectedEmails(deps.protectedEmails)];
  const pending = firstArray(await query(
    `SELECT id, idempotency_key, status, error_code, workspace_slug FROM ops_invitation
     WHERE test_kit_managed = true AND test_kit_purged_at = NONE
       AND (email = NONE OR string::lowercase(email) NOT IN $protectedEmails)
       AND ((status = "failed" AND repair_workspace = NONE AND ${CANCEL_DUE}
           AND (error_code = NONE OR (error_code != $repair AND (error_code != $conflict OR completed_at < $stale))))
         OR (status = "processing" AND provisioning_recovery_input = NONE AND ${STALE_TEST_KIT_EXECUTION}));`,
    { stale, now: cancelClock(deps), conflict: INVITE_PROVISIONING_CONFLICT, repair: INVITE_PROVISIONING_REPAIR, protectedEmails },
  ));
  for (const row of pending) {
    try {
      const key = String(row.idempotency_key);
      if (row.status === "processing") {
        // 开通与清理共用单个 origin 进程；不能清理仍在执行的慢请求。
        if (runningTestKitProvisions.has(key)) continue;
        const updated = firstArray(await query(
          `UPDATE $id SET status = "failed", completed_at = time::now(),
            error_code = IF ${KEEP_INVITE_FOR_REPAIR} THEN $repair ELSE "invite-interrupted" END,
            activation_url = IF ${KEEP_INVITE_FOR_REPAIR} THEN activation_url ELSE NONE END
           WHERE status = "processing" AND provisioning_recovery_input = NONE AND ${STALE_TEST_KIT_EXECUTION}
           RETURN AFTER;`,
          { id: new StringRecordId(String(row.id)), stale, repair: INVITE_PROVISIONING_REPAIR },
        ));
        if (!updated.length || updated[0]?.error_code === INVITE_PROVISIONING_REPAIR) continue;
      } else if (row.error_code === INVITE_PROVISIONING_CONFLICT) {
        const updated = firstArray(await query(
          `UPDATE $id SET error_code = "invite-interrupted", activation_url = NONE
           WHERE status = "failed" AND error_code = $conflict AND completed_at < $stale
             AND repair_workspace = NONE
             AND workspace_slug NOT IN (SELECT VALUE slug FROM workspace WHERE provisioning_operation != NONE
               AND status INSIDE ["provisioning", "provisioning_error"])
           RETURN AFTER;`,
          { id: new StringRecordId(String(row.id)), conflict: INVITE_PROVISIONING_CONFLICT, stale },
        ));
        if (!updated.length) continue;
      }
      const cleaned = await purgeFailedTestKitInvitation(deps, key, (reason) => {
        deferredRows.push({ key, reason });
      });
      const deferred = deferredRows.find((row) => row.key === key)?.reason;
      if (!cleaned && (deferred === "foreign_workspace_present" || deferred === "test_subject_mismatch" || deferred === "missing_cancellation_token")) {
        const blocked = firstArray(await query(
          `UPDATE $id SET provisioning_recovery_blocked = $reason WHERE status = "failed"
             AND provisioning_recovery_failed = true AND test_kit_purged_at = NONE AND provisioning_recovery_blocked = NONE
             RETURN AFTER;`,
          { id: new StringRecordId(String(row.id)), reason: deferred },
        ));
        if (blocked.length > 0) {
          await (deps.alert ?? sendCompanyOpsAlert)({
            key: `test-kit:manual-compensation:${String(row.id)}`,
            severity: "warning",
            title: "测试物料开通补偿受阻，需运营人工处理",
            detail: { slug: String(row.workspace_slug), result: deferred },
          }).catch(() => {});
        }
      }
      // 未带原因回调的 false（老路径兜底）也按 unknown 归集。
      if (!cleaned && !deferredRows.some((row) => row.key === key)) {
        deferredRows.push({ key, reason: "unknown" });
      }
    } catch (error) {
      log("test_kit.cleanup_failed", { errorClass: error instanceof Error ? error.constructor.name : "NonError" });
    }
  }
  const signature = deferredRows.map((row) => `${row.key}:${row.reason}`).sort().join(",");
  if (deferredRows.length > 0 && signature !== lastDeferredCleanupKeys) {
    log("test_kit.cleanup_deferred", {
      count: deferredRows.length,
      rows: deferredRows.slice(0, 5),
    });
  }
  if (deferredRows.length === 0 && lastDeferredCleanupKeys !== undefined) {
    log("test_kit.cleanup_resolved", {});
  }
  lastDeferredCleanupKeys = deferredRows.length > 0 ? signature : undefined;
}

/** 一轮清理：到期 test_subject → 到期 workspace（主体循环优先：联合到期时主体行与库同轮清完，
 * 不会因共享栅栏被 workspace 循环先认领而把主体行推到下一轮）。返回处理统计。 */
export async function runTestSubjectReaper(
  deps: TestSubjectReaperDeps,
): Promise<{ expiredWorkspaces: number; expiredSubjects: number }> {
  const log = deps.log ?? defaultLog;
  const now = deps.now?.() ?? new Date();
  const nowParam = new DateTime(now);

  // 老板终裁（2026-12-11）：自动 TTL 不再做任何破坏性动作（不停用、不打标、不删库）。
  // 到期只发一条 ops_alert 列出到期主体与库，由人手动 test_kit_purge。
  // 竞态问题随之消解——没有自动破坏就不需要租约/代际/门禁。
  const protectedEmails = [...normalizeProtectedEmails(deps.protectedEmails)];
  const expiredWorkspaces = firstArray(await deps.systemDb.query(
    `SELECT id, slug, owner_subject FROM workspace
     WHERE test_expires_at != NONE AND test_expires_at <= $now
     AND owner_subject NOT IN (SELECT VALUE idp_user_id FROM ops_invitation
       WHERE test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE AND idp_user_id != NONE)
     AND owner_subject NOT IN (SELECT VALUE subject FROM test_subject
       WHERE email != NONE AND string::lowercase(email) IN $protectedEmails)
     LIMIT 200;`,
    { now: nowParam, protectedEmails },
  ));
  const expiredSubjects = firstArray(await deps.systemDb.query(
    `SELECT subject, purge_in_progress, purge_step, purge_error FROM test_subject WHERE expires_at <= $now
     AND (email = NONE OR string::lowercase(email) NOT IN $protectedEmails)
     AND subject NOT IN (SELECT VALUE idp_user_id FROM ops_invitation
       WHERE test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE AND idp_user_id != NONE)
     LIMIT 200;`,
    { now: nowParam, protectedEmails },
  ));
  const stuckSubjects = firstArray(await deps.systemDb.query(
    `SELECT subject, purge_step, purge_error FROM test_subject WHERE purge_in_progress = true LIMIT 200;`,
  ));
  if (expiredSubjects.length === 0 && expiredWorkspaces.length === 0 && stuckSubjects.length === 0) {
    return { expiredWorkspaces: 0, expiredSubjects: 0 };
  }
  const alert = deps.alert ?? sendCompanyOpsAlert;
  const shortSubject = (value: unknown) => String(value).slice(0, 8);
  const purgeState = (row: Record<string, unknown>) => `purge卡于${String(row.purge_step ?? "unknown")}${typeof row.purge_error === "string" ? `:${row.purge_error}` : ""}`;
  const expiredSubjectIds = new Set(expiredSubjects.map((row) => String(row.subject)));
  const stuckOnly = stuckSubjects.filter((row) => !expiredSubjectIds.has(String(row.subject)));
  log("ttl.expired_listing", { subjects: expiredSubjects.length, workspaces: expiredWorkspaces.length, stuckPurges: stuckOnly.length });
  const subjectList = expiredSubjects.map((row) => String(row.subject)).slice(0, 40).join(", ");
  const stuckList = stuckOnly.map((row) => String(row.subject)).slice(0, 40).join(", ");
  const workspaceList = expiredWorkspaces.map((row) => `${String(row.slug)}(${String(row.owner_subject)})`).slice(0, 40).join(", ");
  const subjectItems = expiredSubjects.map((row) => {
    const state = row.purge_in_progress === true ? purgeState(row) : "待人工purge";
    return `${shortSubject(row.subject)} ${state}`;
  });
  const stuckItems = stuckOnly.map((row) => `${shortSubject(row.subject)} ${purgeState(row)}`);
  const workspaceItems = expiredWorkspaces.map((row) => `${String(row.slug)} owner:${shortSubject(row.owner_subject)}`);
  const items = [...stuckItems, ...subjectItems, ...workspaceItems];
  const shown = items.slice(0, 3).join("；");
  const remainder = items.length > 3 ? `；另 ${items.length - 3} 项见运营台` : "";
  await alert({
    key: "test-subject-ttl-expired",
    severity: "warning",
    title: `测试物料到期待人工 purge：主体 ${expiredSubjects.length}、库 ${expiredWorkspaces.length}${stuckOnly.length > 0 ? `、卡 purge ${stuckOnly.length}` : ""}；${shown}${remainder}`,
    detail: { count: expiredSubjects.length + expiredWorkspaces.length + stuckOnly.length, kind: "processing" },
  }).catch(() => {});
  // 明细写日志——detail 受 ops_alert_safe_detail 白名单限制只透数值，清单靠主机日志与 journal。
  log("ttl.expired_detail", { subjects: subjectList, stuckPurges: stuckList, workspaces: workspaceList });
  return { expiredWorkspaces: expiredWorkspaces.length, expiredSubjects: expiredSubjects.length };
}
