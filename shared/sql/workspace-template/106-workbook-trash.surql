-- 工作簿回收站第一期：只改变生命周期，不删除任何业务数据或对象。
-- 缺省 lifecycle 视为 active，保证旧工作区与旧客户端兼容。
DEFINE FIELD IF NOT EXISTS lifecycle ON TABLE workbook TYPE option<string> DEFAULT "active"
  ASSERT $value = NONE OR $value INSIDE ["active", "trash"]
  MIGRATE EXISTING ROWS AS lifecycle_106 USING "active";
DEFINE FIELD IF NOT EXISTS deleted_at ON TABLE workbook TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS deleted_by ON TABLE workbook TYPE option<record<user>>;
DEFINE FIELD IF NOT EXISTS trash_expires_at ON TABLE workbook TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS trash_operation_id ON TABLE workbook TYPE option<string>
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=128;
DEFINE FIELD IF NOT EXISTS trash_fingerprint ON TABLE workbook TYPE option<string>
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS lifecycle_revision ON TABLE workbook TYPE int DEFAULT 0
  ASSERT $value >= 0
  MIGRATE EXISTING ROWS AS lifecycle_revision_106 USING 0;
DEFINE INDEX IF NOT EXISTS workbook_lifecycle ON TABLE workbook COLUMNS lifecycle;

DEFINE FIELD IF NOT EXISTS workbook ON TABLE workflow_run TYPE option<record<workbook>>;
DEFINE INDEX IF NOT EXISTS workflow_run_workbook_status ON TABLE workflow_run COLUMNS workbook, status;

DEFINE FUNCTION OVERWRITE fn::workbook_is_active($workbook: record<workbook>) -> bool {
  LET $lifecycle = SELECT VALUE lifecycle FROM ONLY $workbook;
  RETURN $lifecycle = NONE OR $lifecycle = "active";
} PERMISSIONS FULL;
DEFINE FUNCTION OVERWRITE fn::entity_workbook_is_active($table: string) -> bool {
  LET $binding = SELECT VALUE workbook FROM sheet WHERE table_name = $table LIMIT 1;
  IF array::len($binding) = 0 { RETURN true; };
  RETURN fn::workbook_is_active($binding[0]);
} PERMISSIONS FULL;
DEFINE FUNCTION OVERWRITE fn::entity_workbook_is_active_for_record($record: record) -> bool {
  LET $table = record::tb($record.id);
  RETURN fn::entity_workbook_is_active($table);
} PERMISSIONS FULL;

-- 系统工作簿（目前由 claims_reconciliation 绑定）永远不可进入回收站。
DEFINE EVENT OVERWRITE workbook_trash_lifecycle_guard ON TABLE workbook
  WHEN $event = "DELETE" OR $event = "UPDATE"
  THEN {
    IF $event = "DELETE" {
      THROW "workbook:delete-forbidden";
    };
    LET $before_lifecycle = $before.lifecycle ?? "active";
    LET $after_lifecycle = $after.lifecycle ?? "active";
    IF $after.id = workbook:claims_reconciliation OR $after.template_key = "system" {
      IF $after_lifecycle = "trash" OR $before_lifecycle = "trash" {
        THROW "workbook:system-workbook-forbidden";
      };
    };
    IF $before_lifecycle = "trash" AND $after_lifecycle = "trash" {
      THROW "workbook:trash-read-only";
    };
    IF $before_lifecycle != $after_lifecycle {
      IF !([$before_lifecycle, $after_lifecycle] CONTAINS "active")
        OR !([$before_lifecycle, $after_lifecycle] CONTAINS "trash") {
        THROW "workbook:invalid-lifecycle-transition";
      };
      IF $after.lifecycle_revision != ($before.lifecycle_revision ?? 0) + 1
        OR $after.trash_operation_id = NONE OR $after.trash_fingerprint = NONE {
        THROW "workbook:lifecycle-precondition-required";
      };
      IF $after_lifecycle = "trash" {
      IF $after.deleted_at = NONE OR $after.deleted_by = NONE OR $after.trash_expires_at = NONE
        OR $after.trash_expires_at < time::now()
        OR $after.trash_expires_at > time::now() + duration::from_millis(2592000000) {
        THROW "workbook:trash-retention-invalid";
      };
      LET $running_workflow = SELECT VALUE id FROM workflow_run
        WHERE status IN ["running", "suspended", "waiting", "pending", "paused"]
          AND (workbook = NONE OR workbook = $after.id) LIMIT 1;
      IF array::len($running_workflow) > 0 {
        THROW "workbook:running-workflow-blocks-trash";
      };
      LET $open_meeting = SELECT VALUE id FROM roster_meeting
        WHERE status = "open" AND (ends_at = NONE OR ends_at > time::now())
          AND roster_sheet.workbook = $after.id LIMIT 1;
      IF array::len($open_meeting) > 0 {
        THROW "workbook:open-meeting-blocks-trash";
      };
      -- meeting_v2_room 没有 workbook 外键，无法安全归属时按未知依赖阻止。
      LET $unknown_meeting = SELECT VALUE id FROM meeting_v2_room
        WHERE expires_at = NONE OR expires_at > time::now() LIMIT 1;
      IF array::len($unknown_meeting) > 0 {
        THROW "workbook:unresolved-meeting-blocks-trash";
      };
      LET $has_claim_sheet = SELECT VALUE id FROM sheet
        WHERE workbook = $after.id AND table_name = "creditor_roster" LIMIT 1;
      IF array::len($has_claim_sheet) > 0 {
        LET $active_claim_link = SELECT VALUE id FROM claim_access_token
          WHERE status = "active" LIMIT 1;
        IF array::len($active_claim_link) > 0 {
          THROW "workbook:active-claim-link-blocks-trash";
        };
      };
      } ELSE {
        IF $after.deleted_at != NONE OR $after.deleted_by != NONE OR $after.trash_expires_at != NONE {
          THROW "workbook:restore-metadata-invalid";
        };
      };
    };
  };

DEFINE EVENT OVERWRITE sheet_trash_write_guard ON TABLE sheet
  WHEN $event IN ["CREATE", "UPDATE", "DELETE"]
  THEN {
    LET $binding = IF $event = "DELETE" { $before.workbook } ELSE { $after.workbook };
    IF $binding != NONE AND !fn::workbook_is_active($binding) {
      THROW "workbook:trash-read-only";
    };
  };

DEFINE EVENT OVERWRITE dashboard_trash_write_guard ON TABLE dashboard_page
  WHEN $event IN ["CREATE", "UPDATE", "DELETE"]
  THEN {
    LET $binding = IF $event = "DELETE" { $before.workbook } ELSE { $after.workbook };
    IF $binding != NONE AND !fn::workbook_is_active($binding) {
      THROW "workbook:trash-read-only";
    };
  };

ALTER TABLE workbook PERMISSIONS
  FOR select WHERE session::ac() NOTINSIDE ["roster_meeting_gateway", "system_workbook"] AND $auth != NONE
  FOR create WHERE session::ac() NOTINSIDE ["roster_meeting_gateway", "system_workbook"] AND $auth.is_admin = true
  FOR update WHERE session::ac() NOTINSIDE ["roster_meeting_gateway", "system_workbook"] AND $auth.is_admin = true
  FOR delete NONE;
