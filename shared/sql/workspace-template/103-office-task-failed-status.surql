-- 任务失败态收敛：允许 office_task 进入 failed，并允许重试时从 failed 回到 open/in_progress；
-- 仅 done / cancelled 为封闭终态。trigger 落 failed 时复用 office_reconcile_wake 立即唤醒对账。
DEFINE FIELD OVERWRITE status ON TABLE office_task TYPE string DEFAULT "open"
  ASSERT $value INSIDE ["open", "in_progress", "blocked", "done", "cancelled", "failed"];

DEFINE EVENT OVERWRITE office_task_status_guard ON TABLE office_task
  WHEN $event = "UPDATE" AND $after.status != $before.status
  THEN {
    IF $before.status NOTINSIDE ["open", "in_progress", "blocked", "failed"] {
      THROW "office_task: terminal status cannot change";
    };
  };

DEFINE EVENT OVERWRITE employee_trigger_failed_reconcile_wake ON TABLE employee_trigger
  WHEN $event = "UPDATE" AND $before.status != "failed" AND $after.status = "failed"
  THEN {
    LET $employee = $after.employee;
    UPSERT type::record("office_reconcile_wake", [$employee])
      SET employee = $employee, revision = rand::uuid();
  };
