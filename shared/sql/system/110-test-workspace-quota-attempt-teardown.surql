-- 只允许已归档、仍能经物化操作确认测试归属的记录随库拆除。
-- 父记录缺失时不能推断归属。所有 UPDATE 仍被拒绝。
DEFINE EVENT OVERWRITE quota_materialization_attempt_immutable ON TABLE quota_materialization_attempt
  WHEN $event = "UPDATE" OR ($event = "DELETE" AND (
    $before.operation.workspace.status != "archived"
    OR $before.operation.workspace.test_origin = NONE
    OR $before.operation.workspace.test_expires_at = NONE
  ))
  THEN {
    THROW "immutable-control-plane-record:quota_materialization_attempt";
  };
