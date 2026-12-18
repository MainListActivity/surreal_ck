import { compensateWithLedgerRecovery } from "./provisioning-ledger";
import { DateTime, StringRecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString } from "../db/surreal-values";
import { env } from "../env";
import { createConvergenceOpsAlertSink, type ConvergenceOpsAlertSend, type ConvergenceOpsAlertSink } from "../ops-alert/convergence-alert";

import { boundTrialClaimSql } from "./pro-trial-claim-ref";

export const PROVISIONING_CONVERGENCE_STALE_MS = 30 * 60_000;

const SYSTEM_DATABASE = "_system";
// 单轮上限同时保证汇总告警 detail 不触发公司出口 4KB 截断；后台每分钟继续收敛剩余 backlog。
const SCAN_BATCH_SIZE = 20;
const TRIAL_JOB_CLAIM = 'type::record("pro_trial_claim", record::id(id))';
const WORKSPACE_TRIAL_CLAIM = boundTrialClaimSql("provisioning_operation");

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

type Row = Record<string, unknown>;

export type ProvisioningConvergenceResult = {
  workspace: string;
  slug: string;
  dbName: string;
  stage: string;
  createdAt: string | null;
  outcome: "cleaned" | "skipped" | "failed";
  reason?: string;
};

export type ProvisioningConvergenceSummary = {
  candidates: number;
  cleaned: number;
  skipped: number;
  failed: number;
  results: ProvisioningConvergenceResult[];
};

function firstArray(result: unknown): Row[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] as Row[] : [];
}

function firstRow(result: unknown): Row | null {
  const first = Array.isArray(result) ? result[0] : result;
  const row = Array.isArray(first) ? first[0] : first;
  return typeof row === "object" && row !== null ? row as Row : null;
}

