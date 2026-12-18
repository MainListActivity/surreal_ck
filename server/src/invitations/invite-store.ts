import { StringRecordId } from "surrealdb";
import type { CreateOpsInvitation } from "@surreal-ck/shared";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString, toSurrealNone } from "../db/surreal-values";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { INVITE_PROVISIONING_CONFLICT, INVITE_PROVISIONING_REPAIR, INVITE_PROVISIONING_STALE } from "../workspaces/provisioning-conflict";
import { PROVISIONING_LEASE_TTL_SQL } from "../workspaces/provisioning-lease";

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

async function executionQuery(db: Queryable, sql: string, params: Record<string, unknown>, signal?: AbortSignal) {
  return retryAtomicConflict(async () => {
    signal?.throwIfAborted();
    const query = db.query(sql, params);
    return signal && "signal" in query && typeof query.signal === "function" ? await query.signal(signal) : await query;
  });
}

type Row = Record<string, unknown>;

const rows = (v: unknown): Row[] =>
  Array.isArray(v) && Array.isArray(v[0]) ? (v[0] as Row[]) : [];

export type InviteOutcome = Readonly<{
  idpUserId: string;
  idpUserStatus: string;
  userOutcome: "created" | "reused";
  /** trialReady 模式无工作区/权益/额度。 */
  workspaceDb?: string;
  workspaceOutcome?: "created" | "reused";
  productRevision?: string;
  contentAssigned?: boolean;
  trialReady?: boolean;
  aiAllowance?: {
    kind: string;
    amount: number;
    periodKey: string;
    expiresAt: string;
    bucket: string | null;
  } | null;
  deliveryChannel: "activation_url" | "none";
  activationUrlIssued: boolean;
}>;

export type InviteAuditRow = Readonly<{
  id: string;
  idempotencyKey: string;
  operatorSubject: string;
  email: string;
  displayName: string;
  workspaceSlug: string;
  workspaceName: string;
  planKey: string;
  reason: string;
  requestDigest: string;
  status: "processing" | "completed" | "failed";
  outcome: InviteOutcome | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string | null;
  completedAt: string | null;
  /** 本轮执行开始的时刻（claim 或续跑刷新）；判断 processing 是否僵死用。 */
  processingSince: string | null;
  executionUntil?: string | null;
  resumed?: boolean;
  recoveryBlocked?: boolean;
  repairWorkspace?: boolean;
  repairRequestDigest?: string;
  /** activation_url 暂存待收取（completed 且未 collect）；URL 本体不上读路径。 */
  activationUrlPending: boolean;
  /** 最近一次重签发时刻（resend 归因 + 24h 内重放去重）；从未重发为 null。 */
  resentAt: string | null;
  /** 最近一次重签发的操作主体。 */
  resentBy: string | null;
}>;

export type InviteClaimInsert = Readonly<{
  execution: InviteExecution;
  testKitCancellationToken?: string;
  testKitTtlHours?: number;
  recoveryInput?: CreateOpsInvitation;
  recordId: string;
  idempotencyKey: string;
  operatorSubject: string;
  authorizedCapability: string;
  email: string;
  displayName: string;
  workspaceSlug: string;
  workspaceName: string;
  planKey: string;
  reason: string;
  requestDigest: string;
}>;

export type WorkspaceIndexRow = Readonly<{
  ownerSubject: string | null;
  dbName: string | null;
  status: string;
  provisioningOperation?: string;
}>;

export type InviteExecution = Readonly<{ id: string; deadline: Date }>;
type ResumedInvite = { cancellationToken?: string; userId?: string };
const EXECUTION_FENCE = 'status = "processing" AND execution = $execution AND execution_until > time::now()';
const RECOVERY_DUE = `status = "processing" AND authorized_capability = "subscription.manage"
  AND provisioning_recovery_input != NONE AND repair_workspace = NONE
  AND test_kit_purged_at = NONE AND test_kit_adopted_at = NONE
  AND execution_until <= time::now()
  AND (test_kit_managed = NONE OR test_kit_managed = false OR email = NONE OR string::lowercase(email) NOT IN $protectedEmails)
  AND array::len((SELECT VALUE id FROM workspace
    WHERE provisioning_operation = "ops_invitation:" + <string>record::id($parent.id)
      AND provisioning_lease_until > time::now() LIMIT 1)) = 0`;

