-- 代理凭证仅存摘要。心跳、发布清单拉取状态和最近一次回执属于原交付订单。
DEFINE FIELD IF NOT EXISTS pull_agent_token_hash ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS pull_agent_poll_token_hash ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS pull_agent_heartbeat_at ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS pull_agent_last_pull ON delivery_order TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS pull_agent_last_receipt ON delivery_order TYPE option<object> FLEXIBLE;
