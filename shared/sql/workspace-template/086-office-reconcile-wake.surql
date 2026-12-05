-- 调度控制面：只保留最新唤醒版本与员工身份，不复制源记录 ID、内容或回复。
DEFINE TABLE IF NOT EXISTS office_reconcile_wake SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS employee ON TABLE office_reconcile_wake TYPE option<record<user>>;
DEFINE FIELD IF NOT EXISTS revision ON TABLE office_reconcile_wake TYPE uuid;

DEFINE EVENT OVERWRITE office_task_reconcile_wake ON TABLE office_task
  WHEN $event = "CREATE" AND $after.assignee.kind = "virtual"
  THEN {
    LET $employee = $after.assignee;
    UPSERT type::record("office_reconcile_wake", [$employee])
      SET employee = $employee, revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE office_request_reconcile_wake ON TABLE user_notification
  WHEN $event INSIDE ["CREATE", "UPDATE"]
    AND $after.purpose = "office-request" AND $after.from_employee != NONE
    AND $before.resolved_at = NONE AND $after.resolved_at != NONE
  THEN {
    LET $employee = $after.from_employee;
    UPSERT type::record("office_reconcile_wake", [$employee])
      SET employee = $employee, revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE office_meta_reconcile_wake ON TABLE office_meta
  WHEN $event INSIDE ["CREATE", "UPDATE"]
    AND string::trim($after.goal) != "" AND $after.primary_contact != NONE
    AND ($event = "CREATE" OR string::trim($before.goal) = "" OR $before.primary_contact = NONE)
  THEN {
    UPSERT office_reconcile_wake:workspace SET revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE office_reactivated_reconcile_wake ON TABLE user
  WHEN $event = "UPDATE" AND $after.kind = "virtual"
    AND $before.virtual_profile.status = "paused" AND $after.virtual_profile.status = "active"
  THEN {
    LET $employee = $after.id;
    UPSERT type::record("office_reconcile_wake", [$employee])
      SET employee = $employee, revision = rand::uuid();
  };
