-- TiKV 的配额维护等待整个存储排空，主进程与发布桥接进程共用同一个门。
DEFINE TABLE IF NOT EXISTS provisioning_write_gate SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS holder ON provisioning_write_gate TYPE option<string>;
DEFINE FIELD IF NOT EXISTS deadline ON provisioning_write_gate TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS batches ON provisioning_write_gate TYPE array<object> DEFAULT [];
DEFINE FIELD IF NOT EXISTS batches.*.token ON provisioning_write_gate TYPE string;
DEFINE FIELD IF NOT EXISTS batches.*.deadline ON provisioning_write_gate TYPE datetime;
INSERT INTO provisioning_write_gate { id: provisioning_write_gate:global, batches: [] }
  ON DUPLICATE KEY UPDATE batches = batches RETURN NONE;
