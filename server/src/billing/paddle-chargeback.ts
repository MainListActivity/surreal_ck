import type { NativeQuotaRule } from "@surreal-ck/shared/native-quota";
import { DateTime, type RecordId, type StringRecordId, type SurrealSession, type SurrealTransaction } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { withPinnedRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { ProductEntitlementService } from "../product-entitlement/service";
import { SurrealProductEntitlementStore } from "../product-entitlement/store";
import { SurrealEntitlementRefreshService } from "../quota/entitlement-refresh";
import { canonicalNativePolicyDigest } from "../quota/policy-compiler";
import { startQuotaLoop } from "../quota/sweeps";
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
  const [target] = await tx.query<[{
    db_name: string; desired_entitlement: RecordId; desired_quota_projection: RecordId; rules: NativeQuotaRule[];
  }]>(`SELECT db_name, desired_entitlement, desired_quota_projection,
    desired_quota_projection.rules AS rules FROM ONLY $workspace;`, { workspace }).collect();
  const native = new SurrealNativeQuotaClient(db);
  const before = await native.info(target.db_name);
  const digest = canonicalNativePolicyDigest(target.rules);
  const applied = before.policy && canonicalNativePolicyDigest(before.policy.rules) === digest
    ? undefined
    : await native.applyPolicy({ database: target.db_name, rules: target.rules, expectedGeneration: before.policy?.generation });
  const generation = applied?.after.generation ?? before.policy?.generation;
  await tx.query(`
    UPDATE $workspace SET applied_entitlement = $entitlement, applied_quota_projection = $projection RETURN NONE;
    UPDATE quota_materialization_operation SET status = "superseded",
      completed_at = $at, lease_owner = NONE, lease_expires_at = NONE
      WHERE workspace = $workspace AND projection != $projection AND status INSIDE ["pending", "applying"] RETURN NONE;
    UPDATE quota_materialization_operation SET status = "succeeded", applied_at = $at, completed_at = $at,
      lease_owner = NONE, lease_expires_at = NONE, applied_native_generation = $generation, readback_digest = $digest
      WHERE workspace = $workspace AND projection = $projection AND status INSIDE ["pending", "applying"] RETURN NONE;
    UPDATE workspace_quota_runtime SET service_mode = $entitlement.service_mode, sync_state = "in_sync",
      lease_owner = NONE, lease_expires_at = NONE, native_observed_generation = $generation,
      native_observed_digest = $digest, native_observed_at = $at
      WHERE workspace = $workspace RETURN NONE;
  `, { workspace, entitlement: target.desired_entitlement, projection: target.desired_quota_projection,
    generation, digest, at }).collect();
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