export type InviteRecoveryClaim = ResumedInvite & {
  testKit: boolean;
  operator: string;
  key: string;
  digest: string;
  input: unknown;
  attempts: number;
};

export interface InviteAuditStore {
  renewExecution?(id: string, execution: InviteExecution, signal: AbortSignal): Promise<boolean>;
  listRecoveries?(protectedEmails: string[]): Promise<string[]>;
  claimRecovery?(id: string, execution: InviteExecution, protectedEmails: string[]): Promise<InviteRecoveryClaim | null>;
  failRecovery?(id: string, execution: InviteExecution, code: string): Promise<void>;
  /** CREATE ONLY 占位；幂等键冲突时返回既有行。 */
  claim(input: InviteClaimInsert): Promise<{ kind: "claimed" } | { kind: "existing"; row: InviteAuditRow }>;
  complete(recordId: string, outcome: InviteOutcome, execution: InviteExecution, signal?: AbortSignal): Promise<void>;
  fail(recordId: string, code: string, message: string, execution: InviteExecution, signal?: AbortSignal): Promise<void>;
  resumeConflict(recordId: string, operatorSubject: string, execution: InviteExecution, repairDigest?: string): Promise<{ cancellationToken?: string; userId?: string } | null>;
  byKey(idempotencyKey: string): Promise<InviteAuditRow | null>;
  /** slug 冲突时判别「同一邀请人名下复用」还是「他人占用」。 */
  workspaceBySlug(slug: string): Promise<WorkspaceIndexRow | null>;
  /**
   * 僵死续跑闸门：仅当行仍是 processing 且本轮开始时间早于 staleBefore 时刷新
   * processing_since 并返回 true；否则（在跑或已被别人续跑）返回 false。
   */
  markProcessing(recordId: string, staleBefore: Date, execution: InviteExecution): Promise<ResumedInvite | null>;
  /** ensureUser 一拿到一次性激活链接就先落行——任务此后中断也能被续跑/收取救回。 */
  /** createdIdpUserId：本行新建出的 IdP 用户 id，与链接同一次写入（执行中断也能凭行找回）。 */
  saveActivationUrl(recordId: string, activationUrl: string | null, createdIdpUserId: string | undefined, execution: InviteExecution, signal?: AbortSignal): Promise<void>;
  /** 续跑时读回上次已签发的链接（不读全新建时不签发）。 */
  storedActivationUrl(recordId: string): Promise<string | null>;
  /**
   * 一次性收取：仅 completed 且未收取过才返回 URL 并随即从行中清除；
   * 其他状态返回 null + 已知收取时刻。
   */
  collectActivationUrl(recordId: string): Promise<{ activationUrl: string | null; deliveredAt: string | null }>;
  /**
   * 重签发回写：仅 completed 行可写；重置 delivered_at 使新链接可被收取，
   * 并落 resent_at/resent_by 归因。返回是否写入（false = 行状态已变）。
   */
  saveResentActivationUrl(recordId: string, activationUrl: string, actorSubject: string): Promise<boolean>;
}

function parseOutcome(row: Row): InviteOutcome | null {
  const ai = row.ai_allowance;
  const trialReady = row.trial_ready === true;
  if (
    typeof row.idp_user_id !== "string"
    || typeof row.idp_user_status !== "string"
    || (row.user_outcome !== "created" && row.user_outcome !== "reused")
    || (!trialReady && (
      typeof row.workspace_db !== "string"
      || (row.workspace_outcome !== "created" && row.workspace_outcome !== "reused")
      || typeof row.product_revision !== "string"
      || !ai || typeof ai !== "object"
    ))
  ) {
    return null;
  }
  const allowance = (ai && typeof ai === "object" ? ai : {}) as Record<string, unknown>;
  return {
    idpUserId: row.idp_user_id,
    idpUserStatus: row.idp_user_status,
    userOutcome: row.user_outcome,
    workspaceDb: typeof row.workspace_db === "string" ? row.workspace_db : undefined,
    workspaceOutcome: row.workspace_outcome === "created" || row.workspace_outcome === "reused" ? row.workspace_outcome : undefined,
    productRevision: typeof row.product_revision === "string" ? row.product_revision : undefined,
    contentAssigned: row.content_assigned === true,
    trialReady,
    aiAllowance: row.ai_allowance ? {
      kind: typeof allowance.kind === "string" ? allowance.kind : "",
      amount: typeof allowance.amount === "number" ? allowance.amount : 0,
      periodKey: typeof allowance.period_key === "string" ? allowance.period_key : "",
      expiresAt: toIsoDateTimeString(allowance.expires_at) ?? "",
      bucket: typeof allowance.bucket === "string" ? allowance.bucket : null,
    } : null,
    deliveryChannel: row.delivery_channel === "activation_url" ? "activation_url" : "none",
    activationUrlIssued: row.activation_url_issued === true,
  };
}

