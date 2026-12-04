-- 认领凭证以 SHA-256 摘要为记录 ID，原文仅用于结账交接。
DEFINE TABLE IF NOT EXISTS paddle_checkout_claim SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON TABLE paddle_checkout_claim TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS billing_account ON TABLE paddle_checkout_claim TYPE record<billing_account>;
DEFINE FIELD IF NOT EXISTS subject ON TABLE paddle_checkout_claim TYPE string;
DEFINE FIELD IF NOT EXISTS customer_id ON TABLE paddle_checkout_claim TYPE string;
DEFINE FIELD IF NOT EXISTS issued_at ON TABLE paddle_checkout_claim TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS expires_at ON TABLE paddle_checkout_claim TYPE datetime;
DEFINE FIELD IF NOT EXISTS consumed_by ON TABLE paddle_checkout_claim TYPE option<record<billing_subscription | billing_transaction>>;
DEFINE FIELD IF NOT EXISTS consumed_at ON TABLE paddle_checkout_claim TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS paddle_checkout_claim_workspace ON TABLE paddle_checkout_claim FIELDS workspace;

-- 一次性交易的已付款事实独立于最新交易状态，后续通知不能移动有效期。
DEFINE FIELD IF NOT EXISTS latest_event_id ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS hosted_candidate ON TABLE billing_transaction TYPE option<bool>;
DEFINE FIELD IF NOT EXISTS hosted_price_code ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS hosted_customer_id ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS seat_quantity ON TABLE billing_transaction TYPE option<int>;
DEFINE FIELD IF NOT EXISTS current_period_start ON TABLE billing_transaction TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS current_period_end ON TABLE billing_transaction TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS quota_claim ON TABLE billing_transaction TYPE option<object>;
DEFINE FIELD IF NOT EXISTS quota_claim.workspace ON TABLE billing_transaction TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS quota_claim.billing_account ON TABLE billing_transaction TYPE record<billing_account>;
DEFINE FIELD IF NOT EXISTS quota_claim.customer_id ON TABLE billing_transaction TYPE string;
DEFINE FIELD IF NOT EXISTS quota_claim.claimed_by_subject ON TABLE billing_transaction TYPE string;
DEFINE FIELD IF NOT EXISTS quota_claim.claimed_at ON TABLE billing_transaction TYPE datetime;
DEFINE FIELD IF NOT EXISTS quota_state ON TABLE billing_transaction
  TYPE option<"pending_claim" | "claimed" | "blocked_by_assignment" | "review_required">;
DEFINE FIELD IF NOT EXISTS provider_transaction_id ON TABLE quota_subscription TYPE option<string>;

-- 新增成员与 Paddle 配额投影写同一 workspace 行，并发请求遇到冲突后重算准入。
DEFINE FIELD IF NOT EXISTS member_admission_revision ON TABLE workspace TYPE option<int>;
-- 成员写入会触碰工作区行，保留历史创建时间。
DEFINE FIELD OVERWRITE created_at ON TABLE workspace TYPE datetime VALUE $before ?? time::now();

