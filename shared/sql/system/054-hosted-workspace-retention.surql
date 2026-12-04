DEFINE FIELD IF NOT EXISTS hosted_subscription_ended_at ON workspace TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS hosted_export_handoff_ref ON workspace TYPE option<string>
  ASSERT $value = NONE OR (string::len(string::trim($value)) > 0 AND string::len($value) <= 160);
DEFINE FIELD IF NOT EXISTS hosted_retention_hold ON workspace TYPE option<bool>;
DEFINE FIELD IF NOT EXISTS hosted_purge_started_at ON workspace TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS workspace_hosted_subscription_end ON workspace COLUMNS hosted_subscription_ended_at;

DEFINE EVENT IF NOT EXISTS hosted_workspace_export_handoff_required ON workspace
  WHEN $event INSIDE ["CREATE", "UPDATE"]
    AND $after.hosted_subscription_ended_at != NONE
    AND ($event = "CREATE" OR $after.hosted_subscription_ended_at != $before.hosted_subscription_ended_at)
    AND $after.hosted_export_handoff_ref = NONE
  THEN { THROW "hosted-workspace-export-handoff-required"; };

DEFINE EVENT IF NOT EXISTS hosted_workspace_purge_fence ON workspace
  WHEN $event = "UPDATE" AND $before.hosted_purge_started_at != NONE
  AND ($after.hosted_purge_started_at != $before.hosted_purge_started_at
    OR $after.hosted_subscription_ended_at != $before.hosted_subscription_ended_at
    OR $after.hosted_export_handoff_ref != $before.hosted_export_handoff_ref
    OR $after.hosted_retention_hold != $before.hosted_retention_hold
    OR $after.status != "archived"
    OR $after.db_name != $before.db_name)
  THEN { THROW "hosted-workspace-purge-in-progress"; };

DEFINE EVENT IF NOT EXISTS hosted_workspace_subscription_fence ON quota_subscription_item
  WHEN $event INSIDE ["CREATE", "UPDATE"] AND $after.status INSIDE ["scheduled", "active"]
    AND $after.workspace.hosted_purge_started_at != NONE
  THEN { THROW "hosted-workspace-unavailable-for-subscription"; };

-- 复用 050 的拆除规则，只有真正进入拆除阶段的托管库增加 DELETE 豁免；UPDATE 保持不变。
DEFINE EVENT OVERWRITE quota_override_revision_immutable ON TABLE quota_override_revision
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_override_revision";
  };

DEFINE EVENT OVERWRITE resource_entitlement_immutable ON TABLE resource_entitlement
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:resource_entitlement";
  };

DEFINE EVENT OVERWRITE quota_policy_projection_immutable ON TABLE quota_policy_projection
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_policy_projection";
  };

DEFINE EVENT OVERWRITE entitlement_operation_immutable ON TABLE entitlement_operation
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:entitlement_operation";
  };

DEFINE EVENT OVERWRITE quota_materialization_terminal_guard ON TABLE quota_materialization_operation
  WHEN ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
    OR (
      $event = "UPDATE"
      AND $before.status INSIDE ["succeeded", "superseded"]
    )
  THEN {
    THROW "immutable-terminal-operation:quota_materialization_operation";
  };

DEFINE EVENT OVERWRITE quota_operator_intent_immutable ON TABLE quota_operator_intent
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_operator_intent";
  };

DEFINE EVENT OVERWRITE quota_audit_event_immutable ON TABLE quota_audit_event
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_audit_event";
  };

DEFINE EVENT OVERWRITE quota_notification_outbox_immutable ON TABLE quota_notification_outbox
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_notification_outbox";
  };

DEFINE EVENT OVERWRITE quota_migration_inventory_immutable ON TABLE quota_migration_inventory
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_migration_inventory";
  };

DEFINE EVENT OVERWRITE quota_migration_assignment_immutable ON TABLE quota_migration_assignment
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_migration_assignment";
  };

DEFINE EVENT OVERWRITE quota_migration_signal_immutable ON TABLE quota_migration_signal
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:quota_migration_signal";
  };

DEFINE EVENT OVERWRITE content_grant_immutable ON TABLE content_grant
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:content_grant";
  };

DEFINE EVENT OVERWRITE workspace_product_entitlement_immutable ON TABLE workspace_product_entitlement
  WHEN $event = "UPDATE"
    OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE)
  THEN {
    THROW "immutable-control-plane-record:workspace_product_entitlement";
  };

DEFINE EVENT OVERWRITE product_entitlement_audit_immutable ON TABLE product_entitlement_audit
  WHEN ($event = "DELETE" AND $before.workspace.test_expires_at = NONE AND $before.workspace.hosted_purge_started_at = NONE) OR (
    $event = "UPDATE" AND (
      $before.entitlement != NONE
      OR $after.entitlement = NONE
      OR $before.actor_subject != $after.actor_subject
      OR $before.action != $after.action
      OR $before.idempotency_key != $after.idempotency_key
      OR $before.request_digest != $after.request_digest
      OR $before.product_plan_revision != $after.product_plan_revision
      OR $before.workspace != $after.workspace
      OR $before.reason != $after.reason
    )
  ) THEN {
    THROW "immutable-control-plane-record:product_entitlement_audit";
  };
