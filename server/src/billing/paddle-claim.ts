import type { PaddleClaimOutcome } from "@surreal-ck/shared/ops-legal-billing";
import { RecordId, type StringRecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";

type ClaimResult = PaddleClaimOutcome
  | "subscription_unavailable" | "customer_mismatch" | "already_bound" | "target_unavailable";

export async function claimPaddleSandboxSubscription(db: Pick<SurrealSession, "query">, input: {
  subscriptionId: string;
  customerId: string;
  workspace: StringRecordId;
  billingAccount: StringRecordId;
  actorSubject: string;
}): Promise<ClaimResult> {
  const results = await db.query<(ClaimResult | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $snapshot = SELECT * FROM ONLY $billing;
    LET $claim = $snapshot.quota_claim;
    LET $result = IF $claim != NONE {
      IF $claim.workspace = $workspace AND $claim.billing_account = $billingAccount
        AND $claim.customer_id = $customerId { $snapshot.quota_state }
      ELSE { "already_bound" }
    } ELSE IF $snapshot.latest_event_id = NONE OR $snapshot.hosted_price_code = NONE {
      "subscription_unavailable"
    } ELSE IF $snapshot.customer_id != $customerId {
      "customer_mismatch"
    } ELSE IF (SELECT VALUE status FROM ONLY $workspace) != "active"
      OR (SELECT VALUE status FROM ONLY $billingAccount) != "active" {
      "target_unavailable"
    } ELSE {
      UPDATE $billing SET quota_claim = {
        workspace: $workspace, billing_account: $billingAccount, customer_id: $customerId,
        claimed_by_subject: $actorSubject, claimed_at: time::now()
      };
      LET $quotaState = fn::project_paddle_sandbox_quota($billing, $planRevision);
      UPDATE $billing SET quota_state = $quotaState RETURN NONE;
      INSERT INTO ops_legal_billing_audit {
        action: "paddle.claimed", target: $billing, actor_subject: $actorSubject,
        workspace: $workspace, billing_account: $billingAccount, result: $quotaState
      };
      $quotaState;
    };
    RETURN $result;
    COMMIT TRANSACTION; /* redact */
  `, {
    billing: new RecordId("billing_subscription", ["sandbox", input.subscriptionId]),
    planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
    customerId: input.customerId,
    workspace: input.workspace,
    billingAccount: input.billingAccount,
    actorSubject: input.actorSubject,
  }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();

  const result = results.find((value) => typeof value === "string");
  if (!result) throw new Error("Paddle 认领事务未返回状态");
  return result;
}
