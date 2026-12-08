-- 唤醒信号仅供调度控制面使用。任务、回复和租约仍以原表为准。
DEFINE FIELD IF NOT EXISTS kind ON TABLE office_reconcile_wake TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["employee", "triggers", "claims"];

DEFINE EVENT OVERWRITE office_reactivated_reconcile_wake ON TABLE user
  WHEN ($before.kind = "virtual" OR $after.kind = "virtual")
    AND ($event != "UPDATE" OR $before.virtual_profile.status != $after.virtual_profile.status)
  THEN {
    LET $employee = $after.id ?? $before.id;
    UPSERT type::record("office_reconcile_wake", ["employee", $employee])
      SET kind = "employee", employee = $employee, revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE employee_trigger_reconcile_wake ON TABLE employee_trigger
  WHEN ($before.status INSIDE ["pending", "leased", "running"]
        OR $after.status INSIDE ["pending", "leased", "running"])
    AND ($event != "UPDATE" OR $before.status != $after.status
         OR $before.lease_expires_at != $after.lease_expires_at)
  THEN {
    LET $employee = $after.employee ?? $before.employee;
    UPSERT type::record("office_reconcile_wake", ["triggers", $employee])
      SET kind = "triggers", employee = $employee, revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE claims_workbook_reconcile_wake ON TABLE workbook
  WHEN ($before.risk_reminders_enabled = true OR $after.risk_reminders_enabled = true)
    AND ($before.template.key = "bankruptcy-claims" OR $after.template.key = "bankruptcy-claims")
    AND ($event != "UPDATE" OR $before.risk_reminders_enabled != $after.risk_reminders_enabled
         OR $before.template != $after.template)
  THEN {
    UPSERT office_reconcile_wake:claims SET kind = "claims", revision = rand::uuid();
  };

DEFINE EVENT OVERWRITE claims_template_reconcile_wake ON TABLE workbook_template
  WHEN ($before.key = "bankruptcy-claims" OR $after.key = "bankruptcy-claims")
    AND ($event != "UPDATE" OR $before.key != $after.key)
  THEN {
    UPSERT office_reconcile_wake:claims SET kind = "claims", revision = rand::uuid();
  };
