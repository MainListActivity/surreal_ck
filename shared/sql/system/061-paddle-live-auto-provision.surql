-- 旧凭证未记录环境，按签发时仅开放的沙箱处理。
DEFINE FIELD IF NOT EXISTS environment ON TABLE paddle_checkout_claim TYPE option<"sandbox" | "production">;
DEFINE FIELD IF NOT EXISTS paddle_live_granted_at ON TABLE billing_account TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS auto_review_reason ON TABLE billing_subscription TYPE option<"plan_mismatch" | "currency_mismatch" | "amount_mismatch" | "payment_mismatch" | "account_limit">;
DEFINE FIELD IF NOT EXISTS auto_review_reason ON TABLE billing_transaction TYPE option<"plan_mismatch" | "currency_mismatch" | "amount_mismatch" | "payment_mismatch" | "account_limit">;
DEFINE FIELD IF NOT EXISTS live_catalog_issue ON TABLE billing_subscription TYPE option<"plan_mismatch" | "currency_mismatch" | "amount_mismatch" | "payment_mismatch" | "account_limit">;
DEFINE FIELD IF NOT EXISTS live_price_id ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS live_initial_payment ON TABLE billing_subscription TYPE option<record<paddle_live_subscription_payment>>;

-- subscription.created 与 transaction.completed 共写由首笔交易 ID 标识的记录，支持乱序与并发到达。
DEFINE TABLE IF NOT EXISTS paddle_live_subscription_payment SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subscription ON TABLE paddle_live_subscription_payment TYPE option<record<billing_subscription>>;
DEFINE FIELD IF NOT EXISTS evidence ON TABLE paddle_live_subscription_payment TYPE option<object>;
DEFINE FIELD IF NOT EXISTS evidence.event_id ON TABLE paddle_live_subscription_payment TYPE string;
DEFINE FIELD IF NOT EXISTS evidence.occurred_at ON TABLE paddle_live_subscription_payment TYPE datetime;
DEFINE FIELD IF NOT EXISTS evidence.subscription ON TABLE paddle_live_subscription_payment TYPE option<record<billing_subscription>>;
DEFINE FIELD IF NOT EXISTS evidence.customer_id ON TABLE paddle_live_subscription_payment TYPE option<string>;
DEFINE FIELD IF NOT EXISTS evidence.claim_id ON TABLE paddle_live_subscription_payment TYPE option<record<paddle_checkout_claim>>;
DEFINE FIELD IF NOT EXISTS evidence.price_id ON TABLE paddle_live_subscription_payment TYPE option<string>;
DEFINE FIELD IF NOT EXISTS evidence.plan_code ON TABLE paddle_live_subscription_payment TYPE option<string>;
DEFINE FIELD IF NOT EXISTS evidence.seat_quantity ON TABLE paddle_live_subscription_payment TYPE option<int>;
DEFINE FIELD IF NOT EXISTS evidence.currency ON TABLE paddle_live_subscription_payment TYPE option<string>;
DEFINE FIELD IF NOT EXISTS evidence.issue ON TABLE paddle_live_subscription_payment TYPE option<"plan_mismatch" | "currency_mismatch" | "amount_mismatch" | "payment_mismatch" | "account_limit">;

DEFINE FUNCTION OVERWRITE fn::paddle_quota_can_replace(
  $item: option<object>,
  $account: record<billing_account>,
  $now: datetime,
  $environment: option<string>,
) -> bool {
  IF $item = NONE {
    RETURN true;
  };
  LET $old = SELECT * FROM ONLY $item.subscription;
  RETURN $old.billing_account = $account
  AND (
    (
      $old.source = "manual"
      AND $old.status = "trialing"
    )
    OR (
      $old.provider = "paddle:" + ($environment ?? "sandbox")
      AND $item.effective_until != NONE
      AND $item.effective_until <= $now
    )
  );
} PERMISSIONS NONE;

