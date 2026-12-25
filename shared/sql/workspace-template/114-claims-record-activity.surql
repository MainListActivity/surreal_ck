-- 债权人名册与企业账面和普通数据表一样留下活动记录：每次新增、修改、删除都记下
-- 操作人、时间和目标记录。沿用 activity_event，不给两张表加字段，导入与导出不变。
-- 只对本迁移之后的写入生效，不回填历史。
DEFINE EVENT OVERWRITE record_activity ON TABLE creditor_roster
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target_name: "债权人名册", target: $rec.id };
  };
DEFINE EVENT OVERWRITE record_activity ON TABLE enterprise_ledger
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target_name: "企业账面", target: $rec.id };
  };
