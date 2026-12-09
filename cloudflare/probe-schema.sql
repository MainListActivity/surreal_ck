-- 生产外部拨测 worker 状态与运行历史（D58：KV → D1 迁移）。
-- 幂等：每次部署重复应用（CREATE IF NOT EXISTS）。
CREATE TABLE IF NOT EXISTS probe_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS probe_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  contract_run INTEGER NOT NULL,
  alerts_sent TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_probe_runs_ts ON probe_runs(ts);
