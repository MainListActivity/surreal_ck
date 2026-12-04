-- 原始付款事件同时作为账单国家回填任务，只有到期的任务才由后台处理。
DEFINE FIELD IF NOT EXISTS billing_country_lookup_at ON TABLE billing_event TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS billing_country_lookup_due ON TABLE billing_event
  FIELDS environment, billing_country_lookup_at;

-- 已入库的付款通知可用同一队列回填。能否采用地址由后台根据更新时间判断。
UPDATE billing_event SET billing_country_lookup_at = time::now()
  WHERE billing_country_lookup_at = NONE
    AND event_type IN ["transaction.paid", "transaction.completed"]
    AND data.status IN ["paid", "completed"]
    AND type::is_string(data.id)
    AND type::is_string(data.customer_id)
    AND type::is_string(data.address_id)
    AND type::record("billing_transaction", [environment, data.id]).billing_country = NONE
  RETURN NONE;
