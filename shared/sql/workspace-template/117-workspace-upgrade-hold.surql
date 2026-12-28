-- 升级暂停期间拦住成员写入。标记单独存为一行，不改订阅与试用的到期状态。
-- 会议网关与会议归档使用各自的登录身份，进行中的会议照常记票和归档。
DEFINE FUNCTION OVERWRITE fn::workspace_writes_allowed() -> bool {
  IF record::exists(workspace_write_state:upgrade)
    AND session::ac() NOTINSIDE ["roster_meeting_gateway", "meeting_v2_gateway", "system_workbook"] { RETURN false; };
  LET $state = SELECT hosted, writable_until FROM ONLY workspace_write_state:current;
  RETURN $state != NONE AND ($state.hosted = false
    OR ($state.hosted = true AND $state.writable_until != NONE AND $state.writable_until > time::now()));
} PERMISSIONS FULL;
