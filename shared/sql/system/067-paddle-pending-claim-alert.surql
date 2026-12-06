-- 已确认付款的待认领来源在相关通知入账后原子登记一次提醒。
DEFINE FIELD IF NOT EXISTS pending_claim_alerted_at ON TABLE billing_subscription TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS pending_claim_alerted_at ON TABLE billing_transaction TYPE option<datetime>;
