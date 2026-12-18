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
  country TEXT NOT NULL,
  release TEXT,
  syn INTEGER NOT NULL DEFAULT 0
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
  country TEXT NOT NULL,
  syn INTEGER NOT NULL DEFAULT 0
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

-- 按路由 API 延迟/错误率采集（发布回归监控）：每代理请求一行，7 天滚动截尾。
-- 只存路由模板（hono 注册模式）不存具体 URL；无 query/body/用户/工作区/IP。
CREATE TABLE IF NOT EXISTS api_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  route TEXT NOT NULL,
  method TEXT NOT NULL,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  release TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_metrics_ts ON api_metrics(ts);
CREATE INDEX IF NOT EXISTS idx_api_metrics_release_ts ON api_metrics(release, ts);

-- API 回归告警重发跟踪（与 rum_error_alert_delivery 同语义）。
CREATE TABLE IF NOT EXISTS api_perf_alert_delivery (
  fp TEXT PRIMARY KEY,
  first_attempt_at INTEGER NOT NULL,
  delivered_at INTEGER
);

-- API 回归二次确认的待确认状态：首轮命中只登记，次轮（窗口严格不重叠）再命中才发。
CREATE TABLE IF NOT EXISTS api_perf_alert_pending (
  fp TEXT PRIMARY KEY,
  release TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  window_end INTEGER NOT NULL
);

-- 按分钟×路由×release 聚合的 API 指标（D58 少写改造：写入上限与流量无关，
-- 每 isolate 每分钟每路由至多一行 upsert；替代按请求写行的 api_metrics）。
-- 延迟分布用固定边界直方图（b0..b10 对应 ≤10/25/50/100/250/500/1000/2500/5000/10000/>10000ms），
-- 状态分布保留 count/err4xx/err5xx 三档（其余=正常与 3xx）。
CREATE TABLE IF NOT EXISTS api_metrics_minute (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  minute_ts INTEGER NOT NULL,
  route TEXT NOT NULL,
  release TEXT NOT NULL,
  count INTEGER NOT NULL,
  err4xx INTEGER NOT NULL,
  err5xx INTEGER NOT NULL,
  b0 INTEGER NOT NULL, b1 INTEGER NOT NULL, b2 INTEGER NOT NULL, b3 INTEGER NOT NULL,
  b4 INTEGER NOT NULL, b5 INTEGER NOT NULL, b6 INTEGER NOT NULL, b7 INTEGER NOT NULL,
  b8 INTEGER NOT NULL, b9 INTEGER NOT NULL, b10 INTEGER NOT NULL,
  UNIQUE (minute_ts, route, release)
);
CREATE INDEX IF NOT EXISTS idx_api_metrics_minute_ts ON api_metrics_minute(minute_ts);
CREATE INDEX IF NOT EXISTS idx_api_metrics_minute_release_ts ON api_metrics_minute(release, minute_ts);

-- 浏览器主动结束/未分类网络失败的小计，不等于 Cloudflare 499；只保留最近 7 个 UTC 日期。
CREATE TABLE IF NOT EXISTS workspace_request_ends (
  day INTEGER NOT NULL, route TEXT NOT NULL, reason TEXT NOT NULL, phase TEXT NOT NULL,
  wait_band TEXT NOT NULL, connect_band TEXT NOT NULL, start_band TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY(day, route, reason, phase, wait_band, connect_band, start_band)
) WITHOUT ROWID;

-- 短窗分母（同一次抽样，异步且可能丢失），不含 URL/身份/关联 ID。
CREATE TABLE IF NOT EXISTS workspace_forward_stages (
  minute_ts INTEGER NOT NULL, route TEXT NOT NULL, stage TEXT NOT NULL, band TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY(minute_ts, route, stage, band)
) WITHOUT ROWID;
