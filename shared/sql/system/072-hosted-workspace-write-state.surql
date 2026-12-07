DEFINE FUNCTION OVERWRITE fn::hosted_workspace_write_state($workspace: record<workspace>) -> object {
  LET $hosted = (SELECT VALUE id FROM ONLY quota_subscription_item
    WHERE workspace = $workspace
      AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"]
    LIMIT 1) != NONE;
  LET $item = SELECT effective_until, subscription.grace_until AS grace_until, subscription.status AS source_status
    FROM ONLY quota_subscription_item
    WHERE active_workspace = $workspace
      AND status = "active" AND effective_from <= time::now()
      AND (subscription.status = "active" OR subscription.status = "past_due")
      AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"]
    LIMIT 1;
  LET $until = IF $item.source_status = "past_due" AND $item.grace_until != NONE
    AND ($item.effective_until = NONE OR $item.grace_until < $item.effective_until) {
    $item.grace_until
  } ELSE { $item.effective_until };
  RETURN { hosted: $hosted, writable_until: $until,
    read_only: $hosted AND ($until = NONE OR $until <= time::now()) };
} PERMISSIONS NONE;
