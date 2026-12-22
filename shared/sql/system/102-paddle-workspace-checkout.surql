-- 一个工作区只有一个可推进的 checkout；旧尝试和确认过的交易编号不删除。
DEFINE TABLE IF NOT EXISTS paddle_checkout_slot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE paddle_checkout_slot TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS attempt ON TABLE paddle_checkout_slot TYPE option<record<paddle_checkout_attempt>>;
DEFINE FIELD IF NOT EXISTS revision ON TABLE paddle_checkout_slot TYPE int DEFAULT 0;
DEFINE INDEX IF NOT EXISTS paddle_checkout_slot_workspace ON TABLE paddle_checkout_slot FIELDS workspace UNIQUE;

DEFINE TABLE IF NOT EXISTS paddle_checkout_attempt SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE paddle_checkout_attempt TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS billing_account ON TABLE paddle_checkout_attempt TYPE record<billing_account>;
DEFINE FIELD IF NOT EXISTS subject ON TABLE paddle_checkout_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS environment ON TABLE paddle_checkout_attempt TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS customer ON TABLE paddle_checkout_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS plan_code ON TABLE paddle_checkout_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS price ON TABLE paddle_checkout_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS seats ON TABLE paddle_checkout_attempt TYPE int;
DEFINE FIELD IF NOT EXISTS claim ON TABLE paddle_checkout_attempt TYPE record<paddle_checkout_claim>;
DEFINE FIELD IF NOT EXISTS issued_at ON TABLE paddle_checkout_attempt TYPE datetime;
DEFINE FIELD IF NOT EXISTS expires_at ON TABLE paddle_checkout_attempt TYPE datetime;
DEFINE FIELD IF NOT EXISTS state ON TABLE paddle_checkout_attempt TYPE "reserved" | "creating" | "open" | "canceling" | "canceled" | "paid";
DEFINE FIELD IF NOT EXISTS transaction_id ON TABLE paddle_checkout_attempt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS transaction_key ON TABLE paddle_checkout_attempt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS next_check_at ON TABLE paddle_checkout_attempt TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS review_sent_at ON TABLE paddle_checkout_attempt TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS dispatch_started_at ON TABLE paddle_checkout_attempt TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS cancellation_started_at ON TABLE paddle_checkout_attempt TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS ops_release_receipt ON TABLE paddle_checkout_attempt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS ops_release_actor ON TABLE paddle_checkout_attempt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS ops_released_at ON TABLE paddle_checkout_attempt TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS paddle_checkout_attempt_due ON TABLE paddle_checkout_attempt FIELDS environment, state, next_check_at;
DEFINE INDEX IF NOT EXISTS paddle_checkout_attempt_expiry ON TABLE paddle_checkout_attempt FIELDS environment, state, expires_at;
DEFINE INDEX IF NOT EXISTS paddle_checkout_attempt_transaction ON TABLE paddle_checkout_attempt FIELDS transaction_key UNIQUE;
DEFINE FIELD IF NOT EXISTS checkout_attempt ON TABLE paddle_checkout_claim TYPE option<record<paddle_checkout_attempt>>;
DEFINE FIELD IF NOT EXISTS legacy_retired_at ON TABLE paddle_checkout_claim TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS legacy_retirement_receipt ON TABLE paddle_checkout_claim TYPE option<string>;
DEFINE FIELD IF NOT EXISTS legacy_retirement_actor ON TABLE paddle_checkout_claim TYPE option<string>;
-- Cutover lookups already start with workspace and can use paddle_checkout_claim_workspace (058).
-- Do not build a second index on live legacy claims during startup: the pinned TiKV fork conflicts
-- on the existing table metadata when building this redundant composite index over populated rows.

