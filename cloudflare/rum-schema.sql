-- RUM 事件表：只存聚合需要的字段（隐私硬约束：无 IP/UA/标识/会话）。
-- 由 scripts/ci/ensure-rum-d1.sh 幂等应用。
CREATE TABLE IF NOT EXISTS rum_vital (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  path TEXT NOT NULL,
  lang TEXT NOT NULL,
  device TEXT NOT NULL,
  network TEXT NOT NULL,
  country TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rum_vital_ts ON rum_vital(ts);
CREATE INDEX IF NOT EXISTS idx_rum_vital_query ON rum_vital(metric, path, device, ts);
