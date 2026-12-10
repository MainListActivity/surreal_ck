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

-- 浏览器错误事件：脱敏后按指纹聚合（隐私硬约束同 rum_vital）。
CREATE TABLE IF NOT EXISTS rum_error (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  fp TEXT NOT NULL,
  kind TEXT NOT NULL,
  msg TEXT NOT NULL,
  frame TEXT,
  path TEXT NOT NULL,
  lang TEXT NOT NULL,
  release TEXT,
  country TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rum_error_ts ON rum_error(ts);
CREATE INDEX IF NOT EXISTS idx_rum_error_fp ON rum_error(fp, ts);

-- 告警去重：同一指纹只告警一次（首次突增）。
CREATE TABLE IF NOT EXISTS rum_error_alerted (
  fp TEXT PRIMARY KEY,
  alerted_at INTEGER NOT NULL
);

-- spike 告警投递跟踪（未送达重发语义：delivered_at NULL 即每轮重发，key 稳定幂等）。
-- 取代旧 rum_error_alerted（仅登记不跟踪投递；其存量行为演练指纹，无实际影响）。
CREATE TABLE IF NOT EXISTS rum_error_alert_delivery (
  fp TEXT PRIMARY KEY,
  first_attempt_at INTEGER NOT NULL,
  delivered_at INTEGER
);
