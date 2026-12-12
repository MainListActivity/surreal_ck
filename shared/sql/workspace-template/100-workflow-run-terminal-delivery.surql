-- workflow_run 终态告警投递回执。
-- terminal_alerted_at 是恰好一次发送认领；terminal_alert_delivered_at 只在公司 ops_alert
-- 写入 RPC 成功后补齐，用于区分「已认领」与「出口已确认」。
DEFINE FIELD IF NOT EXISTS terminal_alert_delivered_at ON TABLE workflow_run TYPE option<datetime>;