function parseRow(row: Row): InviteAuditRow {
  return {
    // Numeric-leading hex keys can be rendered with identifier delimiters by
    // the SDK. The saga stores the operation as a string, not a record value.
    id: String(row.id).replace(/^ops_invitation:⟨([0-9a-f]{40})⟩$/u, "ops_invitation:$1"),
    idempotencyKey: String(row.idempotency_key),
    operatorSubject: String(row.operator_subject),
    email: String(row.email),
    displayName: String(row.display_name),
    workspaceSlug: String(row.workspace_slug),
    workspaceName: String(row.workspace_name),
    planKey: String(row.plan_key),
    reason: String(row.reason),
    requestDigest: String(row.request_digest),
    status: row.status === "completed" ? "completed" : row.status === "failed" ? "failed" : "processing",
    outcome: parseOutcome(row),
    errorCode: typeof row.error_code === "string" ? row.error_code : null,
    errorMessage: typeof row.error_message === "string" ? row.error_message : null,
    createdAt: toIsoDateTimeString(row.created_at),
    completedAt: toIsoDateTimeString(row.completed_at),
    processingSince: toIsoDateTimeString(row.processing_since),
    executionUntil: toIsoDateTimeString(row.execution_until),
    resumed: Number(row.provisioning_recovery_attempts) > 0,
    recoveryBlocked: typeof row.provisioning_recovery_blocked === "string",
    repairWorkspace: row.repair_workspace != null,
    repairRequestDigest: typeof row.repair_request_digest === "string" ? row.repair_request_digest : undefined,
    activationUrlPending: typeof row.activation_url === "string" && row.activation_url !== ""
      && row.activation_url_delivered_at == null,
    resentAt: toIsoDateTimeString(row.resent_at),
    resentBy: typeof row.resent_by === "string" ? row.resent_by : null,
  };
}

export class SurrealInviteAuditStore implements InviteAuditStore {
  constructor(
    private readonly openSession: (database: string, namespace?: string) => Promise<Queryable> = getRootDatabaseSession,
    private readonly database = "_system",
  ) {}

  private async session(database: string): Promise<Queryable> {
    const db = await this.openSession(database);
    // 此 store 的每次 query 只执行一条语句。
    return { query: (sql, params) => retryAtomicConflict(() => db.query(sql, params)) };
  }

  async renewExecution(recordId: string, execution: InviteExecution, signal: AbortSignal): Promise<boolean> {
    const db = await this.openSession(this.database);
    const [row] = rows(await executionQuery(db,
      `UPDATE $id SET execution_until = time::now() + ${PROVISIONING_LEASE_TTL_SQL}
       WHERE ${EXECUTION_FENCE} RETURN AFTER;`,
      { id: new StringRecordId(recordId), execution: execution.id }, signal));
    return row !== undefined;
  }

  async claim(input: InviteClaimInsert) {
    const db = await this.session(this.database);
    try {
      await db.query(
        `CREATE ONLY $id CONTENT {
          idempotency_key: $key, operator_subject: $operator, authorized_capability: $cap,
          email: $email, display_name: $displayName, workspace_slug: $slug, workspace_name: $wsName,
          plan_key: $plan, reason: $reason, request_digest: $digest,
          status: "processing", activation_url_issued: false, created_at: time::now(),
          processing_since: time::now(), execution: $execution, execution_until: $deadline, test_kit_managed: $testKit,
          test_kit_cancellation_token: $testKitCancellationToken, test_kit_ttl_hours: $testKitTtlHours,
          provisioning_recovery_input: $recoveryInput
        };`,
        {
          id: new StringRecordId(input.recordId),
          execution: input.execution.id,
          deadline: input.execution.deadline,
          key: input.idempotencyKey,
          operator: input.operatorSubject,
          cap: input.authorizedCapability,
          email: input.email,
          displayName: input.displayName,
          slug: input.workspaceSlug,
          wsName: input.workspaceName,
          plan: input.planKey,
          reason: input.reason,
          digest: input.requestDigest,
          testKit: input.testKitCancellationToken ? true : undefined,
          testKitCancellationToken: input.testKitCancellationToken,
          testKitTtlHours: input.testKitCancellationToken ? input.testKitTtlHours : undefined,
          recoveryInput: input.recoveryInput,
        },
      );
      return { kind: "claimed" as const };
    } catch (cause) {
      const existing = await this.byKey(input.idempotencyKey);
      if (existing) return { kind: "existing" as const, row: existing };
      // 唯一索引竞争但行未读回（极窄窗口）：让调用方按失败处理可重试。
      throw cause;
    }
  }