-- 持久化付款已确认的重复订阅，告警同一环境/重复订阅只有一条可重试出站记录。
DEFINE TABLE IF NOT EXISTS paddle_duplicate_subscription_alert SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS environment ON TABLE paddle_duplicate_subscription_alert TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS workspace ON TABLE paddle_duplicate_subscription_alert TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS subscription_id ON TABLE paddle_duplicate_subscription_alert TYPE string;
DEFINE FIELD IF NOT EXISTS existing_subscription_id ON TABLE paddle_duplicate_subscription_alert TYPE string;
DEFINE FIELD IF NOT EXISTS subscription ON TABLE paddle_duplicate_subscription_alert TYPE record<billing_subscription>;
DEFINE INDEX IF NOT EXISTS paddle_duplicate_subscription_workspace ON TABLE paddle_duplicate_subscription_alert FIELDS workspace, environment;
DEFINE FIELD IF NOT EXISTS next_attempt_at ON TABLE paddle_duplicate_subscription_alert TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS delivered_at ON TABLE paddle_duplicate_subscription_alert TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS paddle_duplicate_subscription_alert_due ON TABLE paddle_duplicate_subscription_alert FIELDS delivered_at, next_attempt_at;

-- 本地席位/宽限结束不表示 Paddle 订阅已不可付款或续期。
DEFINE INDEX IF NOT EXISTS paddle_active_workspace_subscription
  ON TABLE billing_subscription FIELDS quota_claim.workspace, environment, status;
DEFINE FUNCTION IF NOT EXISTS fn::paddle_workspace_open_subscription(
  $workspace: record<workspace>, $environment: option<string>, $except: option<record<billing_subscription>>
) -> option<record<billing_subscription>> {
  LET $bound = SELECT VALUE id FROM ONLY billing_subscription
    WHERE quota_claim.workspace = $workspace AND environment = ($environment ?? "sandbox")
      AND status INSIDE ["active", "trialing", "past_due", "paused"]
      AND ($except = NONE OR id != $except)
    LIMIT 1;
  IF $bound != NONE { RETURN $bound; };
  RETURN SELECT VALUE subscription FROM ONLY paddle_duplicate_subscription_alert
    WHERE workspace = $workspace AND environment = ($environment ?? "sandbox")
      AND subscription.status INSIDE ["active", "trialing", "past_due", "paused"]
      AND ($except = NONE OR subscription != $except)
    LIMIT 1;
} PERMISSIONS NONE;

