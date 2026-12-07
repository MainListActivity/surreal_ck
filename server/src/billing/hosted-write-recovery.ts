import { DateTime, type StringRecordId, type SurrealSession } from "surrealdb";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { SurrealQuotaControlPlaneStore } from "../quota/control-plane-store";
import { SurrealEntitlementRefreshService } from "../quota/entitlement-refresh";
import { QuotaReconciler } from "../quota/reconciler";
import { MaterializationWorker } from "../quota/sweeps";
import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";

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
  await new MaterializationWorker(store, reconciler, `hosted-write-recovery:${crypto.randomUUID()}`).runOnce(workspace);
  await client.query(`BEGIN TRANSACTION;
    ${workspaceWriteStateProjectionSql("$workspace", "verify")}
    COMMIT TRANSACTION;`, { workspace });
}
