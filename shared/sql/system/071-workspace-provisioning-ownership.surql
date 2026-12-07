DEFINE FIELD IF NOT EXISTS provisioning_operation ON workspace TYPE option<string>;
DEFINE FIELD IF NOT EXISTS provisioning_execution ON workspace TYPE option<string>;
DEFINE FIELD IF NOT EXISTS provisioning_lease_until ON workspace TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS provisioning_database_id ON workspace TYPE option<int>;
DEFINE FIELD IF NOT EXISTS provisioning_database_marker ON workspace TYPE option<string>;
DEFINE FIELD IF NOT EXISTS provisioning_compensation ON workspace TYPE option<record<workspace_provisioning_compensation>>;
DEFINE FIELD IF NOT EXISTS execution ON ops_invitation TYPE option<string>;
DEFINE FIELD IF NOT EXISTS execution_until ON ops_invitation TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS repair_workspace ON ops_invitation TYPE option<record<workspace>>;
DEFINE FIELD IF NOT EXISTS repair_request_digest ON ops_invitation TYPE option<string>;

DEFINE TABLE IF NOT EXISTS workspace_provisioning_compensation SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON workspace_provisioning_compensation TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS operation ON workspace_provisioning_compensation TYPE string;
DEFINE FIELD IF NOT EXISTS execution ON workspace_provisioning_compensation TYPE string;
DEFINE FIELD IF NOT EXISTS reason ON workspace_provisioning_compensation TYPE string;
DEFINE FIELD IF NOT EXISTS created_at ON workspace_provisioning_compensation TYPE datetime DEFAULT time::now();
DEFINE EVENT IF NOT EXISTS provisioning_compensation_immutable ON workspace_provisioning_compensation
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "immutable-provisioning-compensation"; };

DEFINE EVENT OVERWRITE resource_entitlement_immutable ON resource_entitlement
  WHEN $event = "UPDATE" OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE
    AND $before.workspace.hosted_purge_started_at = NONE AND $before.workspace.provisioning_compensation = NONE)
  THEN { THROW "immutable-control-plane-record:resource_entitlement"; };

DEFINE EVENT OVERWRITE quota_policy_projection_immutable ON quota_policy_projection
  WHEN $event = "UPDATE" OR ($event = "DELETE" AND $before.workspace.test_expires_at = NONE
    AND $before.workspace.hosted_purge_started_at = NONE AND $before.workspace.provisioning_compensation = NONE)
  THEN { THROW "immutable-control-plane-record:quota_policy_projection"; };
