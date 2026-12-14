import { DateTime, StringRecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { toIsoDateTimeString } from "../db/surreal-values";
import { createConvergenceOpsAlertSink, type ConvergenceOpsAlertSend, type ConvergenceOpsAlertSink } from "../ops-alert/convergence-alert";
import { INVITE_PROVISIONING_STALE } from "../workspaces/provisioning-conflict";

export const INVITATION_CONVERGENCE_STALE_MS = 30 * 60_000;

const SYSTEM_DATABASE = "_system";
// 单轮上限同时保证汇总告警 detail 不触发公司出口 4KB 截断；后台每分钟继续收敛剩余 backlog。
const SCAN_BATCH_SIZE = 20;
const STALE_INVITATION_PREDICATE = `
  status = "processing"
  AND provisioning_recovery_input = NONE
  AND idp_user_id = NONE
  AND (execution_until = NONE OR execution_until <= time::now())
  AND (processing_since ?? created_at) <= $cutoff
  AND (test_kit_managed = NONE OR test_kit_managed = false)
`;

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

type Row = Record<string, unknown>;

export type InvitationConvergenceResult = {
  invitation: string;
  workspaceSlug: string;
  stage: string;
  createdAt: string | null;
  outcome: "marked_failed" | "skipped" | "failed";
  reason?: string;
};

export type InvitationConvergenceSummary = {
  candidates: number;
  markedFailed: number;
  skipped: number;
  failed: number;
  results: InvitationConvergenceResult[];
};

function firstArray(result: unknown): Row[] {
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] as Row[] : [];
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 邀请开通安全网：只处理超过收敛阈值、租约已不存在/过期、且尚无 IdP 用户证据的 processing 行。
 * 它只把行标成可用原请求重试的失败态；不联系 IdP、不删除用户、不重发邮件、不删除审计行。
 * test-kit 行由专用 reaper 处理（还要撤销 IdP 凭证），这里显式避开。
 */
export async function runInvitationConvergence(options: {
  systemDb: Queryable;
  now?: Date;
  staleAfterMs?: number;
  batchSize?: number;
  alert?: ConvergenceOpsAlertSink;
}): Promise<InvitationConvergenceSummary> {
  const now = options.now ?? new Date();
  const staleAfterMs = options.staleAfterMs ?? INVITATION_CONVERGENCE_STALE_MS;
  const cutoff = new DateTime(new Date(now.getTime() - staleAfterMs));
  const batchSize = Math.max(1, Math.min(options.batchSize ?? SCAN_BATCH_SIZE, SCAN_BATCH_SIZE));
  const rows = firstArray(await retryAtomicConflict(() => options.systemDb.query(
    `
      SELECT id, workspace_slug, status, idp_user_id, execution_until, processing_since, created_at
      FROM ops_invitation
      WHERE ${STALE_INVITATION_PREDICATE}
      ORDER BY created_at
      LIMIT ${batchSize};
    `,
    { cutoff },
  )));

  const summary: InvitationConvergenceSummary = {
    candidates: rows.length,
    markedFailed: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const row of rows) {
    const invitation = String(row.id);
    const workspaceSlug = String(row.workspace_slug ?? "");
    const base = {
      invitation,
      workspaceSlug,
      stage: "invite_processing",
      createdAt: toIsoDateTimeString(row.created_at),
    };
    try {
      const updated = firstArray(await retryAtomicConflict(() => options.systemDb.query(
        `
          UPDATE $invite SET
            status = "failed",
            error_code = $code,
            error_message = $message,
            completed_at = time::now()
          WHERE ${STALE_INVITATION_PREDICATE}
          RETURN AFTER;
        `,
        {
          invite: new StringRecordId(invitation),
          cutoff,
          code: INVITE_PROVISIONING_STALE,
          message: "开通执行在创建 IdP 用户前中断；已安全标记失败，可使用原请求重试",
        },
      )));
      const result: InvitationConvergenceResult = updated.length
        ? { ...base, outcome: "marked_failed" }
        : { ...base, outcome: "skipped", reason: "no-longer-stale" };
      if (result.outcome === "marked_failed") summary.markedFailed += 1;
      else summary.skipped += 1;
      summary.results.push(result);
    } catch (cause) {
      summary.failed += 1;
      summary.results.push({ ...base, outcome: "failed", reason: errorMessage(cause) });
    }
  }
  const items = summary.results.filter(result => result.outcome === "marked_failed").map(result => ({
    objectKey: result.invitation,
    slug: result.workspaceSlug,
    stage: result.stage,
    createdAt: result.createdAt,
    result: result.outcome,
  }));
  if (options.alert && items.length > 0) {
    try {
      await options.alert({ converger: "ops-invitation", items });
    } catch (cause) {
      console.error("[ops-alert] 收敛告警发送失败", {
        converger: "ops-invitation",
        reason: errorMessage(cause),
      });
    }
  }
  return summary;
}

export function startInvitationConvergence(options: {
  intervalMs?: number;
  staleAfterMs?: number;
  systemDb?: () => Promise<Queryable>;
  alert?: ConvergenceOpsAlertSend;
  log?: (event: string, fields: Record<string, unknown>) => void;
} = {}): { stop(): void } {
  const intervalMs = options.intervalMs ?? 60_000;
  const log = options.log ?? ((event, fields) => console.info(`[invitation-convergence] ${event}`, fields));
  const getDb = options.systemDb ?? (() => getRootDatabaseSession(SYSTEM_DATABASE));
  const alert = createConvergenceOpsAlertSink(options.alert === undefined ? {} : { send: options.alert });
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const summary = await runInvitationConvergence({
        systemDb: await getDb(),
        staleAfterMs: options.staleAfterMs,
        alert,
      });
      if (summary.markedFailed || summary.failed || summary.skipped) log("sweep", {
        candidates: summary.candidates,
        markedFailed: summary.markedFailed,
        skipped: summary.skipped,
        failed: summary.failed,
      });
    } catch (cause) {
      console.error("[invitation-convergence] sweep failed", {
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
