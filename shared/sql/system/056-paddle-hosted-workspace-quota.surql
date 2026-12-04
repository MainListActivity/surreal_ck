-- 从签名通知归一化的目录事实，与运营认领分开维护。
DEFINE FIELD IF NOT EXISTS latest_event_id ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS hosted_candidate ON TABLE billing_subscription TYPE option<bool>;
DEFINE FIELD IF NOT EXISTS hosted_price_code ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS seat_quantity ON TABLE billing_subscription TYPE option<int>;
DEFINE FIELD IF NOT EXISTS current_period_start ON TABLE billing_subscription TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS current_period_end ON TABLE billing_subscription TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS scheduled_end_at ON TABLE billing_subscription TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS quota_claim ON TABLE billing_subscription TYPE option<object>;
DEFINE FIELD IF NOT EXISTS quota_claim.workspace ON TABLE billing_subscription TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS quota_claim.billing_account ON TABLE billing_subscription TYPE record<billing_account>;
DEFINE FIELD IF NOT EXISTS quota_claim.customer_id ON TABLE billing_subscription TYPE string;
DEFINE FIELD IF NOT EXISTS quota_claim.claimed_by_subject ON TABLE billing_subscription TYPE string;
DEFINE FIELD IF NOT EXISTS quota_claim.claimed_at ON TABLE billing_subscription TYPE datetime;
DEFINE FIELD IF NOT EXISTS quota_state ON TABLE billing_subscription
  TYPE option<"pending_claim" | "claimed" | "blocked_by_assignment" | "review_required">;
DEFINE FIELD IF NOT EXISTS seat_quantity ON TABLE quota_subscription_item TYPE option<int>
  ASSERT $value = NONE
  OR $value > 0;
DEFINE FIELD IF NOT EXISTS paddle_quota_refresh_event ON TABLE workspace TYPE option<string>;

-- 由新账单快照或首次认领在同一事务调用。刷新标记随订阅项一起提交。
DEFINE FUNCTION IF NOT EXISTS fn::project_paddle_sandbox_quota(
  $billing: record<billing_subscription>, $plan: record<quota_plan_revision>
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
  LET $source = type::record("quota_subscription", ["paddle", "sandbox", $snapshot.subscription_id]);
  LET $existing = SELECT * FROM ONLY $source;
  LET $current = SELECT * FROM ONLY quota_subscription_item WHERE active_workspace = $workspace LIMIT 1;
  LET $ownsItem = $current.subscription = $source;
  LET $now = time::now();
  LET $eventId = $snapshot.latest_event_id;
  LET $status = $snapshot.status;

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
  OR $snapshot.customer_id != $claim.customer_id
  OR $existing.status = "canceled"
  OR $status NOTINSIDE ["active", "past_due"]
  OR (
    $active
    AND (
      $snapshot.seat_quantity = NONE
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
    LET $oldSource = IF $current != NONE {
      SELECT
        status,
        source,
        billing_account
      FROM ONLY $current.subscription;
    } ELSE {
      NONE;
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
    OR (
      $current != NONE
      AND (
        $oldSource.source != "manual"
        OR $oldSource.status != "trialing"
        OR $oldSource.billing_account != $account
      )
    ) {
      RETURN "blocked_by_assignment";
    };
  };

  UPSERT $source SET
    billing_account = $account,
    source = "provider",
    provider = "paddle:sandbox",
    provider_customer_id = $claim.customer_id,
    provider_subscription_id = $snapshot.subscription_id,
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
        ended_reason = "paddle_trial_conversion",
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
      converted_trial_source: $current.subscription,
      converted_trial_at: IF $current != NONE {
        $now;
      } ELSE {
        NONE;
      },
      converted_trial_event: IF $current != NONE {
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
