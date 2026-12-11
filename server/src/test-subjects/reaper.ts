// 测试主体到期清理：到期 workspace 连库删除，到期 test_subject 摘除运营能力与残留索引。
// 平台内容（platform_content 库与该主体写过的内容记录）不删除。
// 幂等：重复执行对已删除的行是 no-op；单对象失败不影响其它并记录日志。

import { DateTime, StringRecordId } from "surrealdb";
import type { Queryable } from "./store";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { runningTestKitProvisions, TEST_KIT_STALE_MS } from "../test-kit/provision-state";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR } from "../workspaces/provisioning-conflict";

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

export interface TestSubjectReaperDeps {
  /** _system 库会话（root）。 */
  systemDb: Queryable;
  /** 供外成员栅栏使用；缺省时现查 test_subject 全量。 */
  testSubjects?: string[];
  /** 删除一个 database 的客户端（root 平台维护身份）。 */
  dropDatabase: (dbName: string) => Promise<void>;
  cancelIdpProvision?: (cancellationToken: string) => Promise<void>;
  /** 禁用 IdP 用户（test-kit 主体 purge 时调用）；缺省视为未配置——purge 对 test-kit 账号 fail closed。 */
  disableIdpUser?: (userId: string) => Promise<void>;
  now?: () => Date;
  log?: Log;
}

interface ExpiredWorkspaceRow {
  id: string;
  slug: string;
  db_name: string;
  owner_subject: string;
  test_origin: string | null;
  status?: string;
}

function firstArray(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) return [];
  return result[0] as Record<string, unknown>[];
}

/**
 * 删除一个测试 workspace：安全栅栏 → REMOVE DATABASE → 清理 _system 引用行 → 删 workspace 行。
 * 若 workspace 存在任何「不在未到期 test_subject」的成员，跳过并告警。
 */
