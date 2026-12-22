import { workspaceWriteStateProjectionSql } from "../workspaces/workspace-write-access";
import { invalidateHostedTranscriptionQuotas } from "../meeting/hosted-transcription-quota";
import { restoreHostedWorkspaceWrites } from "./hosted-write-recovery";
import type { PaddleClaimOutcome } from "@surreal-ck/shared/ops-legal-billing";
import { RecordId, type DateTime, type StringRecordId, type SurrealSession } from "surrealdb";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { MAX_V4_REVISION_KEY } from "../db/quota-plan-rules";
import type { PaddleEnvironment } from "./paddle-api";
import { alertPaddleReview, hostedAnnualSnapshot, parsePaddleEvent, type PaddleReview } from "./paddle-store";

type ClaimResult = PaddleClaimOutcome
  | "subscription_unavailable" | "transaction_unavailable" | "customer_mismatch" | "already_bound" | "target_unavailable";

async function loadRecordedAnnualPayment(
  db: Pick<SurrealSession, "query">, environment: PaddleEnvironment, billing: RecordId, transactionId: string,
) {
  // 058 以前完成的交易没有投影字段，复用已通过验签的入账事件恢复付款事实。
  const [, events] = await db.query<[undefined, { occurred_at: DateTime }[]]>(`
    LET $projected = SELECT VALUE latest_event_id FROM ONLY $billing;
    SELECT event_id, event_type, notification_id, occurred_at, data FROM billing_event
      WHERE $projected = NONE AND environment = $environment AND event_type = "transaction.completed"
        AND data.id = $transactionId ORDER BY occurred_at ASC; /* redact */
  `, { billing, transactionId, environment }).collect();
  for (const recorded of events) {
    const event = parsePaddleEvent({ ...recorded, occurred_at: recorded.occurred_at.toString() });
    const annual = event ? hostedAnnualSnapshot(event) : undefined;
    if (annual?.seat_quantity !== undefined && annual.hosted_customer_id) return annual;
  }
  return undefined;
}

export async function claimPaddlePurchase(db: Pick<SurrealSession, "query">, environment: PaddleEnvironment, input: {
  customerId: string;
  workspace: StringRecordId;
  billingAccount: StringRecordId;
  actorSubject: string;
} & ({ subscriptionId: string; transactionId?: never } | { transactionId: string; subscriptionId?: never })): Promise<ClaimResult> {
  const billing = input.transactionId
    ? new RecordId("billing_transaction", [environment, input.transactionId])
    : new RecordId("billing_subscription", [environment, input.subscriptionId]);
  const recordedAnnual = input.transactionId ? await loadRecordedAnnualPayment(db, environment, billing, input.transactionId) : undefined;
  const results = await db.query<({ result: ClaimResult | PaddleReview; recover: boolean } | undefined)[]>(`
    BEGIN TRANSACTION;
    LET $before = SELECT * FROM ONLY $billing;
    LET $snapshot = IF $recordedAnnual != NONE AND $before != NONE AND $before.latest_event_id = NONE {
      object::extend($before, $recordedAnnual);
    } ELSE { $before };
    LET $claim = $snapshot.quota_claim;
    LET $annual = record::tb($billing) = "billing_transaction";
    LET $customer = IF $annual { $snapshot.hosted_customer_id } ELSE { $snapshot.customer_id };
    LET $matchingClaim = $claim.workspace = $workspace AND $claim.billing_account = $billingAccount AND $claim.customer_id = $customerId;
    LET $result = IF $snapshot.auto_review_reason = "duplicate_active_subscription" {
      "review_required"
    } ELSE IF $claim != NONE AND (!$matchingClaim OR $snapshot.auto_review_reason != "product_mapping_missing") {
      IF $claim.workspace = $workspace AND $claim.billing_account = $billingAccount
        AND $claim.customer_id = $customerId { $snapshot.quota_state }
      ELSE { "already_bound" }
    } ELSE IF $snapshot.latest_event_id = NONE OR $snapshot.hosted_price_code = NONE {
      IF $annual { "transaction_unavailable" } ELSE { "subscription_unavailable" }
    } ELSE IF $customer != $customerId {
      "customer_mismatch"
    } ELSE IF (SELECT VALUE status FROM ONLY $workspace) != "active"
      OR (SELECT VALUE hosted_purge_started_at FROM ONLY $workspace) != NONE
      OR (SELECT VALUE status FROM ONLY $billingAccount) != "active" {
      "target_unavailable"
    } ELSE {
      IF $recordedAnnual != NONE AND $before.latest_event_id = NONE {
        UPDATE $billing MERGE $recordedAnnual RETURN NONE;
      };
      IF ($annual OR $snapshot.status = "active") AND fn::paddle_hosted_product_revision($snapshot, $planRevision) = NONE {
        fn::mark_paddle_live_review($billing, "product_mapping_missing", $snapshot.latest_event_id);
      } ELSE {
        IF $claim = NONE {
          UPDATE $billing SET quota_claim = {
            workspace: $workspace, billing_account: $billingAccount, customer_id: $customerId,
            claimed_by_subject: $actorSubject, claimed_at: time::now()
          };
        };
        LET $quotaState = fn::project_paddle_quota($billing, $planRevision, false);
        UPDATE $billing SET quota_state = $quotaState,
          auto_review_reason = IF auto_review_reason = "product_mapping_missing" { NONE } ELSE { auto_review_reason }
          RETURN NONE;
        IF !$annual {
          INSERT INTO ops_legal_billing_audit {
            action: "paddle.claimed", target: $billing, actor_subject: $actorSubject,
            workspace: $workspace, billing_account: $billingAccount, result: $quotaState
          };
        };
        $quotaState;
      };
    };
    ${workspaceWriteStateProjectionSql('IF $result = "claimed" { $workspace } ELSE { NONE }', "defer")}
    RETURN { result: $result, recover: $needsWriteRecovery };
    COMMIT TRANSACTION; /* redact */
  `, {
    billing, recordedAnnual,
    planRevision: new RecordId("quota_plan_revision", MAX_V4_REVISION_KEY),
    customerId: input.customerId,
    workspace: input.workspace,
    billingAccount: input.billingAccount,
    actorSubject: input.actorSubject,
  }).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();

  const outcome = results.find((result) => result && typeof result === "object" && "result" in result);
  if (!outcome) throw new Error("Paddle 认领事务未返回状态");
  const { result } = outcome;
  if (typeof result === "object") {
    void alertPaddleReview(result);
    return "review_required";
  }
  if (!result) throw new Error("Paddle 认领事务未返回状态");
  if (result === "claimed") invalidateHostedTranscriptionQuotas();
  if (outcome.recover) await restoreHostedWorkspaceWrites(db, input.workspace, `claim:${billing}`);
  return result;
}