function databaseExists(catalog: Row | null, name: string): boolean {
  const databases = catalog?.databases;
  if (Array.isArray(databases)) {
    return databases.some(row => typeof row === "object" && row !== null && (row as Row).name === name);
  }
  return typeof databases === "object" && databases !== null && Object.hasOwn(databases, name);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isNotStale(cause: unknown): boolean {
  return errorMessage(cause).includes("workspace-provisioning-convergence-not-stale");
}

function isUnverified(cause: unknown): boolean {
  return errorMessage(cause).includes("workspace-provisioning-convergence-unverified");
}

function validDatabaseName(name: string): boolean {
  return /^ws_[a-z0-9_]+$/u.test(name);
}

function validContentDatabaseName(name: string): boolean {
  return /^[a-z0-9_]+$/u.test(name);
}

/**
 * 开通安全网：只处理创建超过收敛阈值、租约已过期且仍未激活的 workspace。
 * 策略是放弃本次开通并按既有补偿删除半成品；调用方用原幂等键重试会得到干净重开。
 * 以 created_at 计龄：开通预算远低于阈值，updated_at 可能被启动维护触碰，不应无限推迟收敛。
 * active/completed 行永远不会进入删除事务。
 */
export async function runProvisioningConvergence(options: {
  systemDb: Queryable;
  now?: Date;
  staleAfterMs?: number;
  contentDatabase?: string;
  batchSize?: number;
  failures?: Map<string, { count: number; until: number }>;
  alert?: ConvergenceOpsAlertSink;
}): Promise<ProvisioningConvergenceSummary> {
  const now = options.now ?? new Date();
  const staleAfterMs = options.staleAfterMs ?? PROVISIONING_CONVERGENCE_STALE_MS;
  const cutoff = new DateTime(new Date(now.getTime() - staleAfterMs));
  const batchSize = Math.max(1, Math.min(options.batchSize ?? SCAN_BATCH_SIZE, SCAN_BATCH_SIZE));
  const excluded: StringRecordId[] = [];
  for (const [id, failure] of options.failures ?? []) {
    if (failure.until > now.getTime()) excluded.push(new StringRecordId(id));
    else if (now.getTime() - failure.until > 3600000) options.failures?.delete(id);
  }
  const rows = firstArray(await retryAtomicConflict(() => options.systemDb.query(
    `
      SELECT id, slug, db_name, status, provisioning_stage, provisioning_operation,
        provisioning_database_id, provisioning_database_marker, provisioning_lease_until,
        created_at, updated_at
      FROM workspace
      WHERE id NOT IN $excluded AND status INSIDE ["provisioning", "provisioning_error"]
        AND (provisioning_stage = NONE OR provisioning_stage != "completed")
        AND !array::len((SELECT VALUE id FROM ops_invitation
          WHERE "ops_invitation:" + <string>record::id(id) = $parent.provisioning_operation
            AND provisioning_recovery_input != NONE AND status = "processing" LIMIT 1))
        AND !(string::starts_with(provisioning_operation ?? "", "pro_trial_claim:") AND (${WORKSPACE_TRIAL_CLAIM}) = NONE)
        AND (${WORKSPACE_TRIAL_CLAIM}) NOT IN (SELECT VALUE ${TRIAL_JOB_CLAIM} FROM pro_trial_job
          WHERE state INSIDE ["queued", "running"])
        AND (created_at <= $cutoff OR array::len((SELECT VALUE id FROM ops_invitation
          WHERE "ops_invitation:" + <string>record::id(id) = $parent.provisioning_operation
            AND provisioning_recovery_failed = true AND status = "failed" LIMIT 1)) > 0
          OR (${WORKSPACE_TRIAL_CLAIM}) IN (SELECT VALUE ${TRIAL_JOB_CLAIM} FROM pro_trial_job
            WHERE state = "failed" AND subject = $parent.owner_subject AND slug = $parent.slug))
        AND (provisioning_lease_until = NONE OR provisioning_lease_until <= time::now())
      ORDER BY updated_at
      LIMIT ${batchSize};
    `,
    { cutoff, excluded },
  )));

  const summary: ProvisioningConvergenceSummary = {
    candidates: rows.length,
    cleaned: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const row of rows) {
    const workspace = String(row.id);
    const slug = String(row.slug ?? "");
    const dbName = String(row.db_name ?? "");
    const base = {
      workspace,
      slug,
      dbName,
      stage: typeof row.provisioning_stage === "string" ? row.provisioning_stage : "unknown",
      createdAt: toIsoDateTimeString(row.created_at),
    };
    const result = await compensateOne(options, row, cutoff).then(
      (): ProvisioningConvergenceResult => ({ ...base, outcome: "cleaned" }),
      async (cause): Promise<ProvisioningConvergenceResult> => {
        if (isNotStale(cause) || isUnverified(cause)) {
          if (isUnverified(cause) && typeof row.provisioning_operation === "string" && /^ops_invitation:[a-f0-9]{40}$/u.test(row.provisioning_operation)) {
            await retryAtomicConflict(() => options.systemDb.query(
              `UPDATE $invite SET provisioning_recovery_blocked = "workspace-ownership-unverified"
               WHERE status = "failed" AND provisioning_recovery_failed = true AND provisioning_recovery_blocked = NONE;`,
              { invite: new StringRecordId(String(row.provisioning_operation)) },
            ));
          }
          return {
            ...base,
            outcome: "skipped",
            reason: isUnverified(cause) ? "ownership-unverified" : "no-longer-stale",
          };
        }
        return { ...base, outcome: "failed", reason: errorMessage(cause) };
      },
    );
    if (result.outcome === "cleaned") summary.cleaned += 1;
    if (result.outcome === "skipped") summary.skipped += 1;
    if (result.outcome === "failed") {
      summary.failed += 1;
      const count = Math.min(6, (options.failures?.get(workspace)?.count ?? 0) + 1);
      options.failures?.set(workspace, { count, until: now.getTime() + Math.min(60, 2 ** count) * 60_000 });
    } else options.failures?.delete(workspace);
    summary.results.push(result);
  }
  const items = summary.results.filter(result => result.outcome === "cleaned" || result.reason === "ownership-unverified").map(result => ({
    objectKey: result.workspace,
    slug: result.slug,
    stage: result.stage,
    createdAt: result.createdAt,
    result: result.reason === "ownership-unverified" ? result.reason : result.outcome,
  }));
  if (options.alert && items.length > 0) {
    try {
      await options.alert({ converger: "workspace-provisioning", items });
    } catch (cause) {
      console.error("[ops-alert] 收敛告警发送失败", {
        converger: "workspace-provisioning",
        reason: errorMessage(cause),
      });
    }
  }
  return summary;
}

async function compensateOne(
  options: { systemDb: Queryable; contentDatabase?: string },
  row: Row,
  cutoff: DateTime,
): Promise<void> {
  const workspace = new StringRecordId(String(row.id));
  const dbName = String(row.db_name ?? "");
  if (!validDatabaseName(dbName)) throw new Error("workspace-provisioning-convergence-invalid-database");

  const catalog = firstRow(await options.systemDb.query("INFO FOR NS STRUCTURE;"));
  const contentDatabase = options.contentDatabase ?? env.CONTENT_DATABASE;
  const includeContent = validContentDatabaseName(contentDatabase) && databaseExists(catalog, contentDatabase);
  const execution = crypto.randomUUID();
  const operation = typeof row.provisioning_operation === "string" && row.provisioning_operation.length > 0
    ? row.provisioning_operation
    : "legacy-provisioning";

  const params = {
    workspace,
    cutoff,
    slug: String(row.slug ?? ""),
    dbName,
    operation,
    execution,
    subscription: new StringRecordId(`quota_subscription:provision_${dbName}`),
  };
  const guards = `
      BEGIN TRANSACTION;
      USE DB ${SYSTEM_DATABASE};
      LET $target = (SELECT * FROM ONLY $workspace);
      LET $incomplete = $target != NONE
        AND $target.status INSIDE ["provisioning", "provisioning_error"]
        AND ($target.provisioning_stage = NONE OR $target.provisioning_stage != "completed");
      LET $invite = (SELECT id, status, provisioning_recovery_input, provisioning_recovery_failed, idp_user_id FROM ops_invitation
        WHERE "ops_invitation:" + <string>record::id(id) = $target.provisioning_operation LIMIT 1)[0];
      LET $failedRecovery = $invite.status = "failed" AND $invite.provisioning_recovery_failed = true;
      LET $trialClaim = ${boundTrialClaimSql("$target.provisioning_operation")};
      LET $trialJob = IF $trialClaim != NONE {
        LET $jobId = type::record("pro_trial_job", record::id($trialClaim));
        SELECT state, slug, subject FROM ONLY $jobId
      };
      LET $failedTrial = $trialJob.state = "failed" AND $trialJob.subject = $target.owner_subject AND $trialJob.slug = $target.slug;
      LET $stale = $target != NONE
        AND !(string::starts_with($target.provisioning_operation ?? "", "pro_trial_claim:") AND $trialClaim = NONE)
        AND !($invite.status = "processing" AND $invite.provisioning_recovery_input != NONE)
        AND $trialJob.state NOT IN ["queued", "running"]
        AND ($target.created_at <= $cutoff OR $failedRecovery OR $failedTrial);
      LET $leaseExpired = $target != NONE
        AND ($target.provisioning_lease_until = NONE OR $target.provisioning_lease_until <= time::now());
      LET $catalog = (INFO FOR NS STRUCTURE);
      LET $db = $catalog.databases[WHERE name = $dbName][0];
      LET $legacyProven = $target != NONE
        AND $target.provisioning_operation = NONE
        AND $target.provisioning_stage INSIDE ["policy_applied", "template_applied", "owner_seeded", "index_ready"];
      LET $ownsPhysical = IF $db = NONE { true }
        ELSE IF $target.provisioning_database_marker != NONE {
          $db.comment = $target.provisioning_database_marker
          AND $db.id = $target.provisioning_database_id
        }
        ELSE { $legacyProven };
      LET $foreignMember = (SELECT id FROM user_workspace_index
        WHERE workspace = $workspace AND subject != $target.owner_subject LIMIT 1)[0];
      IF !$incomplete OR !$stale OR !$leaseExpired { THROW "workspace-provisioning-convergence-not-stale"; };
      IF $target.db_name != $dbName OR !$ownsPhysical OR $foreignMember != NONE OR ($failedRecovery AND
        ($invite.idp_user_id = NONE OR $invite.idp_user_id != $target.owner_subject)) {
        THROW "workspace-provisioning-convergence-unverified";
      };`;
  await compensateWithLedgerRecovery(options.systemDb, dbName,
    () => options.systemDb.query(`${guards}
      IF $db = NONE OR $target.provisioning_database_marker = NONE { THROW "workspace-provisioning-convergence-unverified"; };
      COMMIT TRANSACTION;`, params),
    () => retryAtomicConflict(() => options.systemDb.query(`${guards}
      LET $compensation = (CREATE ONLY workspace_provisioning_compensation CONTENT {
        workspace: $workspace,
        operation: $operation,
        execution: $execution,
        reason: IF $failedRecovery OR $failedTrial THEN "failed-provisioning-recovery" ELSE "stale-provisioning-convergence" END,
        slug: $slug,
        db_name: $dbName
      });
      UPDATE $workspace SET provisioning_compensation = $compensation.id;
      ${includeContent ? `
      USE DB ${contentDatabase};
      DELETE content_read_gate WHERE workspace_id = $dbName;
      DELETE content_authorization_projection WHERE workspace_id = $dbName;
      USE DB ${SYSTEM_DATABASE};
      ` : ""}
      IF $db != NONE { REMOVE DATABASE ${dbName}; };
      DELETE user_workspace_index WHERE workspace = $workspace;
      DELETE quota_policy_projection WHERE workspace = $workspace;
      DELETE resource_entitlement WHERE workspace = $workspace;
      DELETE workspace_quota_runtime WHERE workspace = $workspace;
      DELETE quota_subscription_item WHERE workspace = $workspace;
      DELETE $subscription;
      DELETE $workspace;
      IF $failedRecovery AND $invite.id != NONE {
        UPDATE $invite.id SET provisioning_recovery_blocked = NONE
        WHERE provisioning_recovery_blocked = "workspace-ownership-unverified";
      };
      COMMIT TRANSACTION;
    `, params), undefined, 4, 8_000),
  );
}

export function startProvisioningConvergence(options: {
  intervalMs?: number;
  staleAfterMs?: number;
  systemDb?: () => Promise<Queryable>;
  alert?: ConvergenceOpsAlertSend;
  log?: (event: string, fields: Record<string, unknown>) => void;
} = {}): { stop(): void } {
  const intervalMs = options.intervalMs ?? 60_000;
  const log = options.log ?? ((event, fields) => console.info(`[provisioning-convergence] ${event}`, fields));
  const getDb = options.systemDb ?? (() => getRootDatabaseSession(SYSTEM_DATABASE));
  const alert = createConvergenceOpsAlertSink(options.alert === undefined ? {} : { send: options.alert });
  // Process-local cooldown only. Restarting origin permits an immediate repair.
  const failures = new Map<string, { count: number; until: number }>();
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const summary = await runProvisioningConvergence({
        systemDb: await getDb(),
        staleAfterMs: options.staleAfterMs,
        failures,
        alert,
      });
      if (summary.cleaned || summary.failed || summary.skipped) log("sweep", {
        candidates: summary.candidates,
        cleaned: summary.cleaned,
        skipped: summary.skipped,
        failed: summary.failed,
      });
    } catch (cause) {
      console.error("[provisioning-convergence] sweep failed", {
        message: errorMessage(cause),
      });
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