  async complete(recordId: string, outcome: InviteOutcome, execution: InviteExecution, signal?: AbortSignal): Promise<void> {
    const db = await this.openSession(this.database);
    const updated = await executionQuery(db,
      `UPDATE $id SET
        status = "completed", completed_at = time::now(),
        idp_user_id = $userId, idp_user_status = $userStatus, user_outcome = $userOutcome,
        workspace_db = $dbName, workspace_outcome = $wsOutcome,
        product_revision = $revision, content_assigned = $assigned,
        trial_ready = $trialReady,
        ai_allowance = IF $aiKind = NONE { NONE } ELSE { { kind: $aiKind, amount: $aiAmount, period_key: $aiPeriod, expires_at: $aiExpires, bucket: $aiBucket } },
        delivery_channel = $channel, activation_url_issued = $issued,
        test_kit_cancellation_token = NONE
        WHERE ${EXECUTION_FENCE} RETURN AFTER;`,
      {
        id: new StringRecordId(recordId),
        execution: execution.id,
        userId: outcome.idpUserId,
        userStatus: outcome.idpUserStatus,
        userOutcome: outcome.userOutcome,
        // JS null 绑定进 SurrealQL 是 NULL 而非 NONE：NULL 不等于 NONE
        // （$aiKind = NONE 判空失效），且写进 option<> 字段不是缺省值。
        // 缺省一律走 toSurrealNone 映射为 undefined（= NONE）。
        dbName: toSurrealNone(outcome.workspaceDb ?? null),
        wsOutcome: toSurrealNone(outcome.workspaceOutcome ?? null),
        revision: toSurrealNone(outcome.productRevision ?? null),
        assigned: outcome.contentAssigned ?? false,
        trialReady: outcome.trialReady ?? false,
        aiKind: toSurrealNone(outcome.aiAllowance ? outcome.aiAllowance.kind : null),
        aiAmount: toSurrealNone(outcome.aiAllowance ? outcome.aiAllowance.amount : null),
        aiPeriod: toSurrealNone(outcome.aiAllowance ? outcome.aiAllowance.periodKey : null),
        aiExpires: toSurrealNone(outcome.aiAllowance ? new Date(outcome.aiAllowance.expiresAt) : null),
        aiBucket: outcome.aiAllowance ? toSurrealNone(outcome.aiAllowance.bucket) : null,
        channel: outcome.deliveryChannel,
        issued: outcome.activationUrlIssued,
      },
      signal,
    );
    if (!rows(updated).length) throw new Error("invite-execution-fence-lost");
  }

  async fail(recordId: string, code: string, message: string, execution: InviteExecution, signal?: AbortSignal): Promise<void> {
    const db = await this.openSession(this.database);
    await executionQuery(db,
      `UPDATE $id SET status = "failed", error_code = $code, error_message = $message,
        completed_at = time::now(), activation_url = IF test_kit_managed = true AND $code NOT IN [$conflict, $repair, $stale] THEN NONE ELSE activation_url END
        WHERE ${EXECUTION_FENCE};`,
      { id: new StringRecordId(recordId), execution: execution.id, code, message: message.slice(0, 500), conflict: INVITE_PROVISIONING_CONFLICT, repair: INVITE_PROVISIONING_REPAIR, stale: INVITE_PROVISIONING_STALE },
      signal,
    );
  }

