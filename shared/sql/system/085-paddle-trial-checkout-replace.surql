-- 托管 checkout 自服务升级修复：邀请链路开通的试用工作区一律是 manual+active
--（invite-service 以 manual 商业套餐分配试用计划），而原判定只放行 manual+trialing，
-- 导致全部试用工作区 checkout 被判 assignment-conflict、自服务购买通道关闭。
-- 放宽 manual 分支：试用模板（template_kind = trial）的 manual+active 同样可被付费替换；
-- 非试用的 manual 分配（运营赠送/合同性质安排）维持不可替换，仍走人工处理。
DEFINE FUNCTION OVERWRITE fn::paddle_quota_can_replace(
  $item: option<object>,
  $account: record<billing_account>,
  $now: datetime,
  $environment: option<string>
) -> bool {
  IF $item = NONE {
    RETURN true;
  };
  LET $old = SELECT * FROM ONLY $item.subscription;
  RETURN $old.billing_account = $account
  AND (
    (
      $old.source = "manual"
      AND (
        $old.status = "trialing"
        OR (
          $old.status = "active"
          AND $item.plan_revision.template_kind = "trial"
        )
      )
    )
    OR (
      $old.provider = "paddle:" + ($environment ?? "sandbox")
      AND $item.effective_until != NONE
      AND $item.effective_until <= $now
    )
  );
} PERMISSIONS NONE;

-- 同步放宽试用转换审计判定：manual+active 试用被付费替换时，
-- ended_reason 与 converted_trial_* 按试用转换记录（而非 paddle_term_expired）。
DEFINE FUNCTION OVERWRITE fn::project_paddle_quota($billing: record<billing_subscription | billing_transaction>, $plan: record<quota_plan_revision>, $liveAutoClaim: bool) -> option<string> {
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

  LET $mapped = IF $active { fn::paddle_hosted_product_revision($snapshot, $plan) } ELSE { NONE };
  IF $active AND $mapped = NONE {
    RETURN "review_required";
  };
  LET $previous = IF $ownsItem { $current } ELSE {
    SELECT product_plan_revision FROM ONLY quota_subscription_item WHERE subscription = $source AND workspace = $workspace
      ORDER BY effective_from DESC LIMIT 1
  };
  LET $product = IF !$active OR ($ownsItem AND $previous.product_plan_revision = NONE)
    OR $previous.product_plan_revision.plan = $mapped.plan {
    $previous.product_plan_revision;
  } ELSE {
    $mapped;
  };
  IF $ownsItem AND $active AND $previous.product_plan_revision != NONE
    AND $product != $previous.product_plan_revision AND $snapshot.live_binding_issue != NONE {
    RETURN "review_required";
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
      paddle_entitlement_changed_at = IF $active AND (seat_quantity != $snapshot.seat_quantity OR product_plan_revision != $product) {
        $snapshot.occurred_at;
      } ELSE { paddle_entitlement_changed_at },
      paddle_entitlement_change_event = IF $active AND (seat_quantity != $snapshot.seat_quantity OR product_plan_revision != $product) {
        $eventId;
      } ELSE { paddle_entitlement_change_event },
      product_plan_revision = $product,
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
    LET $convertingTrial = $current != NONE
    AND $current.subscription.source = "manual"
    AND (
      $current.subscription.status = "trialing"
      OR (
        $current.subscription.status = "active"
        AND $current.plan_revision.template_kind = "trial"
      )
    );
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
      product_plan_revision: $product,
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
