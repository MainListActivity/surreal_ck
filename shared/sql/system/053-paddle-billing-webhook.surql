-- Paddle 通知原始 data 与最新账单状态，仅由 _system 控制面写入。
DEFINE TABLE IF NOT EXISTS billing_event SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS event_id ON TABLE billing_event TYPE string;
DEFINE FIELD IF NOT EXISTS event_type ON TABLE billing_event TYPE string;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE billing_event TYPE datetime;
DEFINE FIELD IF NOT EXISTS notification_id ON TABLE billing_event TYPE string;
DEFINE FIELD IF NOT EXISTS environment ON TABLE billing_event TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS data ON TABLE billing_event TYPE object FLEXIBLE;
DEFINE FIELD IF NOT EXISTS received_at ON TABLE billing_event TYPE datetime
  DEFAULT time::now();
DEFINE INDEX IF NOT EXISTS billing_event_event_id_unique ON TABLE billing_event FIELDS event_id
  UNIQUE;

-- 两张快照表的记录 ID 均由 [environment, Paddle 实体 ID] 组成。
DEFINE TABLE IF NOT EXISTS billing_transaction SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS transaction_id ON TABLE billing_transaction TYPE string;
DEFINE FIELD IF NOT EXISTS environment ON TABLE billing_transaction TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS status ON TABLE billing_transaction TYPE string;
DEFINE FIELD IF NOT EXISTS customer_id ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS currency ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS totals ON TABLE billing_transaction TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS plan_code ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS billing_country ON TABLE billing_transaction TYPE option<string>;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE billing_transaction TYPE datetime;

DEFINE TABLE IF NOT EXISTS billing_subscription SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subscription_id ON TABLE billing_subscription TYPE string;
DEFINE FIELD IF NOT EXISTS environment ON TABLE billing_subscription TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS status ON TABLE billing_subscription TYPE string;
DEFINE FIELD IF NOT EXISTS customer_id ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS currency ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS totals ON TABLE billing_subscription TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS plan_code ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS billing_country ON TABLE billing_subscription TYPE option<string>;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE billing_subscription TYPE datetime;
