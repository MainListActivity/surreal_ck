import { workspaceWriteStateProjectionSql } from "./workspace-write-access";
import { withProvisioningGate } from "./provisioning-write-gate";
import { compensateWithLedgerRecovery } from "./provisioning-ledger";
import { backupActive } from "./backup-activity";
import { bisectBatch, TemplatePacing } from "./template-pacing";
import { refillPriority } from "./refill-priority";
import { reservationSnapshot, claimReserveSql, quarantineReserve, reserveEnabled, type Reserve } from "./workspace-reserve";
import { canBatchNewTemplate, countTemplateDdl, splitReserveTemplate, withConcurrentIndexBuilds, waitForDefinedIndexes, verifyTemplateIndexes } from "./reserve-template";
import {
  loadTemplateScripts as loadTemplateScriptsDefault,
  type WorkspaceTemplateScript,
} from "@surreal-ck/shared/workspace-template";
import {
  loadTemplatePackScripts as loadTemplatePackScriptsDefault,
  type TemplatePackScript,
} from "@surreal-ck/shared/template-packs";
import {
  LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
  selectContinuousEligibleMigrations,
} from "@surreal-ck/shared/workspace-migration-manifest";
import { NATIVE_QUOTA_EXPECTED_CONTRACT } from "@surreal-ck/shared/native-quota";
import { DateTime, StringRecordId } from "surrealdb";
import { env } from "../env";
import { withRootDatabaseSessions } from "../db/root-connection";
import { toSurrealNone, toIsoDateTimeString } from "../db/surreal-values";
import { materializeWorkspaceMigrationSql } from "../db/workspace-migration-execution";
import { AtomicConflictTimeout, isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import {
  SurrealNativeQuotaClient,
  type NativeQuotaClient,
} from "../db/native-quota/client";
import type { IdpTokenScopeAdapter } from "./idp-scope-adapter";
import { createIdpTokenScopeAdapter } from "./idp-scope-adapter";
import {
  runProvisioningQuotaSaga,
  type ExplicitResourceSource,
  type ProvisioningControlPlane,
  type ProvisioningPlanLookup,
  type ProvisioningStage,
  type ProvisioningWorkspaceRecord,
} from "./provisioning-saga";
import { evaluateWorkspaceScopeGate } from "./scope-gate";
import { WORKSPACE_QUOTA_DEFINITION_FAILED, PROVISIONING_REPAIR_MESSAGE, WORKSPACE_PROVISIONING_REPAIR, WorkspaceProvisioningConflict, WorkspaceProvisioningOwnershipLost } from "./provisioning-conflict";
import { ProvisioningBudget } from "./provisioning-budget";
import { PROVISIONING_LEASE_TTL_SQL, serializeProvisioningQueries, startProvisioningHeartbeat } from "./provisioning-lease";
import { runTrialDeliveryStage, trialStageQuery, TrialDeliveryStageError } from "./pro-trial-delivery-stage";
import type { EntitlementBaseCandidate, EntitlementPlanRevision } from "../quota/entitlement-resolver";
import type { ProductQuotaRule } from "@surreal-ck/shared/native-quota";
import type { TrialJobProgress } from "@surreal-ck/shared/pro-trial-job";

export type CreateWorkspaceClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
  budget?: ProvisioningBudget;
};

export type CreateWorkspaceSessionFactory = (
  database: string,
  namespace: string,
) => Promise<CreateWorkspaceClient>;

export type CreateWorkspaceInput = {
  subject: string;
  operationId?: string;
  budget?: ProvisioningBudget;
  /**
   * 当前用户 access token，用于建簿完成后立刻换发带 workspace scope 的新 token。
   * 运营代办开通（/api/ops/invitations）拿不到目标用户会话，缺省时跳过
   * scope 换发：workspace 已 active + 成员索引就绪，用户登录后走常规 scope
   * 交换即可进入。
   */
  subjectToken?: string;
  email: string;
  name: string;
  slug: string;
  onProgress?: (progress: TrialJobProgress) => void | Promise<void>;
  /** Explicit resource source; Plus is never implicit. */
  resourceSource: ExplicitResourceSource;
};

export type CreateWorkspaceResult =
  | {
      kind: "created";
      slug: string;
      dbName: string;
      /** subjectToken 缺省（代办开通）时为 null。 */
      accessToken: string | null;
      expiresIn: number | null;
    }
  | {
      kind: "slug-conflict";
    }
  | {
      kind: "no-resource-source";
      code: string;
      message: string;
    }
  | {
      kind: "provisioning_error";
      code: string;
      message: string;
      slug: string;
      dbName: string;
    }
  | {
      kind: "scope-update-failed";
      slug: string;
      dbName: string;
    };

export interface WorkspaceCreator {
  createWorkspace(input: CreateWorkspaceInput): Promise<CreateWorkspaceResult>;
}

export type CreateWorkspaceCreatorOptions = {
  useReserve?: boolean;
  getDbSession?: CreateWorkspaceSessionFactory;
  idpTokenScopeAdapter?: IdpTokenScopeAdapter;
  loadTemplateScripts?: () => Promise<WorkspaceTemplateScript[]>;
  loadTemplatePackScripts?: () => Promise<TemplatePackScript[]>;
  generateId?: () => string;
  namespace?: string;
  nativeQuotaClient?: NativeQuotaClient;
  engineCapabilities?: readonly string[];
  controlPlane?: ProvisioningControlPlane;
  /** 测试接缝：默认构造的配额 client 在每次裸发尝试内核验归属之后、发送之前调用。
   *  用于故障注入验证「冲突重试不越过归属核验」；生产调用方不传。 */
  quotaStatementProbe?: (sql: string) => Promise<void>;
  deliverTrial?: (input: { workspaceId: string; dbName: string; subject: string; trial: NonNullable<ExplicitResourceSource["trial"]>; budget: ProvisioningBudget; assertOwned: () => Promise<void>; writeSystem?: ProvisioningSystemWrite; writeWorkspace?: ProvisioningSystemWrite; writeContent?: ProvisioningSystemWrite }) => Promise<void>;
  createBudget?: () => ProvisioningBudget;
};

const SYSTEM_DATABASE = "_system";
const MAX_DB_NAME_ATTEMPTS = 5;
const PROVISIONING_QUERY_TIMEOUT_MS = 30_000;
const PROVISIONING_MAX_ATTEMPTS = 6;
const MAX_TEMPLATE_BATCH_MIGRATIONS = 10;

const READ_TEMPLATE_CHECKPOINT = "SELECT version, applied_at FROM schema_version:current;";
const WRITE_TEMPLATE_CHECKPOINT =
  "UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };";
const REQUIRE_TEMPLATE_CHECKPOINT = `
  IF (SELECT VALUE applied_at FROM ONLY schema_version:current WHERE version = $previousVersion) != $previousAppliedAt {
    THROW "workspace template checkpoint changed";
  };`;
const FENCE_TEMPLATE_BATCH = `
  UPDATE schema_version:current SET applied_at = time::now()
  WHERE version = $previousVersion AND applied_at = $previousAppliedAt RETURN AFTER;`;

// 注入的逐条对照路径保留旧策略，把「已有数据表」的索引构建改为 CONCURRENTLY：fork 对阻塞式 DEFINE INDEX 在语句
// 提交后等待构建完成，表内有种子写入时须扫描回填（TiKV+drain 生产实测每个 ~250-400ms），
// CONCURRENTLY 目录变更立即生效、构建转入后台，写路径自索引保证一致。空表索引保持阻塞：
// 空表构建不必回填，阻塞成本远低于有数据表，且不为后台构建队列添压——并发开通时
// 后台构建积压是写事务冲突与开通失败的主要来源。判定规则：目标表在本迁移或更早迁移中
// 出现过写入（CREATE/INSERT/UPSERT/UPDATE/RELATE）即视为有数据，保守偏向 CONCURRENTLY。
const DEFINE_INDEX_STATEMENT_RE = /(DEFINE\s+INDEX\b[\s\S]*?)(;)/gi;
const INDEX_TABLE_RE = /ON\s+(?:TABLE\s+)?([A-Za-z_][\w]*)/i;
const SEED_WRITE_RE = /\b(?:CREATE|INSERT\s+INTO|UPSERT|UPDATE|RELATE)\s+(?:ONLY\s+)?([A-Za-z_][\w]*)/gi;

export function withSelectiveConcurrentIndexBuilds<T extends { sql: string }>(scripts: readonly T[]): T[] {
  const seededTables = new Set<string>();
  return scripts.map(script => {
    // 先扫描本脚本的写入再转换：同脚本内先写种子后建索引时，定义点表内已有数据。
    for (const write of script.sql.matchAll(SEED_WRITE_RE)) seededTables.add(write[1]!);
    const sql = script.sql.replace(DEFINE_INDEX_STATEMENT_RE, (match, head: string, semi: string) => {
      const table = INDEX_TABLE_RE.exec(head)?.[1];
      if (!table || !seededTables.has(table)) return match;
      return /CONCURRENTLY\s*$/i.test(head.trimEnd()) ? match : `${head} CONCURRENTLY${semi}`;
    });
    return { ...script, sql };
  });
}

// 模板阶段的进程内并发门：同时进行模板应用的开通不超过 MAX_CONCURRENT_TEMPLATE_PHASES 个，
// 其余在 FIFO 队列等待。生产为单 origin 进程，进程内门即是全量覆盖；并发开通时
// 后台索引构建与批量提交互相挤压是写事务冲突与开通失败的主要来源，限量直接削峰。
const MAX_CONCURRENT_TEMPLATE_PHASES = 2;

// 取消语义：等待者持 signal 入队；signal 中止时等待者被移出 FIFO——永不拿槽，
// 调用者拿不到 handle 也就永不进入模板阶段写入。唤醒与中 AbortError 竞态由
// 唤醒后复查兜底：拿槽后发现已中止则立刻让渡槽位并抛出，槽位不丢。
export function createTemplatePhaseGate(maxConcurrent: number) {
  let active = 0;
  type Waiter = { wake: () => void; entry: { settled: boolean } };
  const waiters: Waiter[] = [];

  function makeHandle(waited: boolean) {
    let released = false;
    return {
      waited,
      release: () => {
        if (released) return;
        released = true;
        // 已中止的等待者在中止时同步移出队列，队中不可能有已中止者；
        // shift 与 settled 置位同在同步临界区内，无交错。
        const next = waiters.shift();
        if (next) {
          next.entry.settled = true;
          next.wake();
        } else {
          active -= 1;
        }
      },
    };
  }

  return async function acquire(options?: { signal?: AbortSignal; onWait?: (position: number) => void }): Promise<{ release: () => void; waited: boolean }> {
    const signal = options?.signal;
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    if (active < maxConcurrent) {
      active += 1;
      return makeHandle(false);
    }
    options?.onWait?.(waiters.length + 1);
    // 槽位由释放方直接让渡给队首等待者（不再经过 active 计数），避免让渡与
    // 新调用者竞争导致并发数超限。
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry = { settled: false };
        const waiter: Waiter = {
          entry,
          wake: () => resolve(),
        };
        onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(signal!.reason ?? new Error("aborted"));
        };
        waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    } finally {
      // 无论成败，等待者此时必定已出队（wake 由 shift 移除 / abort 由 splice 移除）。
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) {
      // 唤醒与中止竞态：槽位已让渡给本等待者，必须立刻让渡给下一位而非带着
      // 已失效的调用上下文进入模板阶段写入。
      makeHandle(true).release();
      throw signal.reason ?? new Error("aborted");
    }
    return makeHandle(true);
  };
}

