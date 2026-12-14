DEFINE FUNCTION OVERWRITE fn::workspace_writes_allowed() -> bool {
  LET $state = SELECT hosted, writable_until FROM ONLY workspace_write_state:current;
  RETURN $state != NONE AND ($state.hosted = false
    OR ($state.hosted = true AND $state.writable_until != NONE AND $state.writable_until > time::now()));
} PERMISSIONS FULL;