export async function purgeTestWorkspace(
  deps: TestSubjectReaperDeps,
  workspaceId: string,
): Promise<"purged" | "skipped"> {
  const log = deps.log ?? defaultLog;

  const wid = new StringRecordId(workspaceId);
  const members = firstArray(await deps.systemDb.query(
    `SELECT subject, email FROM user_workspace_index WHERE workspace = $wid;`,
    { wid },
  ));
  const testRows = firstArray(await deps.systemDb.query(
    `SELECT subject, email, origin FROM test_subject;`,
  ));
  const testSubjects = new Set(testRows.map((row) => String(row.subject)));
  // 只信任测试物料自助开出的账号邮箱（来自 IdP）；运营登记时手填的邮箱不参与 NONE 行判定。
  const testEmails = new Set(testRows
    .filter((row) => typeof row.origin === "string" && row.origin.startsWith("test-kit:"))
    .map((row) => typeof row.email === "string" ? row.email.toLowerCase() : "")
    .filter((email) => email.length > 0));
  // 预加入未登录的成员索引 subject 为 NONE：其邮箱属于测试物料账号时同样视为测试成员。
  const foreignMembers = members
    .filter((row) => typeof row.subject === "string"
      ? !testSubjects.has(row.subject)
      : !(typeof row.email === "string" && testEmails.has(row.email.toLowerCase())))
    .map((row) => String(row.subject ?? row.email ?? ""));

  const [workspace] = firstArray(await deps.systemDb.query(
    `SELECT id, slug, db_name, owner_subject, test_origin, status FROM workspace WHERE id = $wid;`,
    { wid },
  )) as unknown as ExpiredWorkspaceRow[];
  if (workspace === undefined) return "purged";
  if (workspace.status === "provisioning" || workspace.status === "provisioning_error") {
    return "skipped";
  }

  if (foreignMembers.length > 0) {
    log("workspace.skip_foreign_members", {
      slug: workspace.slug,
      db_name: workspace.db_name,
      foreignMemberCount: foreignMembers.length,
    });
    return "skipped";
  }

  // 未标记的领养库（如开通后才自建的 workspace）补打测试标记，
  // 让 050 迁移放宽的不可变控制面行可以随本次拆除一起 DELETE。
  await deps.systemDb.query(
    `UPDATE $wid SET
      test_origin = IF test_origin = NONE THEN "test-teardown" ELSE test_origin END,
      test_expires_at = IF test_expires_at = NONE THEN time::now() ELSE test_expires_at END;`,
    { wid },
  );

  await teardownWorkspace(deps, wid, workspace.db_name);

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
): Promise<void> {
  const log = deps.log ?? defaultLog;
  await deps.dropDatabase(dbName);
  // 先探测目录：缺失的可选表根本不发 DELETE（服务端报错会产生噪声日志）；
  // 缺失的必要表是控制面异常，不静默——告警后跳过（对不存在的表 DELETE 没有意义）。
  const catalogResult = await deps.systemDb.query(`RETURN (INFO FOR DB).tables;`);
  const catalogTables = (Array.isArray(catalogResult) ? catalogResult[0] : undefined) as Record<string, unknown> | undefined;
  const existingTables = new Set(Object.keys(catalogTables ?? {}));
  for (const [table, field] of WORKSPACE_REFERENCES) {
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
  await deps.systemDb.query(`DELETE workspace WHERE id = $wid;`, { wid });
}

/** 删除一个测试主体：摘除 platform_operator/能力行与残留成员索引，最后删 test_subject 行。 */
export async function purgeTestSubject(
  deps: TestSubjectReaperDeps,
  subject: string,
): Promise<void> {
  const log = deps.log ?? defaultLog;
  // 测试物料自助开出的账号：它自己拥有的 workspace 一并清理（含收养后后台执行迟到建出、
  // 从未被标记到期的库）。有外部成员的照常跳过。
  const kitOrigin = firstArray(await deps.systemDb.query(
    `SELECT VALUE origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
    { subject },
  ))[0] as unknown;
  if (typeof kitOrigin === "string" && kitOrigin.startsWith("test-kit:")) {
    // 先禁用 IdP 用户再清数据：purge 的轮换语义是「该主体不再能登录」——只删 workspace
    // 时密码仍然有效（生产实证 2026-12-10：已 purge 账号登录成功、落在无工作区首页）。
    // 禁用失败即中止（重试语义），不放任仍可登录的主体。
    if (!deps.disableIdpUser) throw new Error("test-kit 主体 purge 需要 disableIdpUser（IdP 管理端未配置）");
    await deps.disableIdpUser(subject);
    const owned = firstArray(await deps.systemDb.query(
      `SELECT VALUE id FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    )) as unknown[];
    for (const ref of owned) await purgeTestWorkspace(deps, String(ref));
  }
  await deps.systemDb.query(
    `DELETE platform_operator_capability
     WHERE operator IN (SELECT VALUE id FROM platform_operator WHERE subject = $subject);`,
    { subject },
  );
  await deps.systemDb.query(`DELETE platform_operator WHERE subject = $subject;`, { subject });
  await deps.systemDb.query(`DELETE user_workspace_index WHERE subject = $subject;`, { subject });
  // 测试物料自助开出的账号（邮箱来自 IdP）：摘除它在测试 workspace 里预加入但从未登录的成员索引
  // （subject = NONE），并给它的开通行打清理标记，之后的对账不会把它重新登记回来。
  const own = firstArray(await deps.systemDb.query(
    `SELECT email, origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
    { subject },
  ))[0];
  if (own && typeof own.origin === "string" && own.origin.startsWith("test-kit:")
    && typeof own.email === "string" && own.email.length > 0) {
    const email = own.email.toLowerCase();
    await deps.systemDb.query(
      `DELETE user_workspace_index WHERE subject = NONE AND email != NONE AND string::lowercase(email) = $email AND workspace.test_expires_at != NONE;`,
      { email },
    );
  }

  // 计费残留：测试 workspace 走 manual 来源会留下
  // billing_account(account_key=personal:<subject>) + member + quota_subscription(+item)。
  // 若该 billing_account 有非测试主体成员则跳过并告警（共享账户不可删）。
  const testSubjects = new Set(deps.testSubjects ?? firstArray(await deps.systemDb.query(
    `SELECT subject FROM test_subject;`,
  )).map((row) => String(row.subject ?? "")).filter((v) => v.length > 0));
  const billingRows = firstArray(await deps.systemDb.query(
    `SELECT id FROM billing_account WHERE account_key = $key;`,
    { key: `personal:${subject}` },
  ));
  for (const billingRow of billingRows) {
    const billingId = String(billingRow.id);
    const memberRows = firstArray(await deps.systemDb.query(
      `SELECT subject FROM billing_account_member WHERE billing_account = $bid;`,
      { bid: new StringRecordId(billingId) },
    ));
    const memberSubjects = memberRows
      .map((row) => String(row.subject ?? ""))
      .filter((s) => s.length > 0);
    const foreign = memberSubjects.filter((s) => s !== subject && !testSubjects.has(s));
    if (foreign.length > 0) {
      log("billing.skip_foreign_member", { billing_account: billingId, foreign });
      continue;
    }
    await deps.systemDb.query(
      `DELETE quota_subscription_item
       WHERE subscription IN (SELECT VALUE id FROM quota_subscription WHERE billing_account = $bid);`,
      { bid: new StringRecordId(billingId) },
    );
    await deps.systemDb.query(
      `DELETE quota_subscription WHERE billing_account = $bid;`,
      { bid: new StringRecordId(billingId) },
    );
    await deps.systemDb.query(
      `DELETE billing_account_member WHERE billing_account = $bid;`,
      { bid: new StringRecordId(billingId) },
    );
    await deps.systemDb.query(`DELETE billing_account WHERE id = $bid;`, { bid: new StringRecordId(billingId) });
    log("billing.purged", { billing_account: billingId, subject });
  }

  if (own && typeof own.origin === "string" && own.origin.startsWith("test-kit:")
    && typeof own.email === "string" && own.email.length > 0) {
    await deps.systemDb.query(
      `UPDATE ops_invitation SET test_kit_purged_at = time::now()
       WHERE string::starts_with(idempotency_key, "test-kit:") AND email = $email
         AND (test_kit_managed = NONE OR test_kit_managed = false OR status = "completed") AND test_kit_purged_at = NONE;`,
      { email: own.email.toLowerCase() },
    );
  }
  await deps.systemDb.query(`DELETE test_subject WHERE subject = $subject;`, { subject });
  log("subject.purged", { subject });
}

const failedInvitationCleanups = new Map<string, Promise<boolean>>();
const LEGACY_INVITE_RESERVATION = `execution = NONE AND execution_until = NONE AND idp_user_id != NONE
  AND array::len((SELECT VALUE id FROM workspace
    WHERE slug = $parent.workspace_slug AND owner_subject = $parent.idp_user_id
      AND status INSIDE ["provisioning", "provisioning_error"] AND provisioning_operation = NONE LIMIT 1)) > 0`;
const STALE_TEST_KIT_EXECUTION = `(execution_until = NONE OR execution_until <= time::now())
  AND ((processing_since ?? created_at) < $stale OR (repair_workspace != NONE AND execution_until != NONE))`;
const KEEP_INVITE_FOR_REPAIR = `repair_workspace != NONE OR (${LEGACY_INVITE_RESERVATION})`;

/** 失败行本身是持久清理队列，不依赖调用方再次轮询。 */
export function purgeFailedTestKitInvitation(deps: TestSubjectReaperDeps, key: string): Promise<boolean> {
  const existing = failedInvitationCleanups.get(key);
  if (existing) return existing;
  const cleanup = purgeFailedTestKitInvitationOnce(deps, key).finally(() => failedInvitationCleanups.delete(key));
  failedInvitationCleanups.set(key, cleanup);
  return cleanup;
}

async function purgeFailedTestKitInvitationOnce(deps: TestSubjectReaperDeps, key: string): Promise<boolean> {
  const db: Queryable = { query: (sql, params) => retryAtomicConflict(() => deps.systemDb.query(sql, params)) };
  const repaired = firstArray(await db.query(
    `UPDATE ops_invitation SET error_code = $repair
     WHERE idempotency_key = $key AND test_kit_managed = true AND test_kit_purged_at = NONE
       AND status = "failed" AND error_code = "invite-interrupted" AND (${LEGACY_INVITE_RESERVATION})
     RETURN AFTER;`,
    { key, repair: INVITE_PROVISIONING_REPAIR },
  ));
  if (repaired.length) return false;
  const [row] = firstArray(await db.query(
    `SELECT id, operator_subject, email, idp_user_id, workspace_slug, test_kit_purged_at, test_kit_cancellation_token
     FROM ops_invitation WHERE idempotency_key = $key AND test_kit_managed = true AND status = "failed"
       AND repair_workspace = NONE
       AND (error_code = NONE OR error_code != $repair) LIMIT 1;`,
    { key, repair: INVITE_PROVISIONING_REPAIR },
  ));
  if (!row) return false;
  if (row.test_kit_purged_at) return true;
  if (!deps.cancelIdpProvision || typeof row.test_kit_cancellation_token !== "string") return false;
  if (typeof row.idp_user_id === "string") {
    const subject = row.idp_user_id;
    const origin = `test-kit:${String(row.operator_subject)}`;
    const workspaces = firstArray(await db.query(
      `SELECT id, slug FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    ));
    if (workspaces.some((workspace) => workspace.slug !== row.workspace_slug)) return false;

    // 只使用本行持久化的 IdP id；不按邮箱认领，不能覆盖已有主体归属。
    await db.query(
      `INSERT INTO test_subject { subject: $subject, email: $email, origin: $origin, expires_at: time::now() }
       ON DUPLICATE KEY UPDATE updated_at = time::now();`,
      { subject, email: row.email, origin },
    );
    const [registered] = firstArray(await db.query(
      `SELECT origin, email FROM test_subject WHERE subject = $subject LIMIT 1;`,
      { subject },
    ));
    if (registered?.origin !== origin || registered.email !== row.email) return false;
    const cleanupDeps = {
      ...deps,
      systemDb: db,
    };
    for (const workspace of workspaces) {
      if (await purgeTestWorkspace(cleanupDeps, String(workspace.id)) !== "purged") return false;
    }
    await purgeTestSubject(cleanupDeps, subject);
  }
  // 撤销凭证在调用 IdP 前已落库，响应丢失时同样能精确撤销，不按邮箱找人。
  await deps.cancelIdpProvision(row.test_kit_cancellation_token);
  await db.query(
    `UPDATE $id SET test_kit_purged_at = time::now(), test_kit_cancellation_token = NONE
     WHERE test_kit_purged_at = NONE;`,
    { id: new StringRecordId(String(row.id)) },
  );
  return true;
}