const acquireTemplatePhaseSlot = createTemplatePhaseGate(MAX_CONCURRENT_TEMPLATE_PHASES);

export async function runProvisioningTransaction(
  db: CreateWorkspaceClient,
  sql: string,
  params?: Record<string, unknown>,
  maxAttempts?: number,
): Promise<unknown> {
  return retryAtomicConflict(() => db.query(sql, params), undefined, maxAttempts,
    Math.min(PROVISIONING_QUERY_TIMEOUT_MS, db.budget?.remaining() ?? Infinity));
}

function budgetedClient(client: CreateWorkspaceClient, budget: ProvisioningBudget, serialize: ReturnType<typeof serializeProvisioningQueries>): CreateWorkspaceClient {
  return {
    budget,
    query: (sql, vars) => budget.run(signal => serialize(async () => {
      signal.throwIfAborted();
      const result = client.query(sql, vars);
      if ("signal" in result && typeof result.signal === "function") return result.signal(signal);
      return result;
    })),
  };
}

function isFenceLost(cause: unknown): boolean {
  return errorMessage(cause).includes("workspace-provisioning-fence-lost");
}

function isDatabaseUnverified(cause: unknown): boolean {
  return errorMessage(cause).includes("workspace-provisioning-database-unverified");
}

type ProvisioningExecution = { pool: boolean; operation: string; execution: string; trial?: ExplicitResourceSource["trial"] };
export type ProvisioningSystemWrite = (db: CreateWorkspaceClient, sql: string, vars: Record<string, unknown>) => Promise<unknown>;

const TRIAL_FENCE = `
  IF $trialClaim != NONE {
    LET $claims = (UPDATE $trialClaim SET lease = $trialLease
      WHERE lease = $trialLease AND lease_until > time::now() AND state = "provisioning" RETURN AFTER);
    IF array::len($claims) != 1 { THROW "workspace-provisioning-fence-lost"; };
  };
`;
const OWNERSHIP_PREDICATE = `
  provisioning_operation = $operation AND provisioning_execution = $execution
  AND provisioning_lease_until > time::now()
  AND status INSIDE ["provisioning", "provisioning_error"] AND provisioning_stage != "completed"
`;
const WORKSPACE_FENCE = `
  ${TRIAL_FENCE}
  LET $owned = (UPDATE $workspace SET provisioning_execution = $execution
    WHERE ${OWNERSHIP_PREDICATE} RETURN AFTER);
  IF array::len($owned) != 1 { THROW "workspace-provisioning-fence-lost"; };
`;
const PHYSICAL_OWNERSHIP = `
  LET $catalog = (INFO FOR NS STRUCTURE);
  LET $db = $catalog.databases[WHERE name = $owned[0].db_name][0];
  LET $ownsPhysical = $db != NONE AND $owned[0].provisioning_database_marker != NONE
    AND $db.comment = $owned[0].provisioning_database_marker AND $db.id = $owned[0].provisioning_database_id;
`;

function fenceParams(ownership: ProvisioningExecution) {
  return {
    operation: ownership.operation,
    execution: ownership.execution,
    trialClaim: toSurrealNone(ownership.trial ? new StringRecordId(ownership.trial.claimId) : null),
    trialLease: toSurrealNone(ownership.trial?.leaseId),
  };
}

/** 归属失效时逐项记录判定条件：全部成立说明围栏误报，否则能看出是到期还是被接手。只读，失败不影响原结果。 */
async function reportOwnershipLoss(systemDb: CreateWorkspaceClient, workspace: ProvisioningWorkspaceRecord, ownership: ProvisioningExecution): Promise<void> {
  const facts = await systemDb.query(`
    SELECT status, provisioning_stage AS stage, provisioning_operation = $operation AS same_operation,
      provisioning_execution = $execution AS same_execution, provisioning_lease_until > time::now() AS lease_valid,
      <string>provisioning_lease_until AS lease_until, <string>time::now() AS checked_at,
      $trialClaim = NONE OR (SELECT VALUE lease = $trialLease AND lease_until > time::now() AND state = "provisioning"
        FROM ONLY $trialClaim) AS trial_owned
    FROM ONLY $workspace;`, { ...fenceParams(ownership), workspace: workspace.id })
    .then(firstRow, () => "unavailable");
  console.warn("[provisioning] ownership lost", { dbName: workspace.dbName, facts: facts ?? "missing" });
}

function assertProvisioningOwnership(systemDb: CreateWorkspaceClient, workspace: ProvisioningWorkspaceRecord, ownership: ProvisioningExecution) {
  return runProvisioningTransaction(systemDb, `
    BEGIN TRANSACTION;
    ${WORKSPACE_FENCE}
    ${PHYSICAL_OWNERSHIP}
    IF !$ownsPhysical { THROW "workspace-provisioning-database-unverified"; };
    COMMIT TRANSACTION;
  `, { ...fenceParams(ownership), workspace: workspace.id, dbName: workspace.dbName });
}

function releaseProvisioningExecution(systemDb: CreateWorkspaceClient, workspace: ProvisioningWorkspaceRecord, ownership: ProvisioningExecution) {
  return runProvisioningTransaction(systemDb, `
    UPDATE $workspace SET provisioning_lease_until = NONE WHERE ${OWNERSHIP_PREDICATE};
  `, { ...fenceParams(ownership), workspace: workspace.id });
}

function fencedWrite(workspace: ProvisioningWorkspaceRecord, ownership: ProvisioningExecution, database = SYSTEM_DATABASE): ProvisioningSystemWrite {
  if (!/^[a-z0-9_]+$/u.test(database)) throw new Error("invalid provisioning database name");
  return async (db, sql, vars) => {
    const params = { ...vars, ...fenceParams(ownership), workspace: workspace.id };
    const transactional = /^\s*BEGIN(?: TRANSACTION)?;/iu.test(sql);
    const body = transactional ? sql.replace(/^\s*BEGIN(?: TRANSACTION)?;|COMMIT(?: TRANSACTION)?;\s*$/giu, "") : sql;
    const prefix = `
      BEGIN TRANSACTION;
      USE DB ${SYSTEM_DATABASE};
      ${WORKSPACE_FENCE}
      ${PHYSICAL_OWNERSHIP}
      IF !$ownsPhysical { THROW "workspace-provisioning-database-unverified"; };
      USE DB ${database};`;
    const result = await db.query(`${prefix}
      ${body}
      COMMIT TRANSACTION;
    `, params);
    if (!Array.isArray(result)) return result;
    // IF-body statements return one result for the entire IF, not one per semicolon.
    const payload = result.slice(10, -1);
    return transactional ? [undefined, ...payload, undefined] : payload;
  };
}

function unknownOutcome(cause: unknown): boolean {
  return cause instanceof AtomicConflictTimeout || (cause instanceof TrialDeliveryStageError && cause.outcome === "timeout");
}

async function compensateProvisioning(
  systemDb: CreateWorkspaceClient,
  workspace: ProvisioningWorkspaceRecord,
  ownership: ProvisioningExecution,
  reason: "transaction-conflict" | "quota-definition-failed",
) {
  const { dbName } = workspace;
  if (!/^ws_[a-z0-9_]+$/u.test(dbName)) throw new Error("invalid provisioning database name");
  if (reason === "quota-definition-failed") {
    // An origin restart between unblocking REMOVE and deleting the database
    // must never resume the now writable workspace.
    await runProvisioningTransaction(systemDb, `
      BEGIN TRANSACTION;
      ${WORKSPACE_FENCE}
      ${PHYSICAL_OWNERSHIP}
      IF !$ownsPhysical { THROW "workspace-provisioning-database-unverified"; };
      UPDATE $workspace SET status = "provisioning_error", provisioning_error_code = $errorCode;
      COMMIT TRANSACTION;`, { ...fenceParams(ownership), workspace: workspace.id, errorCode: WORKSPACE_QUOTA_DEFINITION_FAILED });
  }
  await compensateWithLedgerRecovery(systemDb, dbName,
    () => assertProvisioningOwnership(systemDb, workspace, ownership),
    () => runProvisioningTransaction(systemDb, `
        BEGIN TRANSACTION;
        ${WORKSPACE_FENCE}
        ${PHYSICAL_OWNERSHIP}
        IF $ownsPhysical {
          LET $compensation = (CREATE ONLY workspace_provisioning_compensation CONTENT {
            workspace: $workspace, operation: $operation, execution: $execution, reason: $reason, db_name: $dbName
          });
          UPDATE $workspace SET provisioning_compensation = $compensation.id;
          REMOVE DATABASE ${dbName};
          DELETE user_workspace_index WHERE workspace = $workspace;
          DELETE quota_policy_projection WHERE workspace = $workspace;
          DELETE resource_entitlement WHERE workspace = $workspace;
          DELETE workspace_quota_runtime WHERE workspace = $workspace;
          DELETE quota_subscription_item WHERE workspace = $workspace;
          DELETE $subscription;
          DELETE $workspace;
        };
        COMMIT TRANSACTION;
      `, {
        ...fenceParams(ownership),
        workspace: workspace.id,
        dbName, reason,
        subscription: new StringRecordId(`quota_subscription:provision_${dbName}`),
      }),
  );
}

type ProvisioningReservation = {
  workspace?: ProvisioningWorkspaceRecord;
  trialDeliveryStarted?: boolean;
};

function defaultGenerateId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function rowCount(result: unknown): number {
  const rows = Array.isArray(result) ? result[0] : undefined;
  return Array.isArray(rows) ? rows.length : 0;
}

function firstRow(result: unknown): Record<string, unknown> | null {
  const rows = Array.isArray(result) ? result[0] : undefined;
  const row = Array.isArray(rows) ? rows[0] : rows;
  return typeof row === "object" && row !== null
    ? (row as Record<string, unknown>)
    : null;
}

function transactionRow(result: unknown): Record<string, unknown> | null {
  if (!Array.isArray(result)) return null;
  for (const statement of result) {
    const row = firstRow([statement]);
    if (row) return row;
  }
  return null;
}

function makeWorkspaceDbName(id: string): string {
  const dbName = `ws_${id}`;
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error("generated workspace db name is invalid");
  }
  return dbName;
}

function asRecordId(value: unknown, fallback: string): StringRecordId {
  if (value instanceof StringRecordId) return value;
  if (typeof value === "string" && value.length > 0) {
    return new StringRecordId(value);
  }
  if (typeof value === "object" && value !== null && "toString" in value) {
    return new StringRecordId(String(value));
  }
  return new StringRecordId(fallback);
}

