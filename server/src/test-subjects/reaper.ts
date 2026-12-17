import { duringWorkspaceRemoval } from "../db/workspace-removal";
// 测试主体到期清理：到期 workspace 连库删除，到期 test_subject 摘除运营能力与残留索引。
// 平台内容（platform_content 库与该主体写过的内容记录）不删除。
// 幂等：重复执行对已删除的行是 no-op；单对象失败不影响其它并记录日志。

import { DateTime, StringRecordId } from "surrealdb";
import type { Queryable } from "./store";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { IdpAdminError } from "../invitations/idp-admin-client";
import { runningTestKitProvisions, TEST_KIT_STALE_MS } from "../test-kit/provision-state";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR } from "../workspaces/provisioning-conflict";
import { sendCompanyOpsAlert } from "../ops-alert/ops-alert";
import { env } from "../env";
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
   * 缺省或单库失败只记日志，不阻塞清理——访问控制由成员索引与 scope 摘除保证。 */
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
): Promise<"purged" | "skipped" | "transient"> {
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
  // 预加入未登录的成员索引 subject 为 NONE：其邮箱属于测试物料账号时同样视为测试成员；
  // 邮箱连 IdP 用户都不是（邀请发出后账号被删/从未开出）时视为可清理残留（Emmy 审计
  // 缺口 2026-12-15：owner 已 purge 的工作区里 NONE 行永远把它们算成 foreignMembers，
  // 库只能靠人工 teardown）。IdP 查询缺失/出错一律按外部成员保守处理。
  const foreignMembers: string[] = [];
  for (const row of members) {
    if (typeof row.subject === "string") {
      if (!testSubjects.has(row.subject)) foreignMembers.push(String(row.subject));
      continue;
    }
    const email = typeof row.email === "string" ? row.email.toLowerCase() : "";
    if (email.length > 0 && testEmails.has(email)) continue;
    if (email.length > 0 && deps.findIdpUserByEmail) {
      try {
        if ((await deps.findIdpUserByEmail(email)) == null) continue;
      } catch {
        // 查询失败保守按外部成员
      }
    }
    foreignMembers.push(String(row.subject ?? row.email ?? ""));
  }

  const [workspace] = firstArray(await deps.systemDb.query(
    `SELECT id, slug, db_name, owner_subject, test_origin, status FROM workspace WHERE id = $wid;`,
    { wid },
  )) as unknown as ExpiredWorkspaceRow[];
  if (workspace === undefined) return "purged";
  // 暂态跳过（dot 复核 2026-12-11）：provisioning/provisioning_error 与「有外部成员、
  // 刻意保留」必须分开——暂态库随后会转 active，若当跳过处理并删掉主体行，
  // 转 active 后再清走 alreadyPurged，遗留库永远没人清。调用方对 transient
  // 必须保留主体与清理标记、可重试，不得报完成。
  if (workspace.status === "provisioning" || workspace.status === "provisioning_error") {
    return "transient";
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
  contentDatabase = env.CONTENT_DATABASE,
): Promise<void> {
  await retryAtomicConflict(() => deps.systemDb.query(`
    BEGIN TRANSACTION;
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
  return duringWorkspaceRemoval(dbName, () => removeArchivedWorkspace(deps, wid, dbName));
}

async function removeArchivedWorkspace(
  deps: Pick<TestSubjectReaperDeps, "systemDb" | "dropDatabase" | "log">,
  wid: StringRecordId,
  dbName: string,
) {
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
export async function bestEffortDisableIdpUser(
  deps: Pick<TestSubjectReaperDeps, "disableIdpUser" | "log">,
  subject: string,
): Promise<boolean> {
  if (!deps.disableIdpUser) return false;
  try {
    await deps.disableIdpUser(subject);
    return true;
  } catch (error) {
    (deps.log ?? defaultLog)("subject.idp_disable_skipped", {
      subject, errorName: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/** 在指定 workspace 业务库内把该主体的幽灵 user 行标记 disabled_at（行保留作审计，
 * 成员计数 disabled_at = NONE 口径不再含幽灵）。返回标记行数。
 * 访问控制不依赖此步（成员索引与 scope 已摘），单库失败只记日志不阻塞。 */
export async function scrubWorkspaceUserRows(
  deps: Pick<TestSubjectReaperDeps, "workspaceDb" | "log">,
  dbNames: Iterable<string>,
  subject: string,
  email: string | null,
): Promise<number> {
  if (!deps.workspaceDb) return 0;
  const log = deps.log ?? defaultLog;
  let scrubbed = 0;
  for (const dbName of dbNames) {
    try {
      const wsDb = await deps.workspaceDb(dbName);
      const updated = firstArray(await wsDb.query(
        `UPDATE user SET disabled_at = time::now(), updated_at = time::now()
         WHERE kind = "human" AND disabled_at = NONE
           AND (subject = $subject OR (subject = NONE AND string::lowercase(email) = $email));`,
        { subject, email },
      ));
      scrubbed += updated.length;
      log("subject.workspace_user_rows_disabled", { subject, db_name: dbName, rows: updated.length });
    } catch (error) {
      log("subject.workspace_user_rows_skip", {
        subject, db_name: dbName, errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return scrubbed;
}

export async function purgeTestSubject(
  deps: TestSubjectReaperDeps,
  subject: string,
  options?: { skipIdpDisable: true },
): Promise<{ idpDisabled: boolean; userRowsScrubbed: number }> {
  const log = deps.log ?? defaultLog;
  const own = firstArray(await deps.systemDb.query(
    `SELECT email, origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
    { subject },
  ))[0];
  if (!deps.allowProtectedPurge && isProtectedFixtureEmail(own?.email, normalizeProtectedEmails(deps.protectedEmails))) {
    throw new ProtectedFixtureError();
  }
  const kitOrigin = own?.origin;
  // 测试物料自助开出的账号：它自己拥有的 workspace 一并清理（含收养后后台执行迟到建出、
  // 从未被标记到期的库）。有外部成员的照常跳过。
  if (typeof kitOrigin === "string" && kitOrigin.startsWith("test-kit:")) {
    const owned = firstArray(await deps.systemDb.query(
      `SELECT VALUE id FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    )) as unknown[];
    // 第二遍扫描同样传播暂态（dot 复核）：第一遍之后登记进来的 provisioning 库
    // 会在这里出现——忽略它会删掉主体行，遗留库转 active 后 alreadyPurged 永不清理。
    let transient = 0;
    for (const ref of owned) {
      if (await purgeTestWorkspace(deps, String(ref)) === "transient") transient += 1;
    }
    if (transient > 0) throw new PurgeIncompleteTransientError(transient);
  }
  const ownEmail = own && typeof own.email === "string" && own.email.length > 0 ? own.email.toLowerCase() : null;
  // 幽灵行清理的原料：摘索引前先记下主体在哪些库里有成员身份。自有库随后整库删除，
  // 扫尾时按 workspace 行是否还在自然跳过。
  const memberWorkspaceRefs = new Set(firstArray(await deps.systemDb.query(
    `SELECT VALUE workspace FROM user_workspace_index WHERE subject = $subject;`,
    { subject },
  )).map((ref) => String(ref)));
  if (ownEmail) {
    for (const ref of firstArray(await deps.systemDb.query(
      `SELECT VALUE workspace FROM user_workspace_index WHERE subject = NONE AND email != NONE AND string::lowercase(email) = $email;`,
      { email: ownEmail },
    ))) memberWorkspaceRefs.add(String(ref));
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
  if (own && typeof own.origin === "string" && own.origin.startsWith("test-kit:") && ownEmail) {
    await deps.systemDb.query(
      `DELETE user_workspace_index WHERE subject = NONE AND email != NONE AND string::lowercase(email) = $email AND workspace.test_expires_at != NONE;`,
      { email: ownEmail },
    );
  }

  // 幽灵成员行清理：主体在别人 workspace 库内留下的 user 行标 disabled_at，
  // 成员计数（disabled_at = NONE）不再含幽灵，行本身保留作审计。自有库已整库
  // 删除，按 workspace 行缺失自然跳过。
  const scrubDbNames: string[] = [];
  for (const ref of memberWorkspaceRefs) {
    const dbName = firstArray(await deps.systemDb.query(
      `SELECT VALUE db_name FROM workspace WHERE id = $wid LIMIT 1;`,
      { wid: new StringRecordId(ref) },
    ))[0] as unknown;
    if (typeof dbName === "string" && dbName.length > 0) scrubDbNames.push(dbName);
  }
  const userRowsScrubbed = await scrubWorkspaceUserRows(deps, scrubDbNames, subject, ownEmail);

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
  // 数据清理完成后才尝试 IdP 禁用：它只是登录卫生的加分项，不再是清不掉就整体不前进的闸。
  const idpDisabled = !options?.skipIdpDisable && typeof kitOrigin === "string" && kitOrigin.startsWith("test-kit:")
    ? await bestEffortDisableIdpUser(deps, subject)
    : false;
  return { idpDisabled, userRowsScrubbed };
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
    `SELECT id, record::id(id) AS record_key, operator_subject, email, idp_user_id, workspace_slug, test_kit_purged_at, test_kit_cancellation_token,
       test_kit_cancel_state, test_kit_cancel_attempt_count, provisioning_recovery_failed,
       (${CANCEL_DUE}) AS cancel_due
     FROM ops_invitation WHERE idempotency_key = $key AND test_kit_managed = true AND status = "failed"
       AND repair_workspace = NONE
       AND (error_code = NONE OR error_code NOT IN [$repair, $conflict]) LIMIT 1;`,
    { key, now: cancelClock(deps), repair: INVITE_PROVISIONING_REPAIR, conflict: INVITE_PROVISIONING_CONFLICT },
  ));
  if (!row) return defer("no_eligible_row");
  if (row.test_kit_purged_at) return true;
  if (!deps.allowProtectedPurge && isProtectedFixtureEmail(row.email, normalizeProtectedEmails(deps.protectedEmails))) {
    return defer("protected_fixture");
  }
  if (row.test_kit_cancel_state === "failed" || !row.cancel_due) return false;
  if (!deps.cancelIdpProvision || typeof row.test_kit_cancellation_token !== "string") return defer("missing_cancellation_token");
  if (typeof row.idp_user_id === "string") {
    const subject = row.idp_user_id;
    const origin = `test-kit:${String(row.operator_subject)}`;
    const workspaces = firstArray(await db.query(
      `SELECT id, slug, provisioning_operation FROM workspace WHERE owner_subject = $subject;`,
      { subject },
    ));
    if (workspaces.some((workspace) => workspace.slug !== row.workspace_slug)) return defer("foreign_workspace_present");
    if (row.provisioning_recovery_failed && workspaces.some((workspace) => workspace.provisioning_operation !== `ops_invitation:${String(row.record_key)}`)) {
      return defer("foreign_workspace_present");
    }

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
    if (registered?.origin !== origin || registered.email !== row.email) return defer("test_subject_mismatch");
    const cleanupDeps = {
      ...deps,
      systemDb: db,
    };
    for (const workspace of workspaces) {
      if (await purgeTestWorkspace(cleanupDeps, String(workspace.id)) !== "purged") return defer("workspace_purge_incomplete");
    }
    try {
      await purgeTestSubject(cleanupDeps, subject, { skipIdpDisable: true });
    } catch (error) {
      // 收尾扫描遇暂态 = 清理未完成——返回 false 让对账下轮重试，不前进
      if (error instanceof PurgeIncompleteTransientError) return false;
      throw error;
    }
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
       test_kit_cancellation_token = IF $cleaned THEN NONE ELSE test_kit_cancellation_token END
     WHERE ${CANCEL_FENCE} AND test_kit_cancel_attempt_count = $attempt${previous >= CANCEL_MAX_ATTEMPTS ? ` AND ${CANCEL_DUE}` : ""}
     RETURN id;`,
    { id, state, error, next, cleaned, now, attempt: Math.min(attempt, CANCEL_MAX_ATTEMPTS) },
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
