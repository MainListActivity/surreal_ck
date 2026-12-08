import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { invalidateHostedTranscriptionQuotas } from "../meeting/hosted-transcription-quota";
import { restoreHostedWorkspaceWrites } from "./hosted-write-recovery";
import type { RecordId, StringRecordId, SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";

const eligible = `
  active_workspace != NONE AND active_workspace.status = "active"
  AND effective_from <= time::now() AND effective_until > time::now()
  AND plan_revision = quota_plan_revision:max_v4 AND product_plan_revision = NONE
  AND subscription.status = "active" AND subscription.source = "provider"
  AND subscription.provider INSIDE ["paddle:sandbox", "paddle:production"]
`;

const resolve = `
  LET $product = IF $item != NONE {
  LET $environment = string::split($item.subscription.provider, ":")[1];
  LET $transaction = $item.subscription.provider_transaction_id;
  LET $billing = IF $transaction != NONE {
    type::record("billing_transaction", [$environment, $transaction])
  } ELSE { type::record("billing_subscription", [$environment, $item.subscription.provider_subscription_id]) };
  LET $snapshot = SELECT * FROM ONLY $billing;
  LET $events = SELECT VALUE data FROM billing_event
    WHERE event_id = $snapshot.latest_event_id AND environment = $environment;
  LET $oldItem = IF array::len($events[0].items ?? []) = 1 { $events[0].items[0] } ELSE { NONE };
  LET $price = $snapshot.hosted_price_id ?? $snapshot.live_price_id ??
    IF $oldItem.price.custom_data.plan_code = $snapshot.hosted_price_code { $oldItem.price.id } ELSE { NONE };
  IF $snapshot.quota_state = "claimed"
    AND $snapshot.quota_claim.workspace = $item.workspace AND $snapshot.quota_claim.billing_account = $item.subscription.billing_account
    AND $price != NONE {
    fn::paddle_hosted_product_revision(object::extend($snapshot, { hosted_price_id: $price }), $item.plan_revision)
  } ELSE { NONE };
  };
`;

export async function inventoryUnboundPaddleProducts(db: Pick<SurrealSession, "query">, slug?: string) {
  const [items] = await db.query<[{ id: RecordId; slug: string }[]]>(`
    SELECT id, workspace.slug AS slug FROM quota_subscription_item
    WHERE ${eligible} AND ($slug = NONE OR workspace.slug = $slug) ORDER BY id;
  `, { slug }).collect();
  const results = [];
  for (const item of items) {
    const rows = await db.query<(RecordId | undefined)[]>(`
      LET $item = SELECT * FROM ONLY $id WHERE ${eligible};
      ${resolve}
      RETURN $product;
    `, item).collect();
    results.push({ ...item, revision: rows.at(-1) });
  }
  return results;
}

export async function backfillUnboundPaddleProduct(db: Pick<SurrealSession, "query">, id: RecordId) {
  const rows = await db.query<({ updated?: RecordId; recovery?: StringRecordId } | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $item = SELECT * FROM ONLY $id WHERE ${eligible};
    ${resolve}
    LET $updated = IF $product != NONE {
      UPDATE ONLY $id SET product_plan_revision = $product, revision += 1,
        correlation_id = "hosted-product-backfill", causation_id = "hosted-product-backfill"
        WHERE product_plan_revision = NONE RETURN VALUE id;
    };
    IF $updated != NONE {
      UPDATE $item.workspace SET paddle_quota_refresh_event = "hosted-product-backfill:" + <string>$id RETURN NONE;
    };
    ${workspaceWriteStateProjectionSql("IF $updated != NONE { $item.workspace } ELSE { NONE }", "defer")}
    RETURN {
      updated: $updated,
      recovery: IF $needsWriteRecovery { $item.workspace } ELSE { NONE }
    };
    COMMIT TRANSACTION;
  `, { id }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
  const outcome = rows.find((row) => row?.updated?.toString() === id.toString());
  if (outcome) invalidateHostedTranscriptionQuotas();
  if (outcome?.recovery) await restoreHostedWorkspaceWrites(db, outcome.recovery, `backfill:${id}`);
  return outcome !== undefined;
}
