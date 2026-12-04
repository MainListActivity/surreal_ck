-- 付款通知只带 customer_id / address_id 时，原始事件同时作为账单国家回填任务（决策 D6：合同以账单国家为准）。
-- 后台按 billing_country_lookup_at 取到期任务，失败按 attempts 退避重试，完成或放弃后两项都清空。
DEFINE FIELD IF NOT EXISTS billing_country_lookup_at ON TABLE billing_event TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS billing_country_lookup_attempts ON TABLE billing_event TYPE option<int>;
DEFINE INDEX IF NOT EXISTS billing_country_lookup_due ON TABLE billing_event
  FIELDS environment, billing_country_lookup_at;

-- 订阅快照晚于交易回填到达时，从同一订阅的已付款交易继承账单国家。
DEFINE FIELD IF NOT EXISTS subscription_id ON TABLE billing_transaction TYPE option<string>;
DEFINE INDEX IF NOT EXISTS billing_transaction_subscription ON TABLE billing_transaction
  FIELDS environment, subscription_id;

-- 已入库、仍缺账单国家的付款通知进入同一队列；地址能否采用由后台按地址更新时间判断。
UPDATE billing_event SET billing_country_lookup_at = time::now()
  WHERE billing_country_lookup_at = NONE
    AND event_type IN ["transaction.paid", "transaction.completed"]
    AND data.status IN ["paid", "completed"]
    AND type::is_string(data.id)
    AND type::is_string(data.customer_id)
    AND type::is_string(data.address_id)
    AND type::record("billing_transaction", [environment, data.id]).billing_country = NONE
  RETURN NONE;
