import { DateTime, type StringRecordId, type SurrealSession } from "surrealdb";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { SurrealQuotaControlPlaneStore } from "../quota/control-plane-store";
import { SurrealEntitlementRefreshService } from "../quota/entitlement-refresh";
import { QuotaReconciler } from "../quota/reconciler";
import { MaterializationWorker } from "../quota/sweeps";
import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";

export async function settleHostedWorkspaceWriteRecovery(
  client: { query(sql: string, params?: Record<string, unknown>): Promise<unknown> },
  workspace: StringRecordId,
  worker: MaterializationWorker,
): Promise<void> {
  const result = await client.query(`
    BEGIN TRANSACTION;
    ${workspaceWriteStateProjectionSql("$workspace", "defer")}
    RETURN $needsWriteRecovery;
    COMMIT TRANSACTION;`, { workspace });
  if (!Array.isArray(result) || !result.some((value) => value === true)) return;
  await worker.runOnce(workspace);
  await client.query(`BEGIN TRANSACTION;
    ${workspaceWriteStateProjectionSql("$workspace", "verify")}
    COMMIT TRANSACTION;`, { workspace });
}

export async function restoreHostedWorkspaceWrites(
  db: Pick<SurrealSession, "query">, workspace: StringRecordId, eventId: string, signal?: AbortSignal,
): Promise<void> {
  const client = {
    async query<T = unknown>(sql: string, params?: Record<string, unknown>): Promise<T> {
      signal?.throwIfAborted();
      return await db.query(sql, params).signal(signal).collect() as T;
    },
  };
  await new SurrealEntitlementRefreshService(client).refreshWorkspace({
    workspace, at: DateTime.now(), operationKind: "provider_update", actorKind: "provider",
    correlationId: eventId, causationId: `hosted-write-recovery:${workspace}:${eventId}`,
  });
  const store = new SurrealQuotaControlPlaneStore(client);
  const reconciler = new QuotaReconciler(store, new SurrealNativeQuotaClient(client));
  await settleHostedWorkspaceWriteRecovery(client, workspace,
    new MaterializationWorker(store, reconciler, `hosted-write-recovery:${crypto.randomUUID()}`));
}
