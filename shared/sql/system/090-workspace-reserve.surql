-- 备用库不进入 workspace。固定 builder 记录保证所有进程最多只有一个在建库。
DEFINE TABLE IF NOT EXISTS workspace_reserve SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS db_name ON workspace_reserve TYPE string;
DEFINE FIELD IF NOT EXISTS physical_id ON workspace_reserve TYPE int;
DEFINE FIELD IF NOT EXISTS marker ON workspace_reserve TYPE string;
DEFINE FIELD IF NOT EXISTS version ON workspace_reserve TYPE int;
DEFINE FIELD IF NOT EXISTS ready ON workspace_reserve TYPE bool;
DEFINE FIELD IF NOT EXISTS touched ON workspace_reserve TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS reserve_database_unique ON workspace_reserve FIELDS db_name UNIQUE;

DEFINE TABLE IF NOT EXISTS workspace_reserve_monitor SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS empty_since ON workspace_reserve_monitor TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS alerted ON workspace_reserve_monitor TYPE bool DEFAULT false;
DEFINE FIELD IF NOT EXISTS generation ON workspace_reserve_monitor TYPE int DEFAULT 0;
INSERT INTO workspace_reserve_monitor { id: workspace_reserve_monitor:pool }
  ON DUPLICATE KEY UPDATE generation = generation RETURN NONE;

-- 与物理库认领同时写入，访问定义与清除此字段在同一事务中提交。
DEFINE FIELD IF NOT EXISTS provisioning_pool_version ON workspace TYPE option<int>;
