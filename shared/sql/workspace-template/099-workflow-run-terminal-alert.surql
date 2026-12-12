-- workflow_run 进入 failed/cancelled 后的公司 ops_alert 恰好一次认领标记。
-- 标记是运维去重元数据，不进入 Mastra snapshot；同一 run 终态快照重复持久化只告警一次。
DEFINE FIELD IF NOT EXISTS terminal_alerted_at ON TABLE workflow_run TYPE option<datetime>;
