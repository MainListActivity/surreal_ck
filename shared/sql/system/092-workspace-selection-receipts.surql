-- rollback-impact: private additive schema, old Origin ignores these tables. No backfill.
DEFINE TABLE IF NOT EXISTS workspace_selection_receipt SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS binding ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS source_digest ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS subject ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS workspace ON workspace_selection_receipt TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS slug ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS name ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS last_selected_at ON workspace_selection_receipt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS db_name ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS role ON workspace_selection_receipt TYPE string ASSERT $value INSIDE ["admin", "participant"];
DEFINE FIELD IF NOT EXISTS operation_id ON workspace_selection_receipt TYPE string;
DEFINE FIELD IF NOT EXISTS route ON workspace_selection_receipt TYPE string ASSERT $value INSIDE ["startup", "switch"];
DEFINE FIELD IF NOT EXISTS created_at ON workspace_selection_receipt TYPE datetime;
DEFINE FIELD IF NOT EXISTS expires_at ON workspace_selection_receipt TYPE datetime;
DEFINE FIELD IF NOT EXISTS original_expires_at ON workspace_selection_receipt TYPE datetime;
DEFINE FIELD IF NOT EXISTS ticket_required ON workspace_selection_receipt TYPE bool;
DEFINE FIELD IF NOT EXISTS authority ON workspace_selection_receipt TYPE option<object> FLEXIBLE;
DEFINE INDEX IF NOT EXISTS workspace_selection_receipt_operation ON workspace_selection_receipt FIELDS operation_id UNIQUE;
DEFINE INDEX IF NOT EXISTS workspace_selection_receipt_retire ON workspace_selection_receipt FIELDS original_expires_at;

-- The generation survives unrelated writes (including last_selected_at), but not
-- removal, a role change, or an older row being reactivated for the same subject.
DEFINE TABLE IF NOT EXISTS workspace_selection_membership_epoch SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS revision ON workspace_selection_membership_epoch TYPE uuid;
DEFINE EVENT IF NOT EXISTS workspace_selection_member_epoch ON TABLE user_workspace_index
  WHEN $event = "CREATE" OR $event = "DELETE" OR ($event = "UPDATE" AND (
    $before.subject != $after.subject OR $before.email != $after.email OR $before.disabled_at != $after.disabled_at
    OR $before.role != $after.role OR $before.workspace != $after.workspace OR $before.db_name != $after.db_name
  )) THEN {
    IF $event = "DELETE" {
      DELETE type::record("workspace_selection_membership_epoch", record::id($before.id)) RETURN NONE;
    } ELSE {
      UPSERT type::record("workspace_selection_membership_epoch", record::id($after.id))
        SET revision = rand::uuid() RETURN NONE;
    };
  };
