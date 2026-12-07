DEFINE FUNCTION OVERWRITE fn::is_hosted_workspace_item($item: record<quota_subscription_item>) -> bool {
  IF $item.product_plan_revision != NONE {
    RETURN $item.product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"];
  };
  LET $subscription = $item.subscription;
  IF $subscription.source != "provider" OR !($subscription.provider INSIDE ["paddle:sandbox", "paddle:production"]) {
    RETURN false;
  };
  LET $environment = string::split($subscription.provider, ":")[1];
  LET $claim = IF $subscription.provider_transaction_id != NONE {
    LET $billing = type::record("billing_transaction", [$environment, $subscription.provider_transaction_id]);
    $billing.quota_claim
  } ELSE IF $subscription.provider_subscription_id != NONE {
    LET $billing = type::record("billing_subscription", [$environment, $subscription.provider_subscription_id]);
    $billing.quota_claim
  };
  RETURN $claim != NONE AND $claim.workspace = $item.workspace
    AND $claim.billing_account = $subscription.billing_account
    AND $claim.customer_id = $subscription.provider_customer_id;
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::hosted_workspace_write_state($workspace: record<workspace>) -> object {
  LET $hosted = (SELECT VALUE id FROM ONLY quota_subscription_item
    WHERE workspace = $workspace
      AND fn::is_hosted_workspace_item(id)
    LIMIT 1) != NONE;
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
