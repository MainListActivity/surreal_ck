-- 097 reprojects Paddle quota from 086's current projection and defers only plan/seat changes.
-- rollback-impact: reviewed change_history is optional and ignored by older readers; removing it is safe after this feature is retired.
-- Cancellation, pause and past_due state updates remain authoritative immediately.
DEFINE FIELD IF NOT EXISTS scheduled_action ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS effective_projection_at ON TABLE paddle_period_end_change TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS change_history ON TABLE paddle_period_end_change TYPE array;

DEFINE FUNCTION OVERWRITE fn::project_paddle_quota($billing: record<billing_subscription | billing_transaction>, $plan: record<quota_plan_revision>, $liveAutoClaim: bool) -> option<string> {
  LET $snapshot = SELECT * FROM ONLY $billing;
  LET $periodEndId = IF record::tb($billing) = "billing_subscription" {
    SELECT VALUE id FROM paddle_period_end_change
      WHERE subscription_id = $snapshot.subscription_id
        AND state INSIDE ["pending", "executing", "retryable", "applied"]
      LIMIT 1;
  } ELSE { [] };
  LET $periodEnd = IF array::len($periodEndId) > 0 {
    SELECT * FROM ONLY $periodEndId[0];
  } ELSE { NONE };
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
  LET $ownsItem = $current != NONE AND $current.subscription = $source;
  LET $now = time::now();
  LET $eventId = $snapshot.latest_event_id;
  LET $status = IF $annual {
    "active";
  } ELSE {
    $snapshot.status;
  };

  -- Paddle may report the target plan/seat before the application-owned effective_at.
  -- Keep the current entitlement item until the effective timestamp, while allowing
  -- cancellation, pause and past_due state updates below to proceed normally.
  LET $deferPlanSeat = $status INSIDE ["active", "past_due"]
    AND $periodEnd != NONE
    AND $periodEnd.state INSIDE ["pending", "executing", "retryable", "applied"]
    AND $periodEnd.effective_at > $now
    -- Paddle can deliver the plan and seat changes in separate updates.  If either
    -- field has reached the scheduled target, defer the whole local plan/seat
    -- entitlement until effective_at; cancellation/pause handling above remains
    -- immediate and authoritative.
    AND (
      ($periodEnd.target_plan != $periodEnd.old_plan
        AND $snapshot.hosted_price_code = $periodEnd.target_plan)
      OR ($periodEnd.target_seats != $periodEnd.old_seats
        AND $snapshot.seat_quantity = $periodEnd.target_seats)
    );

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
    cancel_at_period_end = ($snapshot.scheduled_action = "cancel"),
    cancel_at = IF $snapshot.scheduled_action = "cancel" {
      $snapshot.scheduled_end_at;
    } ELSE {
      NONE;
    },
    expires_at = IF $active {
      $end;
    } ELSE {
      NONE;
    },
    correlation_id = $eventId,
    causation_id = $eventId;

  IF $ownsItem {
    IF $deferPlanSeat {
      UPDATE $current.id SET
        revision += 1,
        correlation_id = $eventId,
        causation_id = $eventId;
    } ELSE {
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
    };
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

DEFINE FUNCTION OVERWRITE fn::project_paddle_webhook_quota(
  $billing: record<billing_subscription | billing_transaction>,
  $plan: record<quota_plan_revision>,
  $sandboxClaimId: option<record<paddle_checkout_claim>>,
  $annualPayment: option<object>,
) -> option<object> {
  LET $snapshot = SELECT * FROM ONLY $billing;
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
          RETURN fn::mark_paddle_live_review($billing, $limit, $eventId);
        };
      };
    };
  } ELSE IF $snapshot.quota_claim = NONE AND $sandboxClaimId != NONE {
    IF ($snapshot.status = "active" OR record::tb($billing) = "billing_transaction")
      AND $snapshot.hosted_candidate AND fn::paddle_hosted_product_revision($snapshot, $plan) = NONE {
      RETURN fn::mark_paddle_live_review($billing, "product_mapping_missing", $snapshot.latest_event_id);
    };
    fn::redeem_paddle_checkout_claim($billing, $sandboxClaimId);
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

DEFINE FUNCTION OVERWRITE fn::project_paddle_period_end_due($billing: record<billing_subscription>, $plan: record<quota_plan_revision>) -> option<string> {
  LET $pending = SELECT * FROM ONLY paddle_period_end_change
    WHERE subscription_id = $billing.subscription_id
      AND state = "applied" LIMIT 1;
  IF $pending = NONE OR $pending.effective_at > time::now() {
    RETURN NONE;
  };

  -- A real provider cancellation or pause supersedes a local period-end
  -- reduction.  Finish the local row without alarming or writing the target.
  LET $snapshot = SELECT * FROM ONLY $billing;
  IF $snapshot.status INSIDE ["canceled", "paused"] {
    RETURN "canceled";
  };
  LET $source = type::record("quota_subscription", ["paddle", $billing.environment, $billing.subscription_id]);

  -- The provider snapshot may have arrived with only one half of the target
  -- (for example, plan changed before the seat quantity).  At effective_at the
  -- application-owned pending row is authoritative for both fields.  Resolve the
  -- target catalog record and project it atomically, rather than waiting for a
  -- second Paddle webhook that may never arrive.
  LET $targetPrice = SELECT * FROM ONLY paddle_hosted_product_price
    WHERE record::id(id)[0] = $billing.environment
      AND price_code = $pending.target_plan LIMIT 1;
  IF $targetPrice = NONE OR $targetPrice.product_revision = NONE {
    THROW "paddle-period-end-target-price-missing";
  };
  LET $item = SELECT * FROM ONLY quota_subscription_item
    WHERE active_workspace = $pending.workspace AND status = "active" LIMIT 1;
  IF $item = NONE OR $item.subscription != $source {
    -- A different authorized source owns the current item. The old period-end
    -- row is superseded, not an authorization/data-integrity review failure.
    RETURN "superseded";
  };
  LET $state = fn::project_paddle_quota($billing, $plan, false);
  IF $state = "review_required" OR $state = NONE {
    RETURN $state;
  };
  -- Re-read the item after the projection. A different authorized subscription
  -- may have replaced it while the provider snapshot was being materialized.
  LET $refreshed = SELECT * FROM ONLY $item.id;
  IF $refreshed = NONE OR $refreshed.status != "active" OR $refreshed.subscription != $source {
    RETURN "review_required";
  };
  UPDATE $refreshed.id SET
    product_plan_revision = $targetPrice.product_revision,
    seat_quantity = $pending.target_seats,
    revision += 1,
    paddle_entitlement_changed_at = time::now(),
    paddle_entitlement_change_event = $billing.latest_event_id,
    correlation_id = $billing.latest_event_id,
    causation_id = $billing.latest_event_id;
  RETURN "claimed";
} PERMISSIONS NONE;
