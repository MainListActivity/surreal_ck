DEFINE FUNCTION OVERWRITE fn::hosted_workspace_write_state($workspace: record<workspace>) -> object {
  LET $hosted = (SELECT VALUE id FROM ONLY quota_subscription_item
    WHERE workspace = $workspace
      AND fn::is_hosted_workspace_item(id)
    LIMIT 1) != NONE;
  IF !$hosted {
    LET $trial = SELECT VALUE id FROM ONLY quota_subscription_item
      WHERE workspace = $workspace AND subscription.source = "manual" AND
        (subscription.trial_end != NONE OR product_plan_revision.plan.plan_key = "pro_trial"
          OR plan_revision.template_kind = "trial") LIMIT 1;
    IF $trial = NONE { RETURN { hosted: false, writable_until: NONE, read_only: false }; };
    LET $at = time::now();
    LET $grant = SELECT effective_until, subscription.trial_end AS trial_end FROM ONLY quota_subscription_item
      WHERE active_workspace = $workspace AND status = "active" AND effective_from <= $at
        AND subscription.status INSIDE ["active", "trialing", "past_due"]
        AND (subscription.status != "trialing" OR (subscription.trial_start <= $at AND subscription.trial_end > $at))
      LIMIT 1;
    LET $deadline = IF $grant.trial_end != NONE AND ($grant.effective_until = NONE OR $grant.trial_end < $grant.effective_until) {
      $grant.trial_end
    } ELSE { $grant.effective_until };
    RETURN { trial: true, hosted: $grant = NONE OR $deadline != NONE, writable_until: $deadline,
      read_only: $grant = NONE OR ($deadline != NONE AND $deadline <= $at) };
  };
  LET $item = SELECT effective_until, subscription.grace_until AS grace_until, subscription.status AS source_status
    FROM ONLY quota_subscription_item
    WHERE active_workspace = $workspace
      AND status = "active" AND effective_from <= time::now()
      AND (subscription.status = "active" OR subscription.status = "past_due")
      AND fn::is_hosted_workspace_item(id)
    LIMIT 1;
  LET $until = IF $item.source_status = "past_due" AND $item.grace_until != NONE
    AND ($item.effective_until = NONE OR $item.grace_until < $item.effective_until) {
    $item.grace_until
  } ELSE { $item.effective_until };
  RETURN { hosted: $hosted, writable_until: $until,
    read_only: $hosted AND ($until = NONE OR $until <= time::now()) };
} PERMISSIONS NONE;