DEFINE FUNCTION IF NOT EXISTS fn::workspace_paid_seat_limit($workspace: record<workspace>) -> option<int> {
  LET $now = time::now();
  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  IF $current != NONE AND $current.effective_from <= $now
    AND ($current.effective_until = NONE OR $current.effective_until > $now) {
    RETURN $current.seat_quantity;
  };
  LET $previous = SELECT VALUE id FROM ONLY quota_subscription_item
    WHERE workspace = $workspace AND seat_quantity != NONE LIMIT 1;
  RETURN IF $previous != NONE { 0 } ELSE { NONE };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::paddle_quota_can_replace(
  $item: option<object>, $account: record<billing_account>, $now: datetime
) -> bool {
  IF $item = NONE { RETURN true; };
  LET $old = SELECT * FROM ONLY $item.subscription;
  RETURN $old.billing_account = $account AND (
    ($old.source = "manual" AND $old.status = "trialing")
    OR ($old.provider = "paddle:sandbox" AND $item.effective_until != NONE AND $item.effective_until <= $now)
  );
} PERMISSIONS NONE;

-- 签发和兑换时均验证当前工作区与计费账户权限；只沿用现存可转换的付款主体。
DEFINE FUNCTION IF NOT EXISTS fn::paddle_checkout_target($workspace: record<workspace>, $subject: string) -> object {
  LET $target = SELECT * FROM ONLY $workspace;
  IF $target.status != "active" OR $target.hosted_purge_started_at != NONE {
    RETURN { kind: "workspace-not-found" };
  };
  LET $member = SELECT VALUE id FROM ONLY user_workspace_index
    WHERE workspace = $workspace AND subject = $subject AND role = "admin" AND disabled_at = NONE LIMIT 1;
  IF $member = NONE { RETURN { kind: "forbidden" }; };

  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  LET $scheduled = SELECT VALUE id FROM ONLY quota_subscription_item WHERE scheduled_workspace = $workspace LIMIT 1;
  LET $previous = IF $current = NONE {
    SELECT subscription.billing_account AS billing_account, effective_from FROM ONLY quota_subscription_item
      WHERE workspace = $workspace AND seat_quantity != NONE ORDER BY effective_from DESC LIMIT 1;
  } ELSE { NONE };
  LET $assigned = $current.subscription.billing_account ?? $previous.billing_account;
  IF $scheduled != NONE OR ($current != NONE AND ($assigned = NONE OR !fn::paddle_quota_can_replace($current, $assigned, time::now()))) {
    RETURN { kind: "assignment-conflict" };
  };

  LET $account = $assigned ?? (SELECT VALUE id FROM ONLY billing_account WHERE account_key = "personal:" + $subject LIMIT 1);
  IF $account != NONE {
    LET $payer = SELECT VALUE id FROM ONLY billing_account_member
      WHERE billing_account = $account AND subject = $subject AND status = "active" AND role INSIDE ["owner", "admin"] LIMIT 1;
    IF $payer = NONE OR $account.status != "active" { RETURN { kind: "billing-forbidden" }; };
  };
  RETURN { kind: "eligible", billing_account: $account };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::redeem_paddle_checkout_claim(
  $billing: record<billing_subscription | billing_transaction>, $claimId: option<record<paddle_checkout_claim>>
) {
  IF $claimId = NONE { RETURN NONE; };
  LET $now = time::now();
  LET $claim = SELECT * FROM ONLY $claimId;
  IF $claim = NONE OR $claim.consumed_by != NONE OR $claim.expires_at <= $now { RETURN NONE; };

  LET $snapshot = SELECT * FROM ONLY $billing;
  LET $annual = record::tb($billing) = "billing_transaction";
  LET $customer = IF $annual { $snapshot.hosted_customer_id } ELSE { $snapshot.customer_id };
  LET $occurred = IF $annual { $snapshot.current_period_start } ELSE { $snapshot.occurred_at };
  IF $snapshot.environment != "sandbox" OR $snapshot.quota_claim != NONE OR $customer != $claim.customer_id
    OR (!$annual AND $snapshot.status != "active") OR $snapshot.seat_quantity = NONE
    OR $snapshot.current_period_start = NONE OR $snapshot.current_period_start > $now
    OR $snapshot.current_period_end = NONE OR $snapshot.current_period_end <= $now
    OR ($snapshot.scheduled_end_at != NONE AND $snapshot.scheduled_end_at <= $now)
    OR $occurred < $claim.issued_at OR $occurred >= $claim.expires_at {
    RETURN NONE;
  };

  LET $target = fn::paddle_checkout_target($claim.workspace, $claim.subject);
  IF $target.kind != "eligible" OR $target.billing_account != $claim.billing_account { RETURN NONE; };
  UPDATE $claimId SET consumed_by = $billing, consumed_at = $now;
  UPDATE $billing SET quota_claim = {
    workspace: $claim.workspace, billing_account: $claim.billing_account, customer_id: $claim.customer_id,
    claimed_by_subject: $claim.subject, claimed_at: $now,
  };
} PERMISSIONS NONE;

-- 由新账单快照或首次认领在同一事务调用。刷新标记随订阅项一起提交。
DEFINE FUNCTION OVERWRITE fn::project_paddle_sandbox_quota(
  $billing: record<billing_subscription | billing_transaction>, $plan: record<quota_plan_revision>
) -> option<string> {
  LET $snapshot = SELECT * FROM ONLY $billing;
  IF $snapshot.environment != "sandbox"
  OR $snapshot.latest_event_id = NONE {
    RETURN NONE;
  };
  LET $claim = $snapshot.quota_claim;
  IF $claim = NONE {
    RETURN IF $snapshot.hosted_candidate { "pending_claim" } ELSE { NONE };
  };

  LET $workspace = $claim.workspace;
  LET $account = $claim.billing_account;
  LET $annual = record::tb($billing) = "billing_transaction";
  LET $providerId = $snapshot.subscription_id ?? $snapshot.transaction_id;
  LET $customer = IF $annual { $snapshot.hosted_customer_id } ELSE { $snapshot.customer_id };
  IF $customer != $claim.customer_id { RETURN "review_required"; };

  LET $source = type::record("quota_subscription", ["paddle", "sandbox", $providerId]);
  LET $existing = SELECT * FROM ONLY $source;
  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  LET $ownsItem = $current.subscription = $source;
  LET $now = time::now();
  LET $eventId = $snapshot.latest_event_id;
  LET $status = IF $annual { "active" } ELSE { $snapshot.status };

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
    OR !fn::paddle_quota_can_replace($current, $account, $now) {
      RETURN "blocked_by_assignment";
    };
  };

  UPSERT $source SET
    billing_account = $account,
    source = "provider",
    provider = "paddle:sandbox",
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
        ended_reason = IF $convertingTrial { "paddle_trial_conversion" } ELSE { "paddle_term_expired" },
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
      converted_trial_source: IF $convertingTrial { $current.subscription } ELSE { NONE },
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
  };
  UPDATE $workspace SET paddle_quota_refresh_event = $eventId;
  RETURN "claimed";
} PERMISSIONS NONE;