  async resumeConflict(recordId: string, operatorSubject: string, execution: InviteExecution, repairDigest?: string) {
    const db = await this.session(this.database);
    const [row] = rows(await db.query(
      `UPDATE $id SET status = "processing", processing_since = time::now(), execution = $execution, execution_until = $deadline,
        error_code = NONE, error_message = NONE, completed_at = NONE,
        provisioning_recovery_attempts = NONE, provisioning_recovery_failed = NONE,
        repair_request_digest = repair_request_digest ?? $repairDigest
        WHERE status = "failed" AND operator_subject = $operator AND test_kit_purged_at = NONE
          AND error_code INSIDE [$code, $repair, $stale] AND provisioning_recovery_blocked = NONE
          AND (IF repair_workspace != NONE THEN
              (repair_request_digest != NONE OR $repairDigest != NONE)
              AND test_kit_managed = true AND test_kit_adopted_at = NONE AND test_kit_cancellation_token != NONE
              AND idp_user_id != NONE
              AND repair_workspace.owner_subject = idp_user_id AND repair_workspace.slug != workspace_slug
              AND repair_workspace.status INSIDE ["provisioning", "provisioning_error"]
              AND repair_workspace.provisioning_stage = "reserved" AND repair_workspace.provisioning_operation = NONE
              AND workspace_slug NOT IN (SELECT VALUE slug FROM workspace
                WHERE provisioning_operation = NONE OR provisioning_operation != $operation)
            ELSE error_code INSIDE [$code, $stale] OR (
              (test_kit_managed != true OR execution != NONE)
              AND workspace_slug NOT IN (SELECT VALUE slug FROM workspace)
            ) END)
        RETURN test_kit_cancellation_token, idp_user_id;`,
      { id: new StringRecordId(recordId), operation: recordId, execution: execution.id, deadline: execution.deadline, operator: operatorSubject, code: INVITE_PROVISIONING_CONFLICT, repair: INVITE_PROVISIONING_REPAIR, stale: INVITE_PROVISIONING_STALE, repairDigest },
    ));
    return row ? {
      cancellationToken: typeof row.test_kit_cancellation_token === "string" ? row.test_kit_cancellation_token : undefined,
      userId: typeof row.idp_user_id === "string" ? row.idp_user_id : undefined,
    } : null;
  }

  async markProcessing(recordId: string, staleBefore: Date, execution: InviteExecution): Promise<ResumedInvite | null> {
    const db = await this.session(this.database);
    const [updated] = rows(
      await db.query(
        `UPDATE $id SET processing_since = time::now(), execution = $execution, execution_until = $deadline
         WHERE status = "processing" AND provisioning_recovery_input = NONE
           AND (execution_until <= time::now() OR (execution_until = NONE
             AND (processing_since ?? created_at) < $stale)) RETURN AFTER;`,
        { id: new StringRecordId(recordId), stale: staleBefore, execution: execution.id, deadline: execution.deadline },
      ),
    );
    return updated ? {
      cancellationToken: typeof updated.test_kit_cancellation_token === "string" ? updated.test_kit_cancellation_token : undefined,
      userId: typeof updated.idp_user_id === "string" ? updated.idp_user_id : undefined,
    } : null;
  }

  async listRecoveries(protectedEmails: string[]): Promise<string[]> {
    const db = await this.session(this.database);
    return rows(await db.query(
      `SELECT record::id(id) AS record_key FROM ops_invitation WHERE ${RECOVERY_DUE} ORDER BY execution_until LIMIT 20;`,
      { protectedEmails },
    )).map((row) => `ops_invitation:${String(row.record_key)}`);
  }

  async claimRecovery(recordId: string, execution: InviteExecution, protectedEmails: string[]): Promise<InviteRecoveryClaim | null> {
    const db = await this.session(this.database);
    const [row] = rows(await db.query(
      `UPDATE $id SET processing_since = time::now(), execution = $execution, execution_until = $deadline,
        provisioning_recovery_attempts = (provisioning_recovery_attempts ?? 0) + 1
       WHERE ${RECOVERY_DUE} RETURN AFTER;`,
      { id: new StringRecordId(recordId), execution: execution.id, deadline: execution.deadline, protectedEmails },
    ));
    return row ? {
      testKit: row.test_kit_managed === true,
      operator: String(row.operator_subject),
      key: String(row.idempotency_key),
      digest: String(row.request_digest),
      input: row.provisioning_recovery_input,
      attempts: Number(row.provisioning_recovery_attempts),
      cancellationToken: typeof row.test_kit_cancellation_token === "string" ? row.test_kit_cancellation_token : undefined,
      userId: typeof row.idp_user_id === "string" ? row.idp_user_id : undefined,
    } : null;
  }