export async function runFailedTestKitInvitationReaper(deps: TestSubjectReaperDeps): Promise<void> {
  const log = deps.log ?? defaultLog;
  const stale = new DateTime(new Date((deps.now?.() ?? new Date()).getTime() - TEST_KIT_STALE_MS));
  const query: Queryable["query"] = (sql, params) => retryAtomicConflict(() => deps.systemDb.query(sql, params));
  const pending = firstArray(await query(
    `SELECT id, idempotency_key, status, error_code FROM ops_invitation
     WHERE test_kit_managed = true AND test_kit_purged_at = NONE
       AND ((status = "failed" AND repair_workspace = NONE
           AND (error_code = NONE OR (error_code != $repair AND (error_code != $conflict OR completed_at < $stale))))
         OR (status = "processing" AND ${STALE_TEST_KIT_EXECUTION}));`,
    { stale, conflict: INVITE_PROVISIONING_CONFLICT, repair: INVITE_PROVISIONING_REPAIR },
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
           WHERE status = "processing" AND ${STALE_TEST_KIT_EXECUTION}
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
      if (!await purgeFailedTestKitInvitation(deps, key)) {
        log("test_kit.cleanup_deferred", {});
      }
    } catch {
      log("test_kit.cleanup_failed", {});
    }
  }
}

