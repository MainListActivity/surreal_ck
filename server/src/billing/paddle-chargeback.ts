import { DateTime, type RecordId, type StringRecordId, type SurrealSession, type SurrealTransaction } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { withPinnedRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { ProductEntitlementService } from "../product-entitlement/service";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { SurrealEntitlementRefreshService } from "../quota/entitlement-refresh";
import { SurrealQuotaControlPlaneStore } from "../quota/control-plane-store";
import { QuotaReconciler } from "../quota/reconciler";
import { MaterializationWorker, startQuotaLoop } from "../quota/sweeps";
import type { PaddleEnvironment } from "./paddle-api";
import { dispatchDuplicateSubscriptionAlerts } from "./paddle-duplicate-subscription-alert";

export async function revokeChargebackEntitlements(
  tx: SurrealTransaction, workspace: StringRecordId, eventId: string,
) {
  const db = {
    async query<T = unknown>(sql: string, params?: Record<string, unknown>): Promise<T> {
      return await tx.query(sql, params).collect() as T;
    },
  };
  const at = new DateTime();
  const refresh = new SurrealEntitlementRefreshService(db, true);
  await refresh.refreshWorkspace({
    workspace, at, operationKind: "provider_update", actorKind: "provider",
    correlationId: eventId, causationId: eventId, reason: "chargeback",
  });
  await new ProductEntitlementService(new SurrealProductEntitlementStore(async () => db, undefined, true))
    .refreshSubscriptionDriven(workspace.toString(), { correlationId: eventId });
}

// 排水模式下策略变更必须在业务事务提交之后进行。物化器负责租约、
// 原生读回和围栏结算；即使其他 worker 已领取，也必须核对最新投影。
export async function settleChargebackQuota(
  db: Pick<SurrealSession, "query">, workspace: StringRecordId, signal?: AbortSignal,
): Promise<void> {
  const client = {
    async query<T = unknown>(sql: string, params?: Record<string, unknown>): Promise<T> {
      signal?.throwIfAborted();
      return await db.query(sql, params).signal(signal).collect() as T;
    },
  };
  const store = new SurrealQuotaControlPlaneStore(client);
  const reconciler = new QuotaReconciler(store, new SurrealNativeQuotaClient(client));
  const worker = new MaterializationWorker(store, reconciler, `chargeback:${crypto.randomUUID()}`);
  await worker.runOnce(workspace);
  const [verified] = await client.query<[boolean]>(`
    RETURN (SELECT VALUE id FROM ONLY workspace_quota_runtime
      WHERE workspace = $workspace AND sync_state = "in_sync"
        AND workspace.desired_entitlement != NONE
        AND workspace.applied_entitlement = workspace.desired_entitlement
        AND workspace.desired_quota_projection != NONE
        AND workspace.applied_quota_projection = workspace.desired_quota_projection
        AND native_observed_digest != NONE
        AND native_observed_digest = workspace.desired_quota_projection.canonical_digest
      LIMIT 1) != NONE;
  `, { workspace });
  if (verified !== true) throw new Error("Chargeback quota materialization pending");
}

const retryIntervalMs = 60_000;

export async function dispatchPaddleChargebackAlerts(
  db: Pick<SurrealSession, "query">, send = deliverCompanyOpsAlert, only?: readonly RecordId[],
) {
  const [due] = await db.query<[{
    id: RecordId; environment: PaddleEnvironment; adjustment_id: string; transaction_id: string;
  }[]]>(`SELECT id, environment, adjustment_id, transaction_id FROM paddle_chargeback_alert
    WHERE delivered_at = NONE AND next_attempt_at <= time::now() AND ($only = NONE OR id INSIDE $only)
    ORDER BY id LIMIT 20;`, { only }).collect();
  for (const row of due) {
    const [claim] = await db.query<[RecordId | undefined]>(`
      UPDATE ONLY $id SET next_attempt_at = time::now() + 1m
        WHERE delivered_at = NONE AND next_attempt_at <= time::now() RETURN VALUE id;
    `, { id: row.id }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
    if (!claim) continue;
    try {
      await send({
        key: `paddle-hosted-adjustment:${row.environment}:${row.adjustment_id}`,
        severity: "warning", title: "Paddle 托管订阅拒付",
        detail: { environment: row.environment, adjustmentId: row.adjustment_id, transactionId: row.transaction_id },
      });
    } catch (error) {
      console.warn("[paddle-chargeback] 公司告警发送失败，将重试", { adjustmentId: row.adjustment_id,
        errorName: error instanceof Error ? error.name : typeof error });
      continue;
    }
    await db.query("UPDATE $id SET delivered_at = time::now() RETURN NONE;", { id: row.id }).collect();
  }
}

export function startPaddleChargebackAlertLoop() {
  return startQuotaLoop({
    name: "paddle-chargeback-alert", intervalMs: retryIntervalMs,
    runOnce: async () => withPinnedRootDatabaseSession("_system", env.SURREAL_NS, async (db) => {
      await dispatchPaddleChargebackAlerts(db);
      await dispatchDuplicateSubscriptionAlerts(db);
    }),
    onError: (error) => console.warn("[paddle-chargeback] 告警重试失败", { errorName: error instanceof Error ? error.name : typeof error }),
  });
}