  async failRecovery(recordId: string, execution: InviteExecution, code: string): Promise<void> {
    const db = await this.session(this.database);
    await db.query(
      `UPDATE $id SET status = "failed", completed_at = time::now(),
        activation_url = IF test_kit_managed = true THEN NONE ELSE activation_url END,
        error_code = $code, provisioning_recovery_failed = true
       WHERE ${EXECUTION_FENCE};`,
      { id: new StringRecordId(recordId), execution: execution.id, code },
    );
  }

  async saveActivationUrl(recordId: string, activationUrl: string | null, createdIdpUserId: string | undefined, execution: InviteExecution, signal?: AbortSignal): Promise<void> {
    const db = await this.openSession(this.database);
    await executionQuery(db,
      createdIdpUserId
        ? `UPDATE $id SET activation_url = $url, idp_user_id = $userId WHERE ${EXECUTION_FENCE};`
        : `UPDATE $id SET activation_url = $url WHERE ${EXECUTION_FENCE};`,
      { id: new StringRecordId(recordId), url: toSurrealNone(activationUrl), userId: createdIdpUserId, execution: execution.id },
      signal,
    );
  }

  async storedActivationUrl(recordId: string): Promise<string | null> {
    const db = await this.session(this.database);
    const found = rows(
      await db.query(
        "SELECT activation_url FROM $id LIMIT 1;",
        { id: new StringRecordId(recordId) },
      ),
    )[0];
    return found && typeof found.activation_url === "string" && found.activation_url !== ""
      ? found.activation_url
      : null;
  }

  async collectActivationUrl(recordId: string): Promise<{ activationUrl: string | null; deliveredAt: string | null }> {
    const db = await this.session(this.database);
    const current = rows(
      await db.query(
        "SELECT status, activation_url, activation_url_delivered_at FROM $id LIMIT 1;",
        { id: new StringRecordId(recordId) },
      ),
    )[0];
    if (!current || current.status !== "completed") return { activationUrl: null, deliveredAt: null };
    const deliveredAt = toIsoDateTimeString(current.activation_url_delivered_at);
    if (deliveredAt || typeof current.activation_url !== "string" || current.activation_url === "") {
      return { activationUrl: null, deliveredAt };
    }
    // 收取即清除：条件更新把「首次收取者」语义交给库的写路径串行化。
    const claimed = rows(
      await db.query(
        `UPDATE $id SET activation_url_delivered_at = time::now(), activation_url = NONE
         WHERE status = "completed" AND activation_url IS NOT NONE AND activation_url_delivered_at IS NONE;`,
        { id: new StringRecordId(recordId) },
      ),
    );
    if (claimed.length === 0) {
      return { activationUrl: null, deliveredAt: toIsoDateTimeString(current.activation_url_delivered_at) };
    }
    return { activationUrl: current.activation_url, deliveredAt: new Date().toISOString() };
  }

  async saveResentActivationUrl(recordId: string, activationUrl: string, actorSubject: string): Promise<boolean> {
    const db = await this.session(this.database);
    // IdP 重签发会作废旧 token——最后写入者持有唯一活链，故无条件下覆写
    //（顺序重放的去重由服务层 pendingCollect/resent_at 闸门挡住）。
    const updated = rows(
      await db.query(
        `UPDATE $id SET
          activation_url = $url,
          activation_url_delivered_at = NONE,
          resent_at = time::now(),
          resent_by = $by
         WHERE status = "completed";`,
        { id: new StringRecordId(recordId), url: activationUrl, by: actorSubject },
      ),
    );
    return updated.length > 0;
  }

  async byKey(idempotencyKey: string): Promise<InviteAuditRow | null> {
    const db = await this.session(this.database);
    const row = rows(
      await db.query(
        "SELECT * FROM ops_invitation WHERE idempotency_key = $key LIMIT 1;",
        { key: idempotencyKey },
      ),
    )[0];
    return row ? parseRow(row) : null;
  }

  async workspaceBySlug(slug: string): Promise<WorkspaceIndexRow | null> {
    const db = await this.session(this.database);
    const row = rows(
      await db.query(
        "SELECT owner_subject, db_name, status, provisioning_operation FROM workspace WHERE slug = $slug LIMIT 1;",
        { slug },
      ),
    )[0];
    if (!row) return null;
    return {
      ownerSubject: typeof row.owner_subject === "string" ? row.owner_subject : row.owner_subject ? String(row.owner_subject) : null,
      dbName: typeof row.db_name === "string" ? row.db_name : null,
      status: String(row.status),
      provisioningOperation: typeof row.provisioning_operation === "string" ? row.provisioning_operation : undefined,
    };
  }
}