function provisioningWorkspaceFromRow(
  row: Record<string, unknown>,
  fallback: {
    dbName: string;
    slug: string;
    name: string;
    ownerSubject: string;
  },
): ProvisioningWorkspaceRecord {
  const status =
    row.status === "active" || row.status === "provisioning_error"
      ? row.status
      : "provisioning";
  const quotaMigrationState =
    row.quota_migration_state === "native_applied"
    || row.quota_migration_state === "native_policy_active"
    || row.quota_migration_state === "native_verified"
    || row.quota_migration_state === "cleanup_done"
      ? row.quota_migration_state
      : "not_started";
  return {
    discardOnly: row.provisioning_error_code === WORKSPACE_QUOTA_DEFINITION_FAILED,
    poolVersion: typeof row.provisioning_pool_version === "number" ? row.provisioning_pool_version : undefined,
    id: asRecordId(row.id, `workspace:${fallback.dbName}`),
    dbName: typeof row.db_name === "string" ? row.db_name : fallback.dbName,
    slug: typeof row.slug === "string" ? row.slug : fallback.slug,
    name: typeof row.name === "string" ? row.name : fallback.name,
    ownerSubject:
      typeof row.owner_subject === "string"
        ? row.owner_subject
        : fallback.ownerSubject,
    status,
    stage:
      typeof row.provisioning_stage === "string"
        ? (row.provisioning_stage as ProvisioningStage)
        : "reserved",
    quotaMigrationState,
    desiredEntitlement:
      row.desired_entitlement === undefined
        ? undefined
        : asRecordId(row.desired_entitlement, "resource_entitlement:unknown"),
    appliedEntitlement:
      row.applied_entitlement === undefined
        ? undefined
        : asRecordId(row.applied_entitlement, "resource_entitlement:unknown"),
    desiredQuotaProjection:
      row.desired_quota_projection === undefined
        ? undefined
        : asRecordId(row.desired_quota_projection, "quota_policy_projection:unknown"),
    appliedQuotaProjection:
      row.applied_quota_projection === undefined
        ? undefined
        : asRecordId(row.applied_quota_projection, "quota_policy_projection:unknown"),
    legacyCleanupAfter:
      row.legacy_cleanup_after instanceof DateTime
        ? row.legacy_cleanup_after
        : typeof row.legacy_cleanup_after === "string"
          ? new DateTime(row.legacy_cleanup_after)
          : undefined,
  };
}