/** 一轮清理：到期 test_subject → 到期 workspace（主体循环优先：联合到期时主体行与库同轮清完，
 * 不会因共享栅栏被 workspace 循环先认领而把主体行推到下一轮）。返回处理统计。 */
export async function runTestSubjectReaper(
  deps: TestSubjectReaperDeps,
): Promise<{ workspacesPurged: number; workspacesSkipped: number; subjectsPurged: number }> {
  const log = deps.log ?? defaultLog;
  const now = deps.now?.() ?? new Date();
  const nowParam = new DateTime(now);
  let workspacesPurged = 0;
  let workspacesSkipped = 0;
  let subjectsPurged = 0;
  const expiredWorkspaces = firstArray(await deps.systemDb.query(
    `SELECT id, slug, db_name, owner_subject, test_origin
     FROM workspace
     WHERE test_expires_at != NONE AND test_expires_at <= $now
     AND owner_subject NOT IN (SELECT VALUE idp_user_id FROM ops_invitation
       WHERE test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE AND idp_user_id != NONE);`,
    { now: nowParam },
  )) as unknown as ExpiredWorkspaceRow[];

  const expiredSubjects = firstArray(await deps.systemDb.query(
    `SELECT subject FROM test_subject WHERE expires_at <= $now
     AND subject NOT IN (SELECT VALUE idp_user_id FROM ops_invitation
       WHERE test_kit_managed = true AND status != "completed" AND test_kit_purged_at = NONE AND idp_user_id != NONE);`,
    { now: nowParam },
  ));

  for (const row of expiredSubjects) {
    try {
      // 与 workspace 循环同一栅栏：续期先成功则认领不到、主体作废候选；
      // 认领先成功则续期明确拒绝（purge_in_progress）。
      const lease = new Date(now.getTime() + 10 * 60_000);
      const claimed = firstArray(await deps.systemDb.query(
        `UPDATE test_subject SET purge_claimed_until = $lease
         WHERE subject = $subject AND expires_at <= $now
           AND (purge_claimed_until = NONE OR purge_claimed_until <= time::now()) RETURN AFTER;`,
        { subject: row.subject, now: nowParam, lease },
      ));
      if (claimed.length === 0) continue;
      // dot 复核项：主体 TTL 路径与 workspace 循环同一退役门禁——名下还有未到期
      // （或无期限）工作区时不动：停用、打标、删库三者均为零。主体到期不等于
      // 名下库都到期（续期半态历史、手工调整、无期限库），不能连同活跃库一起清。
      // 栅栏已持（续期被互斥），此读不存时序竞态。
      // 有效库判别（dot 门禁语义细化）：未到期库一律拦；无期限库按来源分——
      // test_origin 非空 = 本机器建出的测试物料（机器故障漏标的残留，照清，
      // 这正是 TTL 兜底职责）；无期限且无 test_origin = 来源不明、可能是
      // 真人/运营数据，保守拦住。query 语义：未来到期，或无期限且来源不明。
      const active = firstArray(await deps.systemDb.query(
        `SELECT VALUE id FROM workspace
         WHERE owner_subject = $subject AND (
           test_expires_at > $now
           OR (test_expires_at = NONE AND (test_origin = NONE OR test_origin = ""))
         ) LIMIT 1;`,
        { subject: row.subject, now: nowParam },
      ));
      if (active.length > 0) {
        log("subject.ttl_skip_active_workspaces", { subject: row.subject });
        // 门禁跳过即释放栅栏（精确租约值）——否则持满 10 分钟，期间的续期被无谓拒绝
        await deps.systemDb.query(
          `UPDATE test_subject SET purge_claimed_until = NONE
           WHERE subject = $subject AND purge_claimed_until = $lease;`,
          { subject: row.subject, lease },
        ).catch(() => {});
        continue;
      }
      await purgeTestSubject(deps, String(row.subject));
      subjectsPurged += 1;
    } catch (error) {
      log("subject.purge_failed", {
        subject: row.subject,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }


  // 续期以主体为单位延展名下全部库，清理也必须以主体为单位互斥——按属主分组。
  const byOwner = new Map<string, ExpiredWorkspaceRow[]>();
  for (const workspace of expiredWorkspaces) {
    const list = byOwner.get(workspace.owner_subject) ?? [];
    list.push(workspace);
    byOwner.set(workspace.owner_subject, list);
  }

  for (const [owner, ownerWorkspaces] of byOwner) {
    try {
      // 只有 test-kit 自助开出的主体有 IdP 禁用语义与续期互斥需求（renew 只接受
      // test-kit origin）；运营登记的其它测试主体在 IdP 未必有账号，沿用 per-workspace 路径。
      const ownerRow = firstArray(await deps.systemDb.query(
        `SELECT VALUE origin FROM test_subject WHERE subject = $owner LIMIT 1;`,
        { owner },
      ))[0] as unknown;
      const ownerTestKit = typeof ownerRow === "string" && ownerRow.startsWith("test-kit:");

      // dot 复核限定：TTL 路径禁用 IdP 必须同时满足——受管主体 + 主体本身已到期 +
      // 名下无未到期（或无期限）工作区，缺一不动（不禁用也不删库）。否则旧库到期可能
      // 把仍有效、还有其它活跃库的账号一起停用。
      // 每次调用都重读（栅栏外的 ownerRow 可能已被续期改写；栅栏内续期被互斥、读值稳定）
      const retirementCheck = async (): Promise<{ ok: boolean; reason?: string }> => {
        const fresh = firstArray(await deps.systemDb.query(
          `SELECT VALUE expires_at FROM test_subject WHERE subject = $owner LIMIT 1;`,
          { owner },
        ))[0] as unknown;
        const expired = fresh != null && new Date(fresh as string) <= now;
        if (!expired) return { ok: false, reason: "subject_not_expired" };
        const unexpired = firstArray(await deps.systemDb.query(
          `SELECT VALUE id FROM workspace
           WHERE owner_subject = $owner AND (
             test_expires_at > $now
             OR (test_expires_at = NONE AND (test_origin = NONE OR test_origin = ""))
           ) LIMIT 1;`,
          { owner, now: nowParam },
        ));
        if (unexpired.length > 0) return { ok: false, reason: "has_unexpired_workspaces" };
        return { ok: true };
      };

      if (ownerTestKit) {
        const gate = await retirementCheck();
        if (!gate.ok) {
          workspacesSkipped += ownerWorkspaces.length;
          log("workspace.ttl_skip_retirement_conditions", { owner, reason: gate.reason, workspaces: ownerWorkspaces.length });
          continue;
        }
        // 共用一把持久认领栅栏（dot 复核阻断项）：workspace 清理与主体续期共用
        // test_subject.purge_claimed_until。认领是单语句原子条件更新——
        // 续期先提交则此处认不到（或认到后重核到期发现已展期）、候选作废；
        // 此处先认领则续期侧匹配不到行、明确拒绝 purge_in_progress。
        const lease = new Date(now.getTime() + 10 * 60_000);
        const claimed = firstArray(await deps.systemDb.query(
          `UPDATE test_subject SET purge_claimed_until = $lease
           WHERE subject = $owner AND (purge_claimed_until = NONE OR purge_claimed_until <= time::now()) RETURN AFTER;`,
          { owner, lease },
        ));
        if (claimed.length === 0) {
          workspacesSkipped += ownerWorkspaces.length;
          continue;
        }
        const releaseFence = () => deps.systemDb.query(
          `UPDATE test_subject SET purge_claimed_until = NONE
           WHERE subject = $owner AND purge_claimed_until = $lease;`,
          { owner, lease },
        ).catch(() => {});
        // 栅栏已持：续期无法插入（续期写 expires_at/test_expires_at 的唯一通道被互斥），
        // 此后的普通读不存时序竞态。重核到期与退役三条件——续期若已在认领前提交，
        // test_expires_at 已展期或主体不再到期，本组候选作废。
        const stillExpired = firstArray(await deps.systemDb.query(
          `SELECT id, slug, db_name, owner_subject, test_origin, status FROM workspace
           WHERE owner_subject = $owner AND test_expires_at != NONE AND test_expires_at <= $now;`,
          { owner, now: nowParam },
        )) as unknown as ExpiredWorkspaceRow[];
        if (stillExpired.length === 0) {
          await releaseFence();
          continue;
        }
        const regate = await retirementCheck();
        if (!regate.ok) {
          workspacesSkipped += stillExpired.length;
          log("workspace.ttl_skip_retirement_conditions", { owner, reason: regate.reason, workspaces: stillExpired.length });
          await releaseFence();
          continue;
        }
        // dot 阻断项：TTL 路径先禁用 IdP 再删任何库——否则数据已删、账号还开着。
        // 禁用失败则整组不前进（fail closed）；认领租约自然过期后下轮重试，禁用幂等。
        if (!deps.disableIdpUser) {
          workspacesSkipped += stillExpired.length;
          log("workspace.idp_disable_unconfigured", { owner, workspaces: stillExpired.length });
          continue;
        }
        try {
          await deps.disableIdpUser(owner);
        } catch (error) {
          workspacesSkipped += stillExpired.length;
          log("workspace.idp_disable_failed", {
            owner,
            workspaces: stillExpired.length,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        for (const workspace of stillExpired) {
          try {
            const outcome = await purgeTestWorkspace(deps, workspace.id);
            if (outcome === "purged") workspacesPurged += 1;
            else workspacesSkipped += 1;
          } catch (error) {
            workspacesSkipped += 1;
            log("workspace.purge_failed", {
              slug: workspace.slug,
              db_name: workspace.db_name,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
        continue;
      }

      // 属主非 test-kit 主体：续期不可能指向它，无互斥需求——
      // 沿用 per-workspace 认领栅栏（防并发 reaper 实例重复拆除）。
      for (const workspace of ownerWorkspaces) {
        try {
          const claimed = firstArray(await deps.systemDb.query(
            `UPDATE workspace SET purge_claimed_until = time::now() + 10m
             WHERE id = $id AND test_expires_at != NONE AND test_expires_at <= $now
               AND (purge_claimed_until = NONE OR purge_claimed_until <= time::now()) RETURN AFTER;`,
            { id: workspace.id, now: nowParam },
          ));
          if (claimed.length === 0) {
            workspacesSkipped += 1;
            continue;
          }
          const outcome = await purgeTestWorkspace(deps, workspace.id);
          if (outcome === "purged") workspacesPurged += 1;
          else workspacesSkipped += 1;
        } catch (error) {
          workspacesSkipped += 1;
          log("workspace.purge_failed", {
            slug: workspace.slug,
            db_name: workspace.db_name,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      workspacesSkipped += ownerWorkspaces.length;
      log("workspace.purge_failed", {
        owner,
        workspaces: ownerWorkspaces.length,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { workspacesPurged, workspacesSkipped, subjectsPurged };
}