-- 签发和兑换时均验证当前工作区与计费账户权限；只沿用现存可转换的付款主体。
DEFINE FUNCTION OVERWRITE fn::paddle_checkout_target($workspace: record<workspace>, $subject: string, $environment: option<string>) -> object {
  LET $target = SELECT * FROM ONLY $workspace;
  IF $target.status != "active"
  OR $target.hosted_purge_started_at != NONE {
    RETURN { kind: "workspace-not-found" };
  };
  LET $member = SELECT VALUE id
  FROM ONLY user_workspace_index
  WHERE
    workspace = $workspace
    AND subject = $subject
    AND role = "admin"
    AND disabled_at = NONE
  LIMIT 1;
  IF $member = NONE {
    RETURN { kind: "forbidden" };
  };

  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  LET $scheduled = SELECT VALUE id
  FROM ONLY quota_subscription_item
  WHERE scheduled_workspace = $workspace
  LIMIT 1;
  LET $previous = IF $current = NONE {
    SELECT
      subscription.billing_account AS billing_account,
      effective_from
    FROM ONLY quota_subscription_item
    WHERE
      workspace = $workspace
      AND seat_quantity != NONE
    ORDER BY effective_from DESC
    LIMIT 1;
  } ELSE {
    NONE;
  };
  LET $assigned = $current.subscription.billing_account ?? $previous.billing_account;
  IF $scheduled != NONE
  OR (
    $current != NONE
    AND (
      $assigned = NONE OR !fn::paddle_quota_can_replace($current, $assigned, time::now(), $environment)
    )
  ) {
    RETURN { kind: "assignment-conflict" };
  };

  LET $account = $assigned ?? (
    SELECT VALUE id
    FROM ONLY billing_account
    WHERE account_key = "personal:" + $subject
    LIMIT 1
  );
  IF $account != NONE {
    LET $payer = SELECT VALUE id
    FROM ONLY billing_account_member
    WHERE
      billing_account = $account
      AND subject = $subject
      AND status = "active"
      AND role INSIDE ["owner", "admin"]
    LIMIT 1;
    IF $payer = NONE
    OR $account.status != "active" {
      RETURN { kind: "billing-forbidden" };
    };
  };
  RETURN { kind: "eligible", billing_account: $account };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::redeem_paddle_checkout_claim($billing: record<billing_subscription | billing_transaction>, $claimId: option<record<paddle_checkout_claim>>, $paidAt: option<datetime>) -> option<string> {
  IF $claimId = NONE {
    RETURN NONE;
  };
  LET $now = time::now();
  LET $claim = SELECT * FROM ONLY $claimId;
  IF $claim = NONE
  OR $claim.consumed_by != NONE
  OR $claim.expires_at <= $now {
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
  OR $occurred < $claim.issued_at
  OR $occurred >= $claim.expires_at
  OR (
    $paidAt != NONE
    AND (
      $paidAt < $claim.issued_at
      OR $paidAt >= $claim.expires_at
    )
  ) {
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

-- 由新账单快照或首次认领在同一事务调用。刷新标记随订阅项一起提交。
DEFINE FUNCTION IF NOT EXISTS fn::project_paddle_quota($billing: record<billing_subscription | billing_transaction>, $plan: record<quota_plan_revision>, $liveAutoClaim: bool) -> option<string> {
  LET $snapshot = SELECT * FROM ONLY $billing;
  IF $snapshot.latest_event_id = NONE {
    RETURN NONE;
  };
  LET $claim = $snapshot.quota_claim;
  IF $claim = NONE {
    RETURN IF $snapshot.hosted_candidate {
      "pending_claim";
    } ELSE {
      NONE;
    };
  };

  LET $workspace = $claim.workspace;
  LET $account = $claim.billing_account;
  LET $annual = record::tb($billing) = "billing_transaction";
  LET $providerId = $snapshot.subscription_id ?? $snapshot.transaction_id;
  LET $customer = IF $annual {
    $snapshot.hosted_customer_id;
  } ELSE {
    $snapshot.customer_id;
  };
  IF $customer != $claim.customer_id {
    RETURN "review_required";
  };

  LET $source = type::record("quota_subscription", ["paddle", $snapshot.environment, $providerId]);
  LET $existing = SELECT * FROM ONLY $source;
  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  LET $ownsItem = $current.subscription = $source;
  LET $now = time::now();
  LET $eventId = $snapshot.latest_event_id;
  LET $status = IF $annual {
    "active";
  } ELSE {
    $snapshot.status;
  };

  IF $status INSIDE ["paused", "canceled"] {
    IF $existing != NONE {
      UPDATE $source SET
        status = IF status = "canceled" {
          "canceled";
        } ELSE {
          $status;
        },
        revision += 1,
        grace_until = NONE,
        canceled_at = IF $status = "canceled" {
          $snapshot.occurred_at;
        } ELSE {
          canceled_at;
        },
        correlation_id = $eventId,
        causation_id = $eventId;
    };
    IF $ownsItem {
      LET $end = IF $snapshot.occurred_at > $current.effective_from {
        $snapshot.occurred_at;
      } ELSE {
        $current.effective_from + 1ns;
      };
      UPDATE $current.id SET
        status = "ended",
        revision += 1,
        effective_until = IF effective_until = NONE
        OR effective_until > $end {
          $end;
        } ELSE {
          effective_until;
        },
        ended_reason = $status,
        correlation_id = $eventId,
        causation_id = $eventId;
      UPDATE $workspace SET paddle_quota_refresh_event = $eventId;
    };
    RETURN "claimed";
  };

  IF $status = "trialing" {
    RETURN "claimed";
  };

  LET $workspaceStatus = SELECT VALUE status FROM ONLY $workspace;
  LET $accountStatus = SELECT VALUE status FROM ONLY $account;
  LET $active = $status = "active";
  IF $workspaceStatus != "active"
  OR $accountStatus != "active"
  OR $existing.status = "canceled"
  OR $status NOTINSIDE ["active", "past_due"]
  OR (
    $active
    AND (
      $snapshot.seat_quantity = NONE
      OR $snapshot.current_period_start = NONE
      OR $snapshot.current_period_end = NONE
      OR $snapshot.current_period_start > $now
    )
  ) {
    RETURN "review_required";
  };

  LET $graceUntil = IF $status = "past_due" {
    $existing.grace_until ?? ($snapshot.occurred_at + 3d);
  } ELSE {
    NONE;
  };
  LET $billingEnd = IF $active {
    $snapshot.current_period_end;
  } ELSE {
    $graceUntil;
  };
  LET $scheduledEnd = $snapshot.scheduled_end_at;
  LET $end = IF $scheduledEnd != NONE
  AND $scheduledEnd < $billingEnd {
    $scheduledEnd;
  } ELSE {
    $billingEnd;
  };

  IF !$ownsItem {
    IF !$active
    OR $end <= $now {
      RETURN "claimed";
    };
    LET $scheduled = SELECT VALUE id
    FROM ONLY quota_subscription_item
    WHERE scheduled_workspace = $workspace
    LIMIT 1;
    LET $replaced = SELECT VALUE id
    FROM ONLY quota_subscription_item
    WHERE
      subscription = $source
      AND workspace = $workspace
      AND ended_reason INSIDE ["manual_assignment", "contract_assignment", "payer_switch"]
    LIMIT 1;
    IF $scheduled != NONE
    OR $replaced != NONE
    OR !fn::paddle_quota_can_replace($current, $account, $now, $snapshot.environment) {
      RETURN "blocked_by_assignment";
    };
  };

  UPSERT $source SET
    billing_account = $account,
    source = "provider",
    provider = "paddle:" + $snapshot.environment,
    provider_customer_id = $claim.customer_id,
    provider_subscription_id = $snapshot.subscription_id,
    provider_transaction_id = $snapshot.transaction_id,
    status = $status,
    revision = (revision ?? 0) + 1,
    current_period_start = $snapshot.current_period_start,
    current_period_end = $snapshot.current_period_end,
    grace_until = $graceUntil,
    expires_at = IF $active {
      $end;
    } ELSE {
      NONE;
    },
    correlation_id = $eventId,
    causation_id = $eventId;

  IF $ownsItem {
    UPDATE $current.id SET
      revision += 1,
      seat_quantity = IF $active {
        $snapshot.seat_quantity;
      } ELSE {
        seat_quantity;
      },
      effective_until = IF $end > effective_from {
        $end;
      } ELSE {
        effective_from + 1ns;
      },
      correlation_id = $eventId,
      causation_id = $eventId;
  } ELSE {
    IF !record::exists($plan) {
      THROW "paddle-quota-plan-missing";
    };
    LET $convertingTrial = $current != NONE AND $current.subscription.status = "trialing";
    IF $current != NONE {
      UPDATE $current.id SET
        status = "ended",
        revision += 1,
        effective_until = IF effective_until = NONE
        OR effective_until > $now {
          IF $now > effective_from {
            $now;
          } ELSE {
            effective_from + 1ns;
          };
        } ELSE {
          effective_until;
        },
        ended_reason = IF $convertingTrial {
          "paddle_trial_conversion";
        } ELSE {
          "paddle_term_expired";
        },
        correlation_id = $eventId,
        causation_id = $eventId;
    };
    CREATE quota_subscription_item CONTENT {
      subscription: $source,
      workspace: $workspace,
      plan_revision: $plan,
      status: "active",
      revision: 1,
      seat_quantity: $snapshot.seat_quantity,
      effective_from: $now,
      effective_until: $end,
      converted_trial_source: IF $convertingTrial {
        $current.subscription;
      } ELSE {
        NONE;
      },
      converted_trial_at: IF $convertingTrial {
        $now;
      } ELSE {
        NONE;
      },
      converted_trial_event: IF $convertingTrial {
        $eventId;
      } ELSE {
        NONE;
      },
      correlation_id: $eventId,
      causation_id: $eventId,
    };
    IF $liveAutoClaim
    AND $existing = NONE {
      -- 各工作区的首次授予都写同一计费账户行，并发冲突时由 webhook 重试整笔事务。
      UPDATE $account SET paddle_live_granted_at = $now RETURN NONE;
    };
  };
  UPDATE $workspace SET paddle_quota_refresh_event = $eventId;
  RETURN "claimed";
} PERMISSIONS NONE;

-- 旧服务的入口继续限定为沙箱，供灰度切换和回退时使用。
DEFINE FUNCTION OVERWRITE fn::project_paddle_sandbox_quota($billing: record<billing_subscription | billing_transaction>, $plan: record<quota_plan_revision>) -> option<string> {
  IF $billing.environment != "sandbox" {
    RETURN NONE;
  };
  RETURN fn::project_paddle_quota($billing, $plan, false);
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::mark_paddle_live_review($billing: record<billing_subscription | billing_transaction>, $reason: string, $eventId: string) -> object {
  UPDATE $billing SET auto_review_reason = $reason, quota_state = "review_required" RETURN NONE;
  RETURN {
    purchaseId: $billing.subscription_id ?? $billing.transaction_id,
    reason: $reason,
    eventId: $eventId,
  };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::project_paddle_webhook_quota(
  $billing: record<billing_subscription | billing_transaction>,
  $plan: record<quota_plan_revision>,
  $sandboxClaimId: option<record<paddle_checkout_claim>>,
  $annualPayment: option<object>,
) -> option<object> {
  LET $snapshot = SELECT * FROM ONLY $billing;
  LET $liveAutoClaim = $snapshot.environment = "production" AND $snapshot.quota_claim = NONE;
  IF $liveAutoClaim {
    IF $snapshot.auto_review_reason != NONE OR !$snapshot.hosted_candidate {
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
        LET $limit = fn::redeem_paddle_checkout_claim($billing, $payment.claim_id, $payment.occurred_at);
        IF $limit != NONE {
          RETURN fn::mark_paddle_live_review($billing, $limit, $eventId);
        };
      };
    };
  } ELSE IF $snapshot.quota_claim = NONE {
    fn::redeem_paddle_checkout_claim($billing, $sandboxClaimId);
  };
  LET $state = fn::project_paddle_quota($billing, $plan, $liveAutoClaim);
  UPDATE $billing SET quota_state = $state RETURN NONE;
  RETURN NONE;
} PERMISSIONS NONE;