-- Store the new review state in the new outbox, not in a changed enum that old backend versions still write.
DEFINE FUNCTION IF NOT EXISTS fn::paddle_has_duplicate_checkout_review(
  $billing: record<billing_subscription | billing_transaction>
) -> bool {
  IF record::tb($billing) != "billing_subscription" { RETURN false; };
  LET $parts = record::id($billing);
  IF !type::is_array($parts) { RETURN false; };
  IF array::len($parts) != 2 { RETURN false; };
  RETURN type::record("paddle_duplicate_subscription_alert", $parts).workspace != NONE;
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::mark_paddle_checkout_review(
  $billing: record<billing_subscription | billing_transaction>, $reason: string, $eventId: string
) -> object {
  IF $reason != "duplicate_active_subscription" { RETURN fn::mark_paddle_live_review($billing, $reason, $eventId); };
  UPDATE $billing SET quota_state = "review_required" RETURN NONE;
  RETURN { purchaseId: $billing.subscription_id, reason: $reason, eventId: $eventId };
} PERMISSIONS NONE;

DEFINE FIELD IF NOT EXISTS evidence.origin ON TABLE paddle_live_subscription_payment TYPE option<string>;

-- 迟到的通知按验签付款时间判断，不按收件时间误判。
DEFINE FUNCTION OVERWRITE fn::redeem_paddle_checkout_claim($billing: record<billing_subscription | billing_transaction>, $claimId: option<record<paddle_checkout_claim>>, $paidAt: option<datetime>) -> option<string> {
  IF $claimId = NONE {
    RETURN NONE;
  };
  LET $now = time::now();
  LET $claim = SELECT * FROM ONLY $claimId;
  IF $claim = NONE {
    RETURN NONE;
  };
  LET $direct = SELECT * FROM ONLY $claim.checkout_attempt;
  IF $claim.checkout_attempt != NONE AND (
    $direct = NONE OR $direct.state != "paid" OR $paidAt = NONE OR $direct.transaction_id = NONE
    OR $direct.claim != $claimId OR $direct.workspace != $claim.workspace OR $direct.billing_account != $claim.billing_account
    OR $direct.subject != $claim.subject OR $direct.customer != $claim.customer_id OR $direct.environment != $claim.environment
  ) {
    RETURN NONE;
  };

  LET $snapshot = SELECT * FROM ONLY $billing;
  LET $annual = record::tb($billing) = "billing_transaction";
  LET $customer = IF $annual {
    $snapshot.hosted_customer_id;
  } ELSE {
    $snapshot.customer_id;
  };
  LET $occurred = IF $annual {
    $snapshot.current_period_start;
  } ELSE {
    $snapshot.occurred_at;
  };
  IF $snapshot.environment != ($claim.environment ?? "sandbox")
  OR $snapshot.quota_claim != NONE
  OR $customer != $claim.customer_id
  OR (
    !$annual
    AND $snapshot.status != "active"
  )
  OR $snapshot.seat_quantity = NONE
  OR $snapshot.current_period_start = NONE
  OR $snapshot.current_period_start > $now
  OR $snapshot.current_period_end = NONE
  OR $snapshot.current_period_end <= $now
  OR (
    $snapshot.scheduled_end_at != NONE
    AND $snapshot.scheduled_end_at <= $now
  )
  OR ($paidAt ?? $occurred) < $claim.issued_at
  OR ($paidAt ?? $occurred) > $now
  OR ($direct != NONE AND ($direct.price != $snapshot.hosted_price_id
    OR $direct.plan_code != $snapshot.hosted_price_code OR $direct.seats != $snapshot.seat_quantity)) {
    RETURN NONE;
  };

  -- Only confirmed payments can open a duplicate incident. The workspace key also serializes concurrent first payments.
  IF $paidAt != NONE AND !$annual {
    LET $slot = type::record("paddle_checkout_slot", record::id($claim.workspace));
    UPSERT ONLY $slot SET workspace = $claim.workspace, revision = (revision ?? 0) + 1 RETURN NONE;
    LET $previous = fn::paddle_workspace_open_subscription($claim.workspace, $snapshot.environment, $billing);
    IF $previous != NONE {
      INSERT IGNORE INTO paddle_duplicate_subscription_alert {
        id: type::record("paddle_duplicate_subscription_alert", [$snapshot.environment, $snapshot.subscription_id]),
        environment: $snapshot.environment, workspace: $claim.workspace, subscription: $billing,
        subscription_id: $snapshot.subscription_id,
        existing_subscription_id: $previous.subscription_id
      } RETURN NONE;
      RETURN "duplicate_active_subscription";
    };
  };
  IF $claim.consumed_by != NONE OR ($paidAt ?? $now) >= $claim.expires_at {
    RETURN NONE;
  };
  LET $target = fn::paddle_checkout_target($claim.workspace, $claim.subject, $snapshot.environment);
  IF $target.kind != "eligible"
  OR $target.billing_account != $claim.billing_account {
    RETURN NONE;
  };
  IF $snapshot.environment = "production"
  AND $claim.billing_account.paddle_live_granted_at > $now - 24h {
    RETURN "account_limit";
  };
  UPDATE $claimId SET consumed_by = $billing, consumed_at = $now RETURN NONE;
  UPDATE $billing SET
    quota_claim = {
      workspace: $claim.workspace,
      billing_account: $claim.billing_account,
      customer_id: $claim.customer_id,
      claimed_by_subject: $claim.subject,
      claimed_at: $now,
    }
  RETURN NONE;
  RETURN NONE;
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota(
  $billing: record<billing_subscription | billing_transaction>,
  $plan: record<quota_plan_revision>,
  $sandboxClaimId: option<record<paddle_checkout_claim>>,
  $annualPayment: option<object>,
) -> option<object> {
  LET $snapshot = SELECT * FROM ONLY $billing;
  IF fn::paddle_has_duplicate_checkout_review($billing) {
    IF $snapshot.quota_state != "review_required" {
      UPDATE $billing SET quota_state = "review_required" RETURN NONE;
    };
    RETURN NONE;
  };
  IF $snapshot.auto_review_reason = "product_mapping_missing" AND $snapshot.quota_claim = NONE
    AND fn::paddle_hosted_product_revision($snapshot, $plan) = NONE {
    RETURN NONE;
  };
  LET $liveAutoClaim = $snapshot.environment = "production" AND $snapshot.quota_claim = NONE;
  IF $liveAutoClaim {
    IF ($snapshot.auto_review_reason != NONE AND $snapshot.auto_review_reason != "product_mapping_missing") OR !$snapshot.hosted_candidate {
      RETURN NONE;
    };
    LET $annual = record::tb($billing) = "billing_transaction";
    LET $payment = IF $annual {
      $annualPayment;
    } ELSE {
      $snapshot.live_initial_payment.evidence;
    };
    LET $eventId = $payment.event_id ?? $snapshot.latest_event_id;

    IF $annual
    OR $snapshot.status = "active" {
      LET $issue = $snapshot.live_catalog_issue ?? $payment.issue;
      IF $issue != NONE {
        RETURN fn::mark_paddle_live_review($billing, $issue, $eventId);
      };
      IF $payment != NONE {
        IF !$annual
        AND (
          $payment.subscription != $billing
          OR $payment.customer_id != $snapshot.customer_id
          OR $payment.price_id != $snapshot.live_price_id
          OR $payment.plan_code != $snapshot.hosted_price_code
          OR $payment.seat_quantity != $snapshot.seat_quantity
          OR $payment.currency != $snapshot.currency
        ) {
          RETURN fn::mark_paddle_live_review($billing, "payment_mismatch", $eventId);
        };
        IF fn::paddle_hosted_product_revision($snapshot, $plan) = NONE {
          RETURN fn::mark_paddle_live_review($billing, "product_mapping_missing", $eventId);
        };
        LET $limit = fn::redeem_paddle_checkout_claim($billing, $payment.claim_id, $payment.occurred_at);
        IF $limit != NONE {
          RETURN fn::mark_paddle_checkout_review($billing, $limit, $eventId);
        };
      };
    };
  } ELSE IF $snapshot.quota_claim = NONE {
    LET $payment = IF record::tb($billing) = "billing_transaction" { $annualPayment }
      ELSE { $snapshot.live_initial_payment.evidence };
    LET $claimId = IF $payment.origin = "api" { $payment.claim_id } ELSE { $payment.claim_id ?? $sandboxClaimId };
    IF $claimId != NONE {
      IF ($snapshot.status = "active" OR record::tb($billing) = "billing_transaction")
        AND $snapshot.hosted_candidate AND fn::paddle_hosted_product_revision($snapshot, $plan) = NONE {
        RETURN fn::mark_paddle_live_review($billing, "product_mapping_missing", $snapshot.latest_event_id);
      };
      IF $payment != NONE AND record::tb($billing) = "billing_subscription" AND (
        $payment.subscription != $billing OR $payment.customer_id != $snapshot.customer_id
        OR $payment.price_id != $snapshot.hosted_price_id OR $payment.plan_code != $snapshot.hosted_price_code
        OR $payment.seat_quantity != $snapshot.seat_quantity OR $payment.currency != $snapshot.currency
      ) {
        RETURN fn::mark_paddle_live_review($billing, "payment_mismatch", $payment.event_id);
      };
      LET $issue = fn::redeem_paddle_checkout_claim($billing, $claimId, $payment.occurred_at);
      IF $issue != NONE {
        RETURN fn::mark_paddle_checkout_review($billing, $issue, $payment.event_id ?? $snapshot.latest_event_id);
      };
    };
  };
  IF $billing.quota_claim != NONE AND ($snapshot.status = "active" OR record::tb($billing) = "billing_transaction")
    AND fn::paddle_hosted_product_revision($snapshot, $plan) = NONE {
    RETURN fn::mark_paddle_live_review($billing, "product_mapping_missing", $snapshot.latest_event_id);
  };
  LET $state = fn::project_paddle_quota($billing, $plan, $liveAutoClaim);
  IF $state = "review_required" AND $snapshot.status = "active" AND $snapshot.live_binding_issue != NONE {
    RETURN fn::mark_paddle_live_review($billing, $snapshot.live_binding_issue, $snapshot.latest_event_id);
  };
  UPDATE $billing SET quota_state = $state,
    auto_review_reason = IF $state = "claimed" OR auto_review_reason = "product_mapping_missing" { NONE } ELSE { auto_review_reason }
    RETURN NONE;
  RETURN NONE;
} PERMISSIONS NONE;
