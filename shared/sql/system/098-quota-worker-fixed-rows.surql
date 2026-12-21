-- 首次插入会与同库的业务事务竞争配额代际键。启动环路前仅补缺行。
-- tick_count = 0、无成功时间表示还没有任何真实心跳。
BEGIN TRANSACTION;
FOR $entry IN [
  { key: "provider_events", name: "provider-events" },
  { key: "paddle_events", name: "paddle-events" },
  { key: "operator_intents", name: "operator-intents" },
  { key: "materialization", name: "materialization" },
  { key: "boundary_sweep", name: "lifecycle-boundaries" },
  { key: "native_audit", name: "native-audit" }
] {
  LET $heartbeat = type::record("quota_worker_heartbeat", $entry.key);
  IF !record::exists($heartbeat) {
    CREATE $heartbeat CONTENT {
      loop: $entry.name, worker_id: "unassigned", tick_count: 0,
      consecutive_errors: 0, timeouts: 0
    };
  };
};
FOR $name IN ["control_plane_sweep", "native_audit_sweep"] {
  IF array::len((SELECT VALUE id FROM quota_sweep_cursor WHERE sweep_name = $name LIMIT 1)) = 0 {
    CREATE quota_sweep_cursor CONTENT {
      sweep_name: $name, epoch: 0, fencing_token: 0, attempt_count: 0
    };
  };
};
COMMIT TRANSACTION;
