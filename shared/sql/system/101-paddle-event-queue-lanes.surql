-- Paddle 投影按环境内的业务实体串行。订阅事件、交易和调整可共享订阅键；
-- 首购付款尚未分配订阅号时，通过 subscription.created 的 transaction_id 保持同笔顺序。
DEFINE TABLE IF NOT EXISTS paddle_event_lane SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS fencing_version ON TABLE paddle_event_lane TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS subscription_lane ON TABLE paddle_event_lane TYPE option<record<paddle_event_lane>>;
DEFINE FIELD IF NOT EXISTS link_receipt ON TABLE paddle_event_lane TYPE option<record<billing_event>>;

DEFINE FUNCTION IF NOT EXISTS fn::paddle_queue_transaction_id($receipt: record<billing_event>) {
  LET $kind = $receipt.event_type;
  IF !type::is_string($kind) OR $receipt.environment NOTINSIDE ["sandbox", "production"] { RETURN NONE; };
  LET $tx = IF string::starts_with($kind, "transaction.") { $receipt.data.id }
    ELSE IF string::starts_with($kind, "adjustment.") OR $kind = "subscription.created" { $receipt.data.transaction_id }
    ELSE { NONE };
  RETURN IF type::is_string($tx) AND $tx != "" { $tx } ELSE { NONE };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::paddle_queue_transaction_lane($receipt: record<billing_event>) {
  LET $tx = fn::paddle_queue_transaction_id($receipt);
  RETURN IF $tx != NONE { type::record("paddle_event_lane", [$receipt.environment, "transaction", $tx]) } ELSE { NONE };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::paddle_queue_direct_subscription_lane($receipt: record<billing_event>) {
  LET $kind = $receipt.event_type;
  IF !type::is_string($kind) OR $receipt.environment NOTINSIDE ["sandbox", "production"] { RETURN NONE; };
  LET $sub = IF string::starts_with($kind, "subscription.") { $receipt.data.id }
    ELSE IF string::starts_with($kind, "transaction.") OR string::starts_with($kind, "adjustment.") {
      $receipt.data.subscription_id
    } ELSE { NONE };
  RETURN IF type::is_string($sub) AND $sub != "" {
    type::record("paddle_event_lane", [$receipt.environment, "subscription", $sub])
  } ELSE { NONE };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::paddle_queue_subscription_lane($receipt: record<billing_event>) {
  LET $direct = fn::paddle_queue_direct_subscription_lane($receipt);
  IF $direct != NONE { RETURN $direct; };
  LET $tx = fn::paddle_queue_transaction_id($receipt);
  LET $customer = $receipt.data.customer_id;
  IF $tx != NONE AND type::is_string($customer) AND $customer != "" {
    LET $key = type::record("paddle_event_lane", [$receipt.environment, "transaction", $tx]);
    LET $link = SELECT subscription_lane, link_receipt FROM ONLY $key;
    IF $link.subscription_lane != NONE AND $link.link_receipt.data.customer_id = $customer {
      RETURN $link.subscription_lane;
    };
    -- 历史或未附订阅号的调整只接受同环境、客户相符的既有交易，不从客户编号猜订阅。
    LET $known = SELECT subscription_id, customer_id FROM ONLY type::record("billing_transaction", [$receipt.environment, $tx]);
    IF $known.customer_id = $customer AND type::is_string($known.subscription_id) AND $known.subscription_id != "" {
      RETURN type::record("paddle_event_lane", [$receipt.environment, "subscription", $known.subscription_id]);
    };
  };
  RETURN NONE;
} PERMISSIONS NONE;

-- VALUE 也覆盖交接期旧 Origin。仅未终态行保留这些可重建的索引键，历史不会
-- 参与实体内顺序检查；原始事件、状态、租约及旧数据都不删除。
DEFINE FIELD IF NOT EXISTS order_subscription ON TABLE billing_event_state
  TYPE option<record<paddle_event_lane>> VALUE IF $this.state INSIDE ["pending", "processing", "failed"] {
    $value ?? fn::paddle_queue_subscription_lane($this.billing_event)
  } ELSE { NONE };
DEFINE FIELD IF NOT EXISTS order_transaction ON TABLE billing_event_state
  TYPE option<record<paddle_event_lane>> VALUE IF $this.state INSIDE ["pending", "processing", "failed"] {
    $value ?? fn::paddle_queue_transaction_lane($this.billing_event)
  } ELSE { NONE };

UPDATE billing_event_state SET
  order_subscription = fn::paddle_queue_subscription_lane(billing_event),
  order_transaction = fn::paddle_queue_transaction_lane(billing_event)
  WHERE state INSIDE ["pending", "processing", "failed"];

DEFINE INDEX IF NOT EXISTS billing_event_state_order_subscription
  ON TABLE billing_event_state FIELDS order_subscription, occurred_at, event_id;
DEFINE INDEX IF NOT EXISTS billing_event_state_order_transaction
  ON TABLE billing_event_state FIELDS order_transaction, occurred_at, event_id;


-- 只用验签收件箱中的初建订阅或交易事件确立关联。迟到的关联补齐同一交易
-- 尚未终态的旧事件，避免它们留在独立交易队列；保留既有租约/fencing。
DEFINE FUNCTION IF NOT EXISTS fn::paddle_queue_bind_transaction($row: record<billing_event_state>) {
  LET $txLane = $row.order_transaction;
  LET $receipt = $row.billing_event;
  LET $kind = $receipt.event_type;
  IF !type::is_string($kind) OR $receipt.environment NOTINSIDE ["sandbox", "production"] { RETURN NONE; };
  IF $txLane = NONE OR !($kind = "subscription.created" OR string::starts_with($kind, "transaction.")) {
    RETURN NONE;
  };
  LET $direct = fn::paddle_queue_direct_subscription_lane($receipt);
  LET $customer = $receipt.data.customer_id;
  IF $direct = NONE OR !type::is_string($customer) OR $customer = "" { RETURN NONE; };
  LET $existing = SELECT subscription_lane, link_receipt FROM ONLY $txLane;
  IF $existing.subscription_lane != NONE { RETURN NONE; };
  UPSERT ONLY $txLane SET subscription_lane = $direct, link_receipt = $receipt RETURN NONE;
  UPDATE billing_event_state SET order_subscription = $direct
    WHERE order_transaction = $txLane
      AND order_subscription = NONE
      AND state INSIDE ["pending", "processing", "failed"]
      AND billing_event.data.customer_id = $customer
    RETURN NONE;
} PERMISSIONS NONE;

FOR $row IN (SELECT VALUE id FROM billing_event_state
  WHERE state INSIDE ["pending", "processing", "failed"] AND order_subscription != NONE AND order_transaction != NONE) {
  fn::paddle_queue_bind_transaction($row);
};

DEFINE EVENT IF NOT EXISTS paddle_event_state_bind_transaction ON TABLE billing_event_state
  WHEN $event = "CREATE" AND $after.order_subscription != NONE AND $after.order_transaction != NONE
  THEN { fn::paddle_queue_bind_transaction($after.id); };