function createSurrealControlPlane(
  systemDb: CreateWorkspaceClient,
  ownership: ProvisioningExecution,
): ProvisioningControlPlane {
  const trial = ownership.trial;
  const fence = fenceParams(ownership);
  return {
    async reserveWorkspace(input) {
      const fallback = {
        dbName: input.dbName,
        slug: input.slug,
        name: input.name,
        ownerSubject: input.ownerSubject,
      };
      const loadExistingBySlug = async () =>
        firstRow(
          await systemDb.query(
            `
              SELECT *
              FROM workspace
              WHERE slug = $slug
              LIMIT 1;
            `,
            { slug: input.slug },
          ),
        );

      const resume = async (existing: Record<string, unknown> | null): ReturnType<ProvisioningControlPlane["reserveWorkspace"]> => {
        if (!existing || existing.owner_subject !== input.ownerSubject
          || existing.status !== "provisioning" && existing.status !== "provisioning_error") return { kind: "slug-conflict" };
        const workspace = provisioningWorkspaceFromRow(existing, fallback);
        if (existing.provisioning_operation == null) return { kind: "legacy-provisioning", dbName: workspace.dbName };
        if (existing.provisioning_operation !== ownership.operation) return { kind: "slug-conflict" };
        const result = await runProvisioningTransaction(systemDb, `
          BEGIN TRANSACTION;
          ${TRIAL_FENCE}
          UPDATE $workspace SET provisioning_execution = $execution, provisioning_lease_until = time::now() + ${PROVISIONING_LEASE_TTL_SQL}
            WHERE provisioning_operation = $operation AND status INSIDE ["provisioning", "provisioning_error"]
              AND provisioning_stage != "completed" AND (provisioning_lease_until = NONE OR provisioning_lease_until <= time::now())
            RETURN AFTER;
          COMMIT TRANSACTION;
        `, { ...fence, workspace: workspace.id });
        const row = transactionRow(result);
        if (!row) throw new WorkspaceProvisioningOwnershipLost(new Error("workspace-provisioning-in-progress"));
        return { kind: "reserved", workspace: provisioningWorkspaceFromRow(row, fallback), resumed: true };
      };

      try {
        const snapshot = ownership.pool
          ? await reservationSnapshot(systemDb, input.slug, input.ownerSubject, input.dbName) : undefined;
        const existing = snapshot ? firstRow(snapshot.existing) : await loadExistingBySlug();
        if (existing) return await resume(existing);

        // 创建者是未到期的测试主体 → workspace 带同样的到期时间，reaper 统一回收。
        const testSubjectRows = snapshot?.testSubjects ?? await systemDb.query(
          `SELECT expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
          { subject: input.ownerSubject },
        );
        const testSubjectExpiry = (firstRow(testSubjectRows) as
          { expires_at?: string; origin?: string } | undefined) ?? null;

        const dbNameResult = snapshot?.conflicts ?? await systemDb.query(
          "SELECT VALUE id FROM workspace WHERE db_name = $dbName LIMIT 1;",
          { dbName: input.dbName },
        );
        if (rowCount(dbNameResult) > 0) return { kind: "db-name-conflict" };

        // A managed invitation creates test_subject only after the saga succeeds.
        // Bind to the persisted invitation and IdP owner, never to an email prefix.
        const invite = /^ops_invitation:[a-f0-9]{40}$/u.test(ownership.operation)
          ? new StringRecordId(ownership.operation) : undefined;
        const reserve = (slot?: Reserve) => runProvisioningTransaction(systemDb,
          `
            BEGIN TRANSACTION;
            ${TRIAL_FENCE}
            LET $catalog = (INFO FOR NS STRUCTURE);
            ${slot ? claimReserveSql(slot.db_name) : 'IF $catalog.databases[WHERE name = $dbName][0] != NONE { THROW "workspace-db-conflict"; };'}
            ${invite ? `LET $qa = (SELECT created_at, test_kit_ttl_hours, operator_subject FROM $invite WHERE test_kit_managed = true
              AND test_kit_purged_at = NONE AND test_kit_adopted_at = NONE
              AND idp_user_id = $subject AND workspace_slug = $slug)[0];` : ""}
            CREATE ONLY workspace CONTENT {
              db_name: $dbName,
              ${slot ? `provisioning_database_marker: $marker, provisioning_database_id: $physicalId,
                provisioning_pool_version: $poolVersion,` : ""}
              owner_subject: $subject,
              slug: $slug,
              name: $name,
              status: "provisioning",
              provisioning_stage: "reserved",
              provisioning_operation: $operation,
              provisioning_execution: $execution,
              provisioning_lease_until: time::now() + ${PROVISIONING_LEASE_TTL_SQL},
              quota_migration_state: "not_started",
              test_expires_at: ${invite ? "IF $qa != NONE { $qa.created_at + duration::from_millis(($qa.test_kit_ttl_hours ?? 48) * 3600000) } ELSE { $testExpiresAt }" : "$testExpiresAt"},
              test_origin: ${invite ? 'IF $qa != NONE { "test-kit:" + $qa.operator_subject } ELSE { $testOrigin }' : "$testOrigin"}
            };
            COMMIT TRANSACTION;
          `,
          {
            ...fence,
            dbName: slot?.db_name ?? input.dbName,
            ...(slot ? { marker: slot.marker, physicalId: slot.physical_id, poolVersion: slot.version } : {}),
            subject: input.ownerSubject,
            slug: input.slug,
            name: input.name,
            ...(invite ? { invite } : {}),
            testExpiresAt: toSurrealNone(testSubjectExpiry?.expires_at ?? null),
            testOrigin: toSurrealNone(testSubjectExpiry?.origin ?? null),
          },
        );
        const started = performance.now();
        let claimed: unknown;
        if (snapshot) {
          const available = snapshot.slots;
          for (const slot of available) {
            try {
              claimed = await reserve(slot);
              break;
            } catch (error) {
              if (String(error).includes("reserve-unavailable")) await quarantineReserve(systemDb, slot);
              else if (!isAtomicConflict(error)) throw error;
            }
          }
          console.info("[reserve] claim", {
            slug: input.slug, count: available.length, fallback: !claimed, elapsedMs: Math.round(performance.now() - started),
          });
        }
        const result = claimed ?? await reserve();
        // USE DB 也会返回对象，CREATE ONLY 是提交前最后一个结果。
        const row = transactionRow(claimed && Array.isArray(result) ? [...result].reverse() : result);
        if (!row) {
          throw new Error("workspace reserve returned no row");
        }
        return {
          kind: "reserved",
          workspace: provisioningWorkspaceFromRow(row, fallback),
          resumed: false,
        };
      } catch (cause) {
        if (isSlugConflict(cause)) {
          return await resume(await loadExistingBySlug());
        }
        if (isDbNameConflict(cause)) return { kind: "db-name-conflict" };
        throw cause;
      }
    },

    async loadPlan(planKey, revisionId) {
      const result = await systemDb.query(
        `
          SELECT id, active_revision
          FROM quota_plan
          WHERE plan_key = $planKey AND status = "active"
          LIMIT 1;
        `,
        { planKey },
      );
      const planRow = firstRow(result);
      // 套餐不存在一律拒绝——即使给了 revisionId 也不能用别的套餐的修订顶上。
      if (!planRow) return null;

      const revisionResult = await systemDb.query(
        "SELECT * FROM ONLY $revision;",
        { revision: revisionId ? new StringRecordId(revisionId) : planRow.active_revision },
      );
      const revisionRow = firstRow(revisionResult);
      if (!revisionRow) return null;
      // 修订必须属于该套餐：修订缺 plan 链接或指向别的套餐都按 plan not found 处理。
      const revisionPlanId = (revisionRow.plan as { toString(): string } | undefined)?.toString();
      if (revisionPlanId !== String(planRow.id)) return null;

      const planRevision: EntitlementPlanRevision = {
        id: asRecordId(revisionRow.id, `quota_plan_revision:${planKey}_v1`),
        template_kind: revisionRow.template_kind as EntitlementPlanRevision["template_kind"],
        rules: (revisionRow.rules ?? []) as ProductQuotaRule[],
      };
      const lookup: ProvisioningPlanLookup = {
        planRevision,
        rules: planRevision.rules,
      };
      return lookup;
    },

    async persistResourceSource(input) {
      const loadExistingCandidate = async (): Promise<EntitlementBaseCandidate | null> => {
        const itemResult = await systemDb.query(
          `
            SELECT * FROM quota_subscription_item
            WHERE workspace = $workspace
              AND status = "active"
            LIMIT 1;
          `,
          { workspace: input.workspace.id },
        );
        const itemRow = firstRow(itemResult);
        if (!itemRow) return null;
        if (
          asRecordId(
            itemRow.plan_revision,
            "quota_plan_revision:unknown",
          ).toString() !== input.planRevision.id.toString()
        ) {
          throw new Error(
            "existing provisioning source does not match requested plan revision",
          );
        }
        const subResult = await systemDb.query(
          "SELECT * FROM ONLY $subscription;",
          { subscription: itemRow.subscription },
        );
        const subRow = firstRow(subResult);
        if (!subRow) {
          throw new Error("provisioning subscription item has no subscription");
        }
        if (input.trial && (
          String(subRow.billing_account) !== input.trial.billingAccountId
          || subRow.status !== "trialing"
          || String(itemRow.product_plan_revision) !== input.trial.productRevisionId
          || toIsoDateTimeString(subRow.trial_start) !== input.trial.startsAt
          || toIsoDateTimeString(subRow.trial_end) !== input.trial.endsAt
          || toIsoDateTimeString(itemRow.effective_until) !== input.trial.endsAt
        )) throw new Error("existing-trial-source-does-not-match-claim");
        const asOptionalDateTime = (value: unknown): DateTime | undefined => {
          if (value instanceof DateTime) return value;
          if (typeof value === "string") return new DateTime(value);
          return undefined;
        };
        return {
          subscription: {
            id: asRecordId(subRow.id, "quota_subscription:unknown"),
            billing_account: asRecordId(
              subRow.billing_account,
              "billing_account:unknown",
            ),
            source:
              subRow.source as EntitlementBaseCandidate["subscription"]["source"],
            status:
              subRow.status as EntitlementBaseCandidate["subscription"]["status"],
            trial_start: asOptionalDateTime(subRow.trial_start),
            trial_end: asOptionalDateTime(subRow.trial_end),
          },
          item: {
            id: asRecordId(itemRow.id, "quota_subscription_item:unknown"),
            subscription: asRecordId(
              itemRow.subscription,
              "quota_subscription:unknown",
            ),
            workspace: input.workspace.id,
            plan_revision: input.planRevision.id,
            status: "active",
            effective_from:
              asOptionalDateTime(itemRow.effective_from) ?? DateTime.now(),
            effective_until: asOptionalDateTime(itemRow.effective_until),
          },
          planRevision: input.planRevision,
        };
      };

      const existing = await loadExistingCandidate();
      if (existing) return existing;

      const accountKey = `personal:${input.ownerSubject}`;
      if (input.sourceKind === "trial" && !input.trial) throw new Error("explicit-pro-trial-claim-required");
      const subscriptionSource =
        input.sourceKind === "trial"
          ? "manual"
          : input.sourceKind === "paid"
            ? "provider"
            : input.sourceKind;

      await runProvisioningTransaction(systemDb,
        `
          BEGIN TRANSACTION;
          ${WORKSPACE_FENCE}

          LET $billing = IF $billingAccount != NONE {
            SELECT * FROM ONLY $billingAccount
          } ELSE { (
            INSERT INTO billing_account {
              account_key: $accountKey,
              name: $accountName,
              kind: "personal",
              status: "active"
            }
            ON DUPLICATE KEY UPDATE
              name = $accountName,
              status = "active"
          )[0] };

          IF $billingAccount = NONE { INSERT INTO billing_account_member {
            billing_account: $billing.id,
            subject: $subject,
            role: "owner",
            status: "active"
          }
          ON DUPLICATE KEY UPDATE role = "owner", status = "active"; };

          LET $subscription = CREATE ONLY type::record(
            "quota_subscription",
            $subscriptionKey
          ) CONTENT {
            billing_account: $billing.id,
            source: $subscriptionSource,
            status: $subscriptionStatus,
            revision: 1,
            trial_start: $trialStart,
            trial_end: $trialEnd,
            correlation_id: $correlationId
          };

          CREATE ONLY type::record(
            "quota_subscription_item",
            $itemKey
          ) CONTENT {
            subscription: $subscription.id,
            workspace: $workspace,
            plan_revision: $planRevision,
            product_plan_revision: $productRevision,
            effective_until: $trialEnd,
            revision: 1,
            status: "active",
            effective_from: $effectiveAt,
            correlation_id: $correlationId,
            causation_id: $correlationId
          };

          COMMIT TRANSACTION;
        `,
        {
          ...fence,
          billingAccount: toSurrealNone(input.trial ? new StringRecordId(input.trial.billingAccountId) : null),
          productRevision: toSurrealNone(input.trial ? new StringRecordId(input.trial.productRevisionId) : null),
          accountKey,
          accountName: input.email || input.ownerSubject,
          subject: input.ownerSubject,
          subscriptionSource,
          subscriptionStatus: input.sourceKind === "trial" ? "trialing" : "active",
          trialStart:
            input.trial ? new DateTime(input.trial.startsAt) : undefined,
          trialEnd: input.trial ? new DateTime(input.trial.endsAt) : undefined,
          effectiveAt: input.trial ? new DateTime(input.trial.startsAt) : input.effectiveAt,
          correlationId: input.correlationId,
          subscriptionKey: `provision_${input.workspace.dbName}`,
          itemKey: `provision_${input.workspace.dbName}`,
          workspace: input.workspace.id,
          planRevision: input.planRevision.id,
        },
      );

      const persisted = await loadExistingCandidate();
      if (!persisted) {
        throw new Error("failed to persist subscription item for provisioning");
      }
      return persisted;
    },

    async persistEntitlementAndProjection(input) {
      const entitlement = input.entitlement;
      const projection = input.projection;
      const existingResult = await systemDb.query(
        `
          SELECT id FROM ONLY $entitlementId;
          SELECT id, canonical_digest FROM ONLY $projectionId;
        `,
        {
          entitlementId: entitlement.id,
          projectionId: projection.id,
        },
      );
      const existingEntitlementRows = Array.isArray(existingResult)
        ? existingResult[0]
        : undefined;
      const existingProjectionRows = Array.isArray(existingResult)
        ? existingResult[1]
        : undefined;
      const existingEntitlement = Array.isArray(existingEntitlementRows)
        ? existingEntitlementRows[0]
        : existingEntitlementRows;
      const existingProjection = Array.isArray(existingProjectionRows)
        ? existingProjectionRows[0]
        : existingProjectionRows;
      if (existingEntitlement && existingProjection) {
        if (
          typeof existingProjection === "object"
          && existingProjection !== null
          && "canonical_digest" in existingProjection
          && existingProjection.canonical_digest
            !== projection.canonical_digest
        ) {
          throw new Error(
            "existing provisioning projection digest does not match",
          );
        }
        return {
          entitlementId: entitlement.id,
          projectionId: projection.id,
        };
      }
      if (existingEntitlement || existingProjection) {
        throw new Error(
          "partial provisioning entitlement/projection state requires operator repair",
        );
      }

      await runProvisioningTransaction(systemDb,
        `
          BEGIN TRANSACTION;
          ${WORKSPACE_FENCE}

            CREATE $entitlementId CONTENT $entitlement;
            CREATE $projectionId CONTENT $projection;
            CREATE entitlement_operation CONTENT {
              workspace: $workspace,
              operation_kind: "workspace_provisioning",
              outcome: "succeeded",
              entitlement: $entitlementId,
              projection: $projectionId,
              idempotency_key: $idempotencyKey,
              actor_kind: "system",
              actor_subject: $actor,
              effective_at: time::now(),
              correlation_id: $correlationId,
              causation_id: $causationId
            };
            LET $runtime = (
              SELECT VALUE id
              FROM workspace_quota_runtime
              WHERE workspace = $workspace
              LIMIT 1
            )[0];
            IF $runtime = NONE {
              CREATE workspace_quota_runtime CONTENT {
                workspace: $workspace,
                sync_state: "pending",
                service_mode: $serviceMode,
                quota_compliance: "unknown",
                capacity_state: "unknown",
                auto_reconcile: true,
                usage_trusted: false
              };
            } ELSE {
              UPDATE $runtime SET
                sync_state = "pending",
                service_mode = $serviceMode,
                auto_reconcile = true;
            };
            UPDATE $workspace SET
              desired_entitlement = $entitlementId,
              desired_quota_projection = $projectionId;

          COMMIT TRANSACTION;
        `,
        {
          ...fence,
          entitlementId: entitlement.id,
          projectionId: projection.id,
          entitlement: {
            workspace: entitlement.workspace,
            revision: entitlement.revision,
            source_type: entitlement.source_type,
            subscription_item: entitlement.subscription_item,
            plan_revision: entitlement.plan_revision,
            override_revision: entitlement.override_revision,
            service_mode: entitlement.service_mode,
            rules: entitlement.rules,
            source_digest: entitlement.source_digest,
            effective_at: entitlement.effective_at,
            effective_until: entitlement.effective_until,
            correlation_id: entitlement.correlation_id,
            causation_id: entitlement.causation_id,
          },
          projection: {
            workspace: projection.workspace,
            entitlement: projection.entitlement,
            revision: projection.revision,
            compiler_version: projection.compiler_version,
            native_capability: projection.native_capability,
            native_contract_major: projection.native_contract_major,
            info_format_version: projection.info_format_version,
            rules: projection.rules,
            rule_labels: projection.rule_labels,
            canonical_digest: projection.canonical_digest,
            correlation_id: projection.correlation_id,
            causation_id: projection.causation_id,
          },
          workspace: input.workspace.id,
          idempotencyKey: `provision:${input.workspace.id}:${projection.id}`,
          actor: input.workspace.ownerSubject,
          correlationId: input.correlationId,
          causationId: entitlement.id.toString(),
          serviceMode: entitlement.service_mode,
        },
      );

      return {
        entitlementId: entitlement.id,
        projectionId: projection.id,
      };
    },

    async markStage(input) {
      const stages: ProvisioningStage[] = ["reserved", "entitlement_resolved", "policy_applied",
        "template_applied", "owner_seeded", "index_ready", "completed"];
      await runProvisioningTransaction(systemDb,
        `
          BEGIN;
          ${WORKSPACE_FENCE}
          IF $status = "active" {
            ${PHYSICAL_OWNERSHIP}
            IF !$ownsPhysical { THROW "workspace-provisioning-database-unverified"; };
          };
          IF $activateTrial {
            LET $claim = (SELECT * FROM ONLY $trialClaim);
            IF $claim = NONE OR $claim.state != "provisioning" OR $claim.lease != $trialLease
              OR $claim.lease_until <= time::now() OR $claim.ends_at <= time::now() {
              THROW "trial-activation-fence-lost";
            };
            LET $authorized = (SELECT id FROM billing_account_member WHERE billing_account = $claim.billing_account
              AND subject = $claim.subject AND status = "active" AND role INSIDE ["owner", "admin"]
              AND billing_account.status = "active" LIMIT 1)[0];
            IF $authorized = NONE { THROW "trial-billing-authority-revoked"; };
            LET $consumed = (UPDATE pro_trial_eligibility SET
              enabled = false, consumed_at = time::now(), consumed_workspace = $workspace
              WHERE billing_account = $claim.billing_account AND enabled = true RETURN VALUE id)[0];
            IF $consumed = NONE { THROW "trial-billing-authority-revoked"; };
          };
          UPDATE $workspace SET
            provisioning_stage = IF provisioning_stage INSIDE $earlierStages THEN $stage ELSE provisioning_stage END,
            status = IF $status = "active" OR $status = "provisioning_error" THEN $status ELSE status END,
            quota_migration_state = IF $quotaMigrationState != NONE AND quota_migration_state INSIDE $earlierQuotaStates
              THEN $quotaMigrationState ELSE quota_migration_state END,
            provisioning_error_code = $errorCode,
            provisioning_error = $error,
            desired_entitlement = IF $desiredEntitlement = NONE THEN desired_entitlement ELSE $desiredEntitlement END,
            applied_entitlement = IF $appliedEntitlement = NONE THEN applied_entitlement ELSE $appliedEntitlement END,
            desired_quota_projection = IF $desiredQuotaProjection = NONE THEN desired_quota_projection ELSE $desiredQuotaProjection END,
            applied_quota_projection = IF $appliedQuotaProjection = NONE THEN applied_quota_projection ELSE $appliedQuotaProjection END,
            legacy_cleanup_after = IF $legacyCleanupAfter = NONE THEN legacy_cleanup_after ELSE $legacyCleanupAfter END,
            updated_at = time::now();
          IF $activateTrial {
            UPDATE $trialClaim SET state = "active", lease = NONE, lease_until = NONE;
          };
          ${trial && input.stage === "completed" && input.status === "active" ? workspaceWriteStateProjectionSql("$workspace") : ""}
          COMMIT;
        `,
        {
          ...fence,
          activateTrial: Boolean(trial && input.stage === "completed" && input.status === "active"),
          workspace: input.workspaceId,
          stage: input.stage,
          earlierStages: stages.slice(0, stages.indexOf(input.stage)),
          earlierQuotaStates: input.quotaMigrationState === "cleanup_done" ? ["not_started", "native_applied", "native_verified"]
            : input.quotaMigrationState === "native_verified" ? ["not_started", "native_applied"]
              : input.quotaMigrationState === "native_applied" ? ["not_started"] : [],
          status: toSurrealNone(input.status),
          quotaMigrationState: toSurrealNone(input.quotaMigrationState),
          errorCode: toSurrealNone(input.errorCode),
          error: toSurrealNone(input.error),
          desiredEntitlement: toSurrealNone(input.desiredEntitlement),
          appliedEntitlement: toSurrealNone(input.appliedEntitlement),
          desiredQuotaProjection: toSurrealNone(input.desiredQuotaProjection),
          appliedQuotaProjection: toSurrealNone(input.appliedQuotaProjection),
          legacyCleanupAfter: toSurrealNone(input.legacyCleanupAfter),
        },
      );
    },

    async markAppliedFromNative(input) {
      await runProvisioningTransaction(systemDb,
        `
          BEGIN;
          ${WORKSPACE_FENCE}
          UPDATE $workspace SET
            applied_entitlement = $entitlementId,
            applied_quota_projection = $projectionId,
            desired_entitlement = $entitlementId,
            desired_quota_projection = $projectionId,
            updated_at = time::now();
          LET $runtime = (
            SELECT VALUE id
            FROM workspace_quota_runtime
            WHERE workspace = $workspace
            LIMIT 1
          )[0];
          IF $runtime = NONE {
            CREATE workspace_quota_runtime CONTENT {
              workspace: $workspace,
              sync_state: "in_sync",
              service_mode: "standard",
              quota_compliance: "compliant",
              capacity_state: "normal",
              auto_reconcile: true,
              last_native_audit_at: time::now(),
              native_observed_at: time::now(),
              native_observed_generation: $generation,
              native_observed_digest: $digest,
              ledger_state: $ledgerState,
              usage_trusted: $usageTrusted
            };
          } ELSE {
            UPDATE $runtime SET
              sync_state = "in_sync",
              service_mode = "standard",
              quota_compliance = "compliant",
              capacity_state = "normal",
              auto_reconcile = true,
              last_native_audit_at = time::now(),
              native_observed_at = time::now(),
              native_observed_generation = $generation,
              native_observed_digest = $digest,
              ledger_state = $ledgerState,
              usage_trusted = $usageTrusted;
          };
          COMMIT;
        `,
        {
          ...fence,
          workspace: input.workspaceId,
          entitlementId: input.entitlementId,
          projectionId: input.projectionId,
          generation: toSurrealNone(input.generation),
          digest: input.digest,
          ledgerState: input.ledgerState,
          usageTrusted: input.usageTrusted,
        },
      );
    },

    async createPhysicalDatabase(dbName, _resumed, workspace) {
      if (!workspace || !/^ws_[a-z0-9_]+$/u.test(dbName)) throw new Error("invalid provisioning database");
      await runProvisioningTransaction(systemDb, `
        BEGIN TRANSACTION;
        ${WORKSPACE_FENCE}
        ${PHYSICAL_OWNERSHIP}
        IF !$ownsPhysical {
          IF $db != NONE OR $owned[0].provisioning_database_marker != NONE {
            THROW "workspace-provisioning-database-unverified";
          };
          DEFINE DATABASE ${dbName} COMMENT $marker;
          LET $createdCatalog = (INFO FOR NS STRUCTURE);
          LET $created = $createdCatalog.databases[WHERE name = $dbName][0];
          IF $created = NONE OR $created.comment != $marker { THROW "workspace-provisioning-database-unverified"; };
          UPDATE $workspace SET provisioning_database_id = $created.id, provisioning_database_marker = $marker;
        };
        COMMIT TRANSACTION;
      `, { ...fence, workspace: workspace.id, dbName, marker: crypto.randomUUID() });
      return { kind: "created" };
    },

  };
}

export function createWorkspaceCreator(
  options: CreateWorkspaceCreatorOptions = {},
): WorkspaceCreator {
  const idpTokenScopeAdapter =
    options.idpTokenScopeAdapter ?? createIdpTokenScopeAdapter();
  const loadScripts =
    options.loadTemplateScripts
    ?? (() => loadTemplateScriptsDefault({ oidcJwksUrl: env.OIDC_JWKS_URL }));
  const loadPackScripts =
    options.loadTemplatePackScripts
    ?? (() =>
      loadTemplatePackScriptsDefault({ selectedPacks: env.WORKSPACE_TEMPLATE_PACKS }));
  const generateId = options.generateId ?? defaultGenerateId;
  const namespace = options.namespace ?? env.SURREAL_NS;
  const injectedGetDbSession = options.getDbSession;
  const withDbSessions = injectedGetDbSession
    ? <T>(run: (get: CreateWorkspaceSessionFactory) => Promise<T>) => run(injectedGetDbSession)
    : withRootDatabaseSessions;
  const engineCapabilities = options.engineCapabilities ?? [
    NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName,
  ];

  return {
    async createWorkspace(input) {
      if (!input.resourceSource?.planKey?.trim()) {
        return {
          kind: "no-resource-source",
          code: "workspace-resource-source-required",
          message:
            "explicit resource source (planKey) is required; Plus is never implicit",
        };
      }

      const budget = input.budget ?? options.createBudget?.() ?? new ProvisioningBudget();
      const ownership: ProvisioningExecution = {
        pool: options.loadTemplateScripts === undefined && (options.useReserve ?? reserveEnabled()),
        operation: input.operationId ?? input.resourceSource.trial?.claimId ?? crypto.randomUUID(),
        execution: crypto.randomUUID(),
        trial: input.resourceSource.trial,
      };
      // 建库和应用模板共用本次开通的独占会话，不受空闲会话缓存淘汰影响。
      // 不用单个外层 budget.run 包裹全程：其 withDeadline 计时器在创建时启动，
      // resetDeadline 无法重置已经在跑的计时器，会在模板阶段中途按排队前Deadline
      // 误杀。预算约束由各操作级 budget.run/budgetedClient 执行：排队等待由
      // 排队前预算兜底（超时确定性取消、等待者移出队列），拿槽后重置Deadline，
      // 模板及之后阶段按全新预算计时。
      const leave = refillPriority.enter();
      return withDbSessions(async (openSession) => {
        const serialize = serializeProvisioningQueries();
        const getDbSession: CreateWorkspaceSessionFactory = async (database, ns) =>
          budgetedClient(await budget.run<CreateWorkspaceClient>(() => openSession(database, ns)), budget, serialize);
        const session = await budget.run<CreateWorkspaceClient>(() => openSession(SYSTEM_DATABASE, namespace));
        const systemDb = budgetedClient(session, budget, serialize);
        let target: ProvisioningWorkspaceRecord | undefined;
        let finished = false;
        const stopHeartbeat = options.controlPlane ? () => {} : startProvisioningHeartbeat(signal => serialize(async () => {
          signal.throwIfAborted();
          budget.remaining();
          if (finished || !target && !ownership.trial) return true;
          const result = await retryAtomicConflict(async () => {
            signal.throwIfAborted();
            const query = session.query(
              `BEGIN;
                IF $trialClaim != NONE {
                  LET $claims = (UPDATE $trialClaim SET lease_until = time::now() + ${PROVISIONING_LEASE_TTL_SQL}
                    WHERE lease = $trialLease AND lease_until > time::now() AND state = "provisioning" RETURN VALUE id);
                  IF array::len($claims) != 1 { THROW "workspace-provisioning-fence-lost"; };
                };
                IF $workspace != NONE {
                  LET $owned = (UPDATE $workspace SET provisioning_lease_until = time::now() + ${PROVISIONING_LEASE_TTL_SQL}
                    WHERE ${OWNERSHIP_PREDICATE} RETURN VALUE id);
                  IF array::len($owned) != 1 { THROW "workspace-provisioning-fence-lost"; };
                };
                RETURN { renewed: true };
                COMMIT;`,
              { ...fenceParams(ownership), workspace: toSurrealNone(target?.id) },
            );
            return "signal" in query && typeof query.signal === "function" ? await query.signal(signal) : await query;
          }, undefined, 6);
          return transactionRow(result)?.renewed === true;
        }), error => budget.loseLease(error), undefined, 35_000);

        try {
          for (let attempt = 0; attempt < MAX_DB_NAME_ATTEMPTS; attempt += 1) {
            target = undefined;
            const dbName = makeWorkspaceDbName(generateId());
            const reservation: ProvisioningReservation = {};
            let compensation: Promise<void> | undefined;
            const discardFailedDatabase = () => {
              const workspace = reservation.workspace;
              if (!workspace || options.controlPlane) return Promise.resolve();
              // A timed-out DEFINE can exhaust the caller deadline. Use the
              // original session and a fresh cleanup timeout, retaining all
              // execution, trial and physical-id guards. Never reuse this DB.
              stopHeartbeat();
              return compensation ??= compensateProvisioning(session, workspace, ownership, "quota-definition-failed");
            };
            const result = await tryCreateWorkspace({
              serialize,
              discardFailedDatabase,
              systemDb,
              getDbSession,
              namespace,
              input,
              dbName,
              loadScripts: () => budget.run(loadScripts),
              useAtomicTemplates: options.loadTemplateScripts === undefined,
              loadPackScripts: () => budget.run(loadPackScripts),
              idpTokenScopeAdapter,
              nativeQuotaClient: options.nativeQuotaClient,
              quotaStatementProbe: options.quotaStatementProbe,
              engineCapabilities,
              controlPlane: options.controlPlane,
              deliverTrial: options.deliverTrial,
              ownership,
              budget,
              onReserved: workspace => { target = workspace; },
              onActivated: () => { finished = true; stopHeartbeat(); },
            }, reservation).catch(async (cause: unknown) => {
              if (unknownOutcome(cause)) throw cause;
              const workspace = reservation.workspace;
              if (!isAtomicConflict(cause)) {
                if (workspace && !options.controlPlane && !isFenceLost(cause)) {
                  await releaseProvisioningExecution(systemDb, workspace, ownership);
                }
                if (isFenceLost(cause)) {
                  if (workspace && !options.controlPlane) await reportOwnershipLoss(systemDb, workspace, ownership);
                  throw new WorkspaceProvisioningOwnershipLost(cause);
                }
                throw cause;
              }
              if (workspace && !options.controlPlane) {
                try {
                  if (reservation.trialDeliveryStarted) {
                    await assertProvisioningOwnership(systemDb, workspace, ownership);
                    const catalog = firstRow(await runProvisioningTransaction(systemDb, "INFO FOR NS;"));
                    if (catalog?.databases && Object.hasOwn(catalog.databases, env.CONTENT_DATABASE)) {
                      const writeContent = fencedWrite(workspace, ownership, env.CONTENT_DATABASE);
                      await runProvisioningTransaction({
                        budget,
                        query: (sql, params) => writeContent(systemDb, sql, params ?? {}),
                      }, `
                        DELETE content_read_gate WHERE workspace_id = $dbName;
                        DELETE content_authorization_projection WHERE workspace_id = $dbName;
                      `, { dbName: workspace.dbName });
                    }
                  }
                  await compensateProvisioning(systemDb, workspace, ownership, "transaction-conflict");
                } catch (error) {
                  if (!isFenceLost(error) && !isDatabaseUnverified(error)) throw error;
                }
                await releaseProvisioningExecution(systemDb, workspace, ownership);
              }
              throw new WorkspaceProvisioningConflict(cause);
            });

            if (reservation.workspace && !options.controlPlane && result.kind === "provisioning_error"
                && result.code === WORKSPACE_QUOTA_DEFINITION_FAILED) {
              // An interrupted process can also leave a rebuilding ledger on entry.
              await (compensation ?? withProvisioningGate(session, "quota", discardFailedDatabase));
              return result;
            }
            if (reservation.workspace && !options.controlPlane && result.kind !== "created" && result.kind !== "scope-update-failed") {
              await releaseProvisioningExecution(systemDb, reservation.workspace, ownership);
            }
            if (result.kind !== "db-name-conflict") {
              return result;
            }
          }

          throw new Error(
            `workspace db_name allocation failed after ${MAX_DB_NAME_ATTEMPTS} attempts`,
          );
        } finally {
          stopHeartbeat();
        }
      }).finally(leave);
    },
  };
}

type TryCreateWorkspaceInput = {
  serialize: ReturnType<typeof serializeProvisioningQueries>;
  discardFailedDatabase: () => Promise<void>;
  onReserved: (workspace: ProvisioningWorkspaceRecord) => void;
  onActivated: () => void;
  systemDb: CreateWorkspaceClient;
  getDbSession: CreateWorkspaceSessionFactory;
  namespace: string;
  input: CreateWorkspaceInput;
  dbName: string;
  loadScripts: () => Promise<WorkspaceTemplateScript[]>;
  useAtomicTemplates: boolean;
  loadPackScripts: () => Promise<TemplatePackScript[]>;
  idpTokenScopeAdapter: IdpTokenScopeAdapter;
  nativeQuotaClient?: NativeQuotaClient;
  engineCapabilities: readonly string[];
  controlPlane?: ProvisioningControlPlane;
  quotaStatementProbe?: (sql: string) => Promise<void>;
  deliverTrial?: CreateWorkspaceCreatorOptions["deliverTrial"];
  ownership: ProvisioningExecution;
  budget: ProvisioningBudget;
};

type TryCreateWorkspaceResult =
  | CreateWorkspaceResult
  | { kind: "db-name-conflict" };

async function tryCreateWorkspace({
  serialize,
  discardFailedDatabase,
  systemDb,
  getDbSession,
  namespace,
  input,
  dbName,
  loadScripts,
  useAtomicTemplates,
  loadPackScripts,
  idpTokenScopeAdapter,
  nativeQuotaClient,
  engineCapabilities,
  controlPlane: injectedControlPlane,
  quotaStatementProbe,
  deliverTrial,
  ownership,
  budget,
  onReserved,
  onActivated,
}: TryCreateWorkspaceInput, reservation: ProvisioningReservation): Promise<TryCreateWorkspaceResult> {
  const onProgress = input.onProgress;
  const reportProgress = (progress: TrialJobProgress) => {
    if (!onProgress) return;
    const log = () => console.warn("[pro-trial] progress observer failed", { slug: input.slug, stage: progress.stage });
    try {
      void Promise.resolve(onProgress(progress)).catch(log);
    } catch {
      log();
    }
  };
  const controlPlane =
    injectedControlPlane
    ?? createSurrealControlPlane(systemDb, ownership);

  const quotaClient =
    nativeQuotaClient
    ?? new SurrealNativeQuotaClient({
      async query<T = unknown>(
        sql: string,
        params?: Record<string, unknown>,
      ): Promise<T> {
        const workspace = reservation.workspace;
        // fork 写栅栏排空模式（SURREAL_QUOTA_WRITE_FENCE_DRAIN，生产开启）拒绝写事务内的
        // 配额策略变更与 REBUILD——所有权核验与配额语句无法同事务原子化。拆成两步：
        // 先在写事务内核验围栏与物理归属（不含配额语句），再裸发配额语句。DEFINE/REBUILD
        // 可能分段提交。DEFINE 绝不重发。fork 在排空模式下对顶层配额语句自带独立栅栏与排空；saga 在每次调用后
        // 重新 assertOwned 并读回 digest/generation 核对，覆盖两步之间的让渡窗口。
        // INFO 同为裸发：保持「每次配额调用前重新核验归属」的既有节奏且形状一致。
        // 核验必须在每次重试尝试内重新执行：租约可能在两次尝试之间让渡，越过核验的
        // 重试会为已换主的物理库抢先定义策略。核验本身把许可绑定到物理库 id 与当前执行轮。
        return retryAtomicConflict(async () => {
          if (workspace && !injectedControlPlane) {
            await assertProvisioningOwnership(systemDb, workspace, ownership);
          }
          await quotaStatementProbe?.(sql);
          return systemDb.query(sql, params) as Promise<T>;
        }, undefined, sql.startsWith("DEFINE QUOTA") ? 1 : undefined,
          Math.min(PROVISIONING_QUERY_TIMEOUT_MS, systemDb.budget?.remaining() ?? Infinity)) as Promise<T>;
      },
    });
  const guarded = <T>(kind: "quota" | "batch", run: () => Promise<T>) =>
    injectedControlPlane ? run() : withProvisioningGate(systemDb, kind, run);
  const native: NativeQuotaClient = {
    info: database => budget.run(() => quotaClient.info(database)),
    applyPolicy: args => guarded("quota", async () => {
      try {
        return await budget.run(() => quotaClient.applyPolicy(args));
      } catch (error) {
        // Hold the quota gate through #1090 compensation, including the
        // standalone unblock step if REMOVE DATABASE itself hits the fence.
        await discardFailedDatabase();
        throw error;
      }
    }),
    rebuild: database => guarded("quota", () => budget.run(() => quotaClient.rebuild(database))),
  };
  const assertOwned = async (workspace: ProvisioningWorkspaceRecord) => {
    if (!injectedControlPlane) await assertProvisioningOwnership(systemDb, workspace, ownership);
  };

  // Trial boundary is claimed by the authoritative DB clock. Use that clock
  // for eligibility too: SDK DateTime.now() uses a process hrtime anchor and
  // can lag wall-clock time after an adjustment (new claims otherwise flake).
  let trialNow: DateTime | undefined;
  if (input.resourceSource.trial) {
    const clock = await systemDb.query("RETURN time::now();");
    const value = Array.isArray(clock) ? clock[0] : undefined;
    if (!(value instanceof DateTime)) throw new Error("trial-authoritative-clock-unavailable");
    trialNow = value;
  }
  reportProgress({ stage: "quota" });
  const sagaStarted = performance.now();
  const sagaResult = await runProvisioningQuotaSaga(controlPlane, native, {
    subject: input.subject,
    email: input.email,
    name: input.name,
    slug: input.slug,
    dbName,
    resourceSource: input.resourceSource,
  }, {
    now: trialNow,
    onReserved(workspace) {
      reservation.workspace = workspace;
      onReserved(workspace);
    },
    // 内置适配器在每次实际发送前（包括冲突重试）都核验归属。
    // 仅对池命中省去紧邻的重复事务。外部适配器仍由 saga 核验。
    assertOwned: async workspace => {
      if (nativeQuotaClient || workspace.poolVersion === undefined) await assertOwned(workspace);
    },
  });

  if (sagaResult.kind === "slug-conflict") return { kind: "slug-conflict" };
  if (sagaResult.kind === "legacy-provisioning") return {
    kind: "provisioning_error",
    code: WORKSPACE_PROVISIONING_REPAIR,
    message: PROVISIONING_REPAIR_MESSAGE,
    slug: input.slug,
    dbName: sagaResult.dbName,
  };
  if (sagaResult.kind === "db-name-conflict") return { kind: "db-name-conflict" };
  if (sagaResult.kind === "no-resource-source") {
    return {
      kind: "no-resource-source",
      code: sagaResult.code,
      message: sagaResult.message,
    };
  }
  if (sagaResult.kind === "provisioning_error") {
    return {
      kind: "provisioning_error",
      code: sagaResult.code,
      message: sagaResult.message,
      slug: input.slug,
      dbName: sagaResult.dbName,
    };
  }

  const workspace = sagaResult.workspace;
  const provisionedDbName = workspace.dbName;
  const trial = input.resourceSource.trial;
  console.info("[provisioning] saga completed", {
    slug: input.slug, dbName: provisionedDbName, resumed: sagaResult.resumed,
    elapsedMs: Math.round(performance.now() - sagaStarted),
    ...sagaResult.timing,
  });

  let templateVersion = 0;
  const queueStarted = performance.now();
  // 排队等待计入排队前预算（saga 起算的总开销有界），且随预算超时确定性取消：
  // budget.run 的 withDeadline 中止 signal → 等待者移出 FIFO、永不拿槽也永不写入。
  // 窄边界：槽已让渡给本等待者、但 budget.run 竞态后的二次 remaining() 检查恰好
  // 过期抛错——句柄无法交付给调用方，若不归还槽位则门永久堵塞。闭包捕获句柄，
  // 抛错路径确定性归还。
  let undeliveredSlot: { release: () => void } | undefined;
  let templateSlot: { release: () => void; waited: boolean };
  try {
    templateSlot = await budget.run(async signal => {
      const handle = await acquireTemplatePhaseSlot({
        signal,
        onWait: position => reportProgress({
          stage: "queued", waitSeconds: Math.ceil(position / MAX_CONCURRENT_TEMPLATE_PHASES) * 45,
        }),
      });
      undeliveredSlot = handle;
      return handle;
    });
    undeliveredSlot = undefined;
  } catch (error) {
    undeliveredSlot?.release();
    throw error;
  }
  const queueWaitMs = Math.round(performance.now() - queueStarted);
  if (templateSlot.waited) {
    console.info("[provisioning] template slot acquired after queue", {
      claim: trial?.claimId, dbName: provisionedDbName, queueWaitMs,
    });
  }
  // 排队时间不计入重试/超时预算：预算从实际进入模板阶段起算。
  budget.resetDeadline();
  const templateStarted = performance.now();
  const steps: { from: number; to: number; ms: number }[] = [];
  let currentStep: { from: number; to: number; started: number } | undefined;
  const recordStep = () => {
    if (!currentStep) return;
    const { from, to, started } = currentStep;
    steps.push({ from, to, ms: Math.round(performance.now() - started) });
    currentStep = undefined;
  };
  try {
    await assertOwned(workspace);
    const session = await getDbSession(provisionedDbName, namespace);
    const writeWorkspace = fencedWrite(workspace, ownership, provisionedDbName);
    const workspaceDb: CreateWorkspaceClient = {
      budget,
      query(sql, params) {
        return injectedControlPlane ? session.query(sql, params) : writeWorkspace(session, sql, params ?? {});
      },
    };
    const source = await loadScripts();
    const scripts = useAtomicTemplates
      ? source.map(s => ({ ...s, sql: withConcurrentIndexBuilds(s.sql) }))
      : withSelectiveConcurrentIndexBuilds(source);
    const selection = selectContinuousEligibleMigrations(scripts, {
      engineCapabilities,
      quotaMigrationState: workspace.quotaMigrationState,
      // Greenfield databases have never served legacy traffic and therefore
      // do not need the existing-workspace rollback observation window.
      legacyCleanupEligible: true,
    });

    if (workspace.poolVersion !== undefined) {
      const fromPool = workspace.poolVersion;
      if (!selection.eligible.some(script => script.version === fromPool)) throw new Error("ineligible reserve version");
      const { access } = splitReserveTemplate(scripts.filter(script => script.version <= fromPool));
      const accessStarted = performance.now();
      // 已登记配额、验证用量后才恢复入口。清除待安装标志与 ACCESS/API 原子提交。
      await guarded("batch", () => runProvisioningTransaction(workspaceDb, `
        BEGIN TRANSACTION;
        IF (SELECT VALUE version FROM ONLY schema_version:current) != $poolVersion { THROW "reserve-version"; };
        ${access}
        USE DB _system;
        LET $updated = (UPDATE $workspace SET provisioning_pool_version = NONE
          WHERE provisioning_pool_version = $poolVersion RETURN VALUE id);
        IF array::len($updated) != 1 { THROW "reserve-ownership-lost"; };
        USE DB ${provisionedDbName};
        COMMIT TRANSACTION;
      `, { poolVersion: fromPool }, PROVISIONING_MAX_ATTEMPTS));
      templateVersion = fromPool;
      console.info("[reserve] access installed", { dbName: provisionedDbName, elapsedMs: Math.round(performance.now() - accessStarted) });
    } else if (sagaResult.resumed) {
      // 恢复点可能早于 001（schema_version 表由首个迁移创建）——表不存在即视为尚未应用任何模板。
      const checkpoint = await workspaceDb.query(READ_TEMPLATE_CHECKPOINT)
        .then(rows => firstRow(rows))
        .catch((cause: unknown) => {
          if (cause instanceof Error && cause.message.includes("schema_version' does not exist")) return undefined;
          throw cause;
        });
      if (typeof checkpoint?.version === "number") templateVersion = checkpoint.version;
      if (useAtomicTemplates && templateVersion >= 2) await verifyTemplateIndexes(session);
    }

    const canRunAtomically = (script: WorkspaceTemplateScript) => useAtomicTemplates
      && canBatchNewTemplate(script);
    // 只复用本次开通已提交的 UPSERT 回执。下笔事务仍用版本和时间戳校验，
    // 回执缺失或提交结果不明时重新读库，避免复用拆批前的旧围栏。
    let lastCheckpoint: Record<string, unknown> | null = null;
    const takeCheckpoint = () => {
      const row = lastCheckpoint;
      lastCheckpoint = null;
      return row?.version === templateVersion && row.applied_at instanceof DateTime ? row : null;
    };
    const applySingleMigration = async (script: WorkspaceTemplateScript) => {
      const sql = await materializeWorkspaceMigrationSql(workspaceDb, script);
      // 非 injectedControlPlane 路径由 fencedWrite 统一包裹为单笔 BEGIN..COMMIT 事务，
      // 遇到明确回滚的 Transaction conflict 可原地安全重试，无需整库回滚。
      const attempts = !injectedControlPlane || sql.trimStart().startsWith("BEGIN TRANSACTION;")
        ? PROVISIONING_MAX_ATTEMPTS
        : 1;
      await runProvisioningTransaction(workspaceDb, sql, undefined, attempts);
      if (useAtomicTemplates) await waitForDefinedIndexes(session, sql);
      lastCheckpoint = firstRow(await runProvisioningTransaction(workspaceDb, WRITE_TEMPLATE_CHECKPOINT, { version: script.version }));
      templateVersion = script.version;
    };

    const pending = selection.eligible.filter(script => script.version > templateVersion);
    const canBatch = (script: WorkspaceTemplateScript) => canRunAtomically(script);
    const pacing = new TemplatePacing(backupActive());
    const boundaries = new Set<number>();
    const weights = new Map(pending.map(s => [s.version, Math.max(1, countTemplateDdl(s.sql))]));
    const planBatch = (script: WorkspaceTemplateScript, i: number) => {
      const limit = pacing.budget(backupActive());
      // 单版本不可拆分。超过预算时独立执行，保留与合批相同的检查点和围栏。
      let ddlStatements = canBatch(script) ? weights.get(script.version)! : undefined;
      const batch = [script];
      if (ddlStatements !== undefined && ddlStatements <= limit) {
        while (i < pending.length && !boundaries.has(i) && batch.length < MAX_TEMPLATE_BATCH_MIGRATIONS && canBatch(pending[i]!)) {
          const next = pending[i]!;
          const nextDdl = weights.get(next.version)!;
          if (ddlStatements + nextDdl > limit) break;
          batch.push(next);
          ddlStatements += nextDdl;
          i++;
        }
      }
      return { batch, ddlStatements, next: i };
    };
    const reportBatch = () => {
      if (!onProgress || !pending.length) return;
      const remaining = pending.filter(s => s.version > templateVersion);
      const ddl = remaining.reduce((sum, s) => sum + weights.get(s.version)!, 0);
      reportProgress({
        stage: "templates", completed: selection.eligible.length - remaining.length, total: selection.eligible.length,
        remainingSeconds: Math.ceil(pacing.estimate(ddl) / 1000),
      });
    };
    reportBatch();
    // 批次逐条日志聚合为模板链一行汇总：生产实证全新工作区每批一条、每天数百条
    // 多行对象输出占 hono 日志近三分之一；逐批字段（版本区间/耗时/DDL 数）全部保留进
    // 汇总行，最慢批次单列，慢开通排障信息不丢。fallback/recovered 异常仍逐条照记。
    const chainStartedAt = performance.now();
    const chainStats = {
      batches: 0,
      singleMigrations: 0,
      migrations: 0,
      ddlStatements: 0,
      slowest: undefined as
        | { fromVersion: number; toVersion: number; elapsedMs: number }
        | undefined,
    };
    const noteSingleMigration = () => {
      chainStats.singleMigrations += 1;
      chainStats.migrations += 1;
    };
    for (let i = 0; i < pending.length;) {
      const startIndex = i;
      const script = pending[i++]!;
      if (script.version <= templateVersion) continue;
      const { batch, ddlStatements, next } = planBatch(script, i);
      i = next;
      currentStep = { from: script.version, to: batch[batch.length - 1]!.version, started: performance.now() };
      if (ddlStatements === undefined) {
        await guarded("batch", () => applySingleMigration(script));
        noteSingleMigration();
        recordStep();
        reportBatch();
        continue;
      }
      const version = batch[batch.length - 1]!.version;
      const readCheckpoint = async () =>
        firstRow(await runProvisioningTransaction(workspaceDb, READ_TEMPLATE_CHECKPOINT));
      const previous = takeCheckpoint() ?? await readCheckpoint();
      if (previous?.version !== templateVersion || !(previous.applied_at instanceof DateTime)) {
        throw new Error("workspace template batch checkpoint unavailable");
      }
      const guard = { previousVersion: templateVersion, previousAppliedAt: previous.applied_at };
      const startedAt = performance.now();
      const batchLog = () => ({
        claim: trial?.claimId, dbName: provisionedDbName,
        fromVersion: script.version, toVersion: version, migrations: batch.length, ddlStatements,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      let recovered = false;
      const completed = await guarded("batch", async () => {
        try {
          const result = await runProvisioningTransaction(workspaceDb,
            ["BEGIN TRANSACTION;", REQUIRE_TEMPLATE_CHECKPOINT, ...batch.map(({ sql }) => sql),
              WRITE_TEMPLATE_CHECKPOINT, "COMMIT TRANSACTION;"].join("\n"),
            { ...guard, version }, PROVISIONING_MAX_ATTEMPTS,
          );
          // 最后一条语句是 COMMIT，前一条是检查点 UPSERT。
          if (Array.isArray(result)) lastCheckpoint = firstRow([result.at(-2)]);
        } catch (cause) {
          if (isAtomicConflict(cause) || isFenceLost(cause) || isDatabaseUnverified(cause)) throw cause;
          let checkpoint = await readCheckpoint();
          if (checkpoint?.version === guard.previousVersion) {
            // 客户端超时不会取消服务端事务。先更新同一检查点，阻止未结束或迟到的事务提交。
            const fenced = firstRow(await runProvisioningTransaction(workspaceDb, FENCE_TEMPLATE_BATCH, guard));
            if (fenced?.version === guard.previousVersion &&
              fenced.applied_at instanceof DateTime && !fenced.applied_at.equals(guard.previousAppliedAt)) {
              if (!bisectBatch(startIndex, next, boundaries)) throw cause;
              const failed = batchLog();
              pacing.observe(ddlStatements, failed.elapsedMs);
              console.warn("[pro-trial] template batch split", failed);
              recordStep();
              i = startIndex;
              return false;
            }
            checkpoint = await readCheckpoint();
          }
          if (typeof checkpoint?.version !== "number" || checkpoint.version < version) throw cause;
          templateVersion = checkpoint.version;
          recovered = true;
        }
        if (!recovered) templateVersion = version;
        await waitForDefinedIndexes(session, batch.map(s => s.sql).join("\n"));
        return true;
      });
      if (!completed) continue;
      const batchElapsed = batchLog().elapsedMs;
      pacing.observe(ddlStatements, batchElapsed);
      if (batch.length === 1) chainStats.singleMigrations += 1;
      else chainStats.batches += 1;
      chainStats.migrations += batch.length;
      chainStats.ddlStatements += ddlStatements;
      if (recovered) {
        // 恢复路径属于异常：逐条照记，不进静默聚合。
        console.warn("[pro-trial] template batch recovered", { ...batchLog(), recovered });
      } else if (!chainStats.slowest || batchElapsed > chainStats.slowest.elapsedMs) {
        chainStats.slowest = { fromVersion: script.version, toVersion: version, elapsedMs: batchElapsed };
      }
      recordStep();
      reportBatch();
    }
    if (chainStats.migrations > 0) {
      console.info("[pro-trial] template chain completed", {
        claim: trial?.claimId,
        dbName: provisionedDbName,
        batches: chainStats.batches,
        singleMigrations: chainStats.singleMigrations,
        migrations: chainStats.migrations,
        ddlStatements: chainStats.ddlStatements,
        elapsedMs: Math.round(performance.now() - chainStartedAt),
        slowest: chainStats.slowest,
      });
    }

    const cleanupInTemplateSet = scripts.some(
      (script) => script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
    );
    const cleanupApplied = selection.eligible.some(
      (script) => script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
    );
    // Production templates include 021. When present, new workspaces must
    // finish cleanup under native_verified before active/scope.
    if (cleanupInTemplateSet && !cleanupApplied) {
      await controlPlane.markStage({
        workspaceId: workspace.id,
        stage: "policy_applied",
        status: "provisioning_error",
        errorCode: "workspace-legacy-cleanup-required",
        error:
          "new workspace must complete legacy quota cleanup before becoming active",
      }).catch(() => undefined);
      return {
        kind: "provisioning_error",
        code: "workspace-legacy-cleanup-required",
        message:
          "new workspace must complete legacy quota cleanup before becoming active",
        slug: input.slug,
        dbName: provisionedDbName,
      };
    }

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "template_applied",
      quotaMigrationState: cleanupApplied ? "cleanup_done" : workspace.quotaMigrationState,
    });

    const packScripts = await loadPackScripts();
    for (const script of packScripts) {
      await guarded("batch", () => runProvisioningTransaction(
        workspaceDb,
        script.sql,
        undefined,
        !injectedControlPlane ? PROVISIONING_MAX_ATTEMPTS : 1,
      ));
    }

    reportProgress({ stage: "members" });
    await runProvisioningTransaction(workspaceDb,
      `INSERT INTO user {
         subject: $subject,
         email: $email,
         display_name: $displayName,
         kind: "human",
         is_admin: true,
         last_seen_at: time::now()
       }
       ON DUPLICATE KEY UPDATE is_admin = true, last_seen_at = time::now();`,
      {
        subject: input.subject,
        email: input.email,
        displayName: input.email || input.subject,
      },
    );

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "owner_seeded",
    });
  } catch (cause) {
    if (unknownOutcome(cause) || isFenceLost(cause) || isDatabaseUnverified(cause) || isAtomicConflict(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    const code = "workspace-template-apply-failed";
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "policy_applied",
      status: "provisioning_error",
      errorCode: code,
      error: message,
    }).catch(() => undefined);
    // Keep physical db + control-plane tombstone for idempotent retry; do not
    // drop after native policy was applied (fail-closed retention).
    return {
      kind: "provisioning_error",
      code,
      message,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  } finally {
    templateSlot.release();
    const elapsedMs = Math.round(performance.now() - templateStarted);
    const interrupted = currentStep !== undefined;
    recordStep();
    if (steps.length) console.info("[provisioning] template steps", JSON.stringify({
      dbName: provisionedDbName, interrupted, steps,
    }));
    console.info("[provisioning] template phase ended", {
      claim: trial?.claimId, dbName: provisionedDbName, templateVersion,
      queueWaitMs, elapsedMs,
    });
  }

  try {
    await createMembershipIndex(
      systemDb,
      input,
      provisionedDbName,
      workspace.id,
      injectedControlPlane ? undefined : ownership,
    );
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "index_ready",
    });
  } catch (cause) {
    if (unknownOutcome(cause) || isFenceLost(cause) || isAtomicConflict(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "owner_seeded",
      status: "provisioning_error",
      errorCode: "workspace-index-failed",
      error: message,
    }).catch(() => undefined);
    if (isSlugConflict(cause)) return { kind: "slug-conflict" };
    if (isDbNameConflict(cause)) return { kind: "db-name-conflict" };
    return {
      kind: "provisioning_error",
      code: "workspace-index-failed",
      message,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }

  // Evaluate gate while still provisioning; only then flip to active.
  const deliveryContext = trial ? { claim: trial.claimId, dbName: provisionedDbName } : undefined;
  const readGate = (db: CreateWorkspaceClient) => loadScopeGateSnapshot(db, workspace.id, { statusOverride: "active" });
  const gateSnapshot = deliveryContext
    ? await runTrialDeliveryStage(deliveryContext, "scope-gate", signal => readGate(trialStageQuery(systemDb, signal)), undefined, budget)
    : await readGate(systemDb);
  const gate = evaluateWorkspaceScopeGate(gateSnapshot);
  if (!gate.ok) {
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "index_ready",
      status: "provisioning_error",
      errorCode: `workspace-scope-gate-${gate.reason}`,
      error: `scope gate denied before activate: ${gate.reason}`,
    }).catch(() => undefined);
    return {
      kind: "provisioning_error",
      code: `workspace-scope-gate-${gate.reason}`,
      message: `scope gate denied: ${gate.reason}`,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }

  if (trial) {
    reportProgress({ stage: "entitlements" });
    try {
      if (!deliverTrial) throw new Error("trial-product-delivery-not-wired");
      reservation.trialDeliveryStarted = true;
      await budget.run(() => deliverTrial({
        workspaceId: workspace.id.toString(), dbName: provisionedDbName, subject: input.subject, trial, budget,
        assertOwned: () => assertOwned(workspace),
        writeSystem: injectedControlPlane ? undefined : (db, sql, vars) =>
          runProvisioningTransaction({ budget, query: (query, params) =>
            fencedWrite(workspace, ownership)(budgetedClient(db, budget, serialize), query, params ?? {}) }, sql, vars),
        // 交付服务自己打开的会话没有经过 getDbSession。带围栏的事务会写同一份
        // 租约，须与归属检查、续租共用本次开通的队列。纯读取仍可并行。
        writeWorkspace: injectedControlPlane ? undefined : (db, sql, vars) =>
          fencedWrite(workspace, ownership, provisionedDbName)(budgetedClient(db, budget, serialize), sql, vars),
        writeContent: injectedControlPlane ? undefined : (_db, sql, vars) =>
          fencedWrite(workspace, ownership, env.CONTENT_DATABASE)(systemDb, sql, vars),
      }));
    } catch (error) {
      if (unknownOutcome(error) || error instanceof TrialDeliveryStageError || isFenceLost(error) || isAtomicConflict(error)) throw error;
      await controlPlane.markStage({ workspaceId: workspace.id, stage: "index_ready", status: "provisioning_error", errorCode: "trial-delivery-pending", error: "trial product/content/allowance delivery incomplete" });
      return { kind: "provisioning_error", code: "trial-delivery-pending", message: "trial delivery incomplete", slug: input.slug, dbName: provisionedDbName };
    }
  }

  reportProgress({ stage: "activation" });
  const activate = (plane: ProvisioningControlPlane) => plane.markStage({
    workspaceId: workspace.id,
    stage: "completed",
    status: "active",
    errorCode: null,
    error: null,
  });
  if (deliveryContext) {
    await runTrialDeliveryStage(deliveryContext, "activation", signal =>
      activate(injectedControlPlane ?? createSurrealControlPlane(trialStageQuery(systemDb, signal, false, budget), ownership)),
      undefined, budget);
  } else {
    await activate(controlPlane);
  }
  onActivated();

  try {
    if (!input.subjectToken) {
      // 代办开通：无目标用户会话可换票；workspace 已 active，成员索引已建，
      // 用户自行登录后按既有 scope 交换进入。
      return {
        kind: "created",
        slug: input.slug,
        dbName: provisionedDbName,
        accessToken: null,
        expiresIn: null,
      };
    }
    const subjectToken = input.subjectToken;
    const scopeToken = await budget.run(() => idpTokenScopeAdapter.updateUserScope({
      subjectToken,
      scope: { db: provisionedDbName, ac: "admin" },
    }));
    return {
      kind: "created",
      slug: input.slug,
      dbName: provisionedDbName,
      accessToken: scopeToken.accessToken,
      expiresIn: scopeToken.expiresIn,
    };
  } catch {
    return {
      kind: "scope-update-failed",
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }
}

async function createMembershipIndex(
  systemDb: CreateWorkspaceClient,
  input: CreateWorkspaceInput,
  dbName: string,
  workspaceId: StringRecordId,
  ownership?: ProvisioningExecution,
): Promise<void> {
  await runProvisioningTransaction(systemDb,
    `
      ${ownership ? `BEGIN TRANSACTION; ${WORKSPACE_FENCE}` : ""}
      INSERT INTO user_workspace_index {
        subject: $subject,
        email: $email,
        workspace: $workspace,
        db_name: $dbName,
        role: $role,
        last_selected_at: time::now()
      }
      ON DUPLICATE KEY UPDATE role = $role, db_name = $dbName, last_selected_at = time::now();
      ${ownership ? "COMMIT TRANSACTION;" : ""}
    `,
    {
      ...(ownership ? fenceParams(ownership) : {}),
      dbName,
      subject: input.subject,
      email: input.email,
      workspace: workspaceId,
      role: "admin",
    },
  );
}

async function loadScopeGateSnapshot(
  systemDb: CreateWorkspaceClient,
  workspaceId: StringRecordId,
  options: { statusOverride?: string } = {},
) {
  const result = await systemDb.query(
    `
      SELECT status,
        desired_entitlement,
        applied_entitlement,
        desired_quota_projection,
        applied_quota_projection
      FROM ONLY $workspace;
      SELECT ledger_state, usage_trusted, last_native_audit_at
      FROM ONLY workspace_quota_runtime WHERE workspace = $workspace;
    `,
    { workspace: workspaceId },
  );
  const workspaceRow = firstRow(result);
  // second statement
  const runtimeRows = Array.isArray(result) ? result[1] : undefined;
  const runtimeRow = Array.isArray(runtimeRows)
    ? (runtimeRows[0] as Record<string, unknown> | undefined)
    : (runtimeRows as Record<string, unknown> | undefined);

  return {
    status: options.statusOverride
      ?? String(workspaceRow?.status ?? "provisioning"),
    desiredEntitlement: workspaceRow?.desired_entitlement as string | undefined,
    appliedEntitlement: workspaceRow?.applied_entitlement as string | undefined,
    desiredQuotaProjection: workspaceRow?.desired_quota_projection as
      | string
      | undefined,
    appliedQuotaProjection: workspaceRow?.applied_quota_projection as
      | string
      | undefined,
    ledgerState: runtimeRow?.ledger_state as string | undefined,
    usageTrusted: runtimeRow?.usage_trusted as boolean | undefined,
    lastNativeAuditAt: runtimeRow?.last_native_audit_at as string | undefined,
  };
}

function isSlugConflict(cause: unknown): boolean {
  const message = errorMessage(cause).toLowerCase();
  return (
    message.includes("workspace-slug-conflict")
    || message.includes("workspace_slug_unique")
  );
}

function isDbNameConflict(cause: unknown): boolean {
  const message = errorMessage(cause).toLowerCase();
  return (
    message.includes("workspace-db-conflict")
    || message.includes("workspace_db_name_unique")
    || (message.includes("database") && message.includes("already exists"))
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// re-export for callers / tests
export type { ExplicitResourceSource };
