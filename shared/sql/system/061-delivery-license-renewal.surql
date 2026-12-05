-- 许可证 ID 与 #447 的签发文件一致。首年按原订单付款日计算，续费签发后才推进截止日。
DEFINE FIELD IF NOT EXISTS license_id ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS license_updates_until ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS license_renewal_paid_at ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS active_license_renewal ON delivery_order TYPE option<record<delivery_license_renewal>>;
DEFINE INDEX IF NOT EXISTS delivery_order_license ON delivery_order FIELDS environment, license_id
  UNIQUE;
DEFINE INDEX IF NOT EXISTS delivery_order_license_expiry ON delivery_order FIELDS environment, plan_code, payment_status, license_updates_until;

DEFINE FUNCTION IF NOT EXISTS fn::delivery_license_id($environment: string, $transaction: string) {
  RETURN "lic_" + crypto::sha256(
    '["' + $environment + '","' + $transaction + '"]'
  );
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::delivery_license_year_after($date: string) {
  LET $year = <string> (<int> string::slice($date, 0, 4) + 1);
  LET $month_day = string::slice($date, 4, 10);
  RETURN $year + IF $month_day = "-02-29" {
    "-02-28";
  } ELSE {
    $month_day;
  };
} PERMISSIONS NONE;

DEFINE EVENT IF NOT EXISTS delivery_order_initial_license ON delivery_order
  WHEN $event = "CREATE"
  THEN {
    UPDATE $after.id SET
      license_id = fn::delivery_license_id(environment, provider_order_id),
      license_updates_until = fn::delivery_license_year_after(
        time::format(paid_at, "%Y-%m-%d")
      );
  };

UPDATE delivery_order SET
  license_id = fn::delivery_license_id(environment, provider_order_id),
  license_updates_until = fn::delivery_license_year_after(
    time::format(paid_at, "%Y-%m-%d")
  )
WHERE license_id = NONE;

-- 按 Paddle 环境和续费交易 ID 唯一登记。原始通知依旧由 billing_event 按 event_id 去重。
DEFINE TABLE IF NOT EXISTS delivery_license_renewal SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS environment ON delivery_license_renewal TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS transaction_id ON delivery_license_renewal TYPE string;
DEFINE FIELD IF NOT EXISTS event_id ON delivery_license_renewal TYPE string;
DEFINE FIELD IF NOT EXISTS paid_at ON delivery_license_renewal TYPE datetime;
DEFINE FIELD IF NOT EXISTS order ON delivery_license_renewal TYPE option<record<delivery_order>>;
DEFINE FIELD IF NOT EXISTS requested_order_id ON delivery_license_renewal TYPE option<string>;
DEFINE FIELD IF NOT EXISTS requested_license_id ON delivery_license_renewal TYPE option<string>;
DEFINE FIELD IF NOT EXISTS expected_updates_until ON delivery_license_renewal TYPE option<string>;
DEFINE FIELD IF NOT EXISTS updates_until ON delivery_license_renewal TYPE option<string>;
DEFINE FIELD IF NOT EXISTS status ON delivery_license_renewal TYPE "pending" | "review" | "signed" | "reversed";
DEFINE FIELD IF NOT EXISTS review_reason ON delivery_license_renewal TYPE option<string>;
DEFINE FIELD IF NOT EXISTS retry_at ON delivery_license_renewal TYPE datetime
  DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS signed_at ON delivery_license_renewal TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS reversed_at ON delivery_license_renewal TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS delivery_license_renewal_queue ON delivery_license_renewal FIELDS environment, status, retry_at;
DEFINE INDEX IF NOT EXISTS delivery_license_renewal_order ON delivery_license_renewal FIELDS order, status;

DEFINE FUNCTION IF NOT EXISTS fn::queue_delivery_license_renewal($environment: string, $event_id: string, $payment: object) {
  LET $order = IF $payment.review_reason = NONE {
    IF $payment.order_id != NONE {
      SELECT *
      FROM ONLY type::record(
        "delivery_order",
        [$environment, $payment.order_id]
      );
    } ELSE {
      SELECT *
      FROM ONLY delivery_order
      WHERE
        environment = $environment
        AND license_id = $payment.license_id
      LIMIT 1;
    };
  };
  LET $reason = $payment.review_reason ?? IF $order = NONE
  OR (
    $payment.license_id != NONE
    AND $order.license_id != $payment.license_id
  )
  OR $order.paddle_customer_id != $payment.customer_id
  OR $order.plan_code != $payment.license_plan {
    "binding_mismatch";
  } ELSE IF $order.payment_status != "paid" {
    "original_payment_reversed";
  };
  LET $status = IF $reason != NONE {
    "review";
  } ELSE IF fn::delivery_payment_reversed($environment, $payment.transaction_id) {
    "reversed";
  } ELSE {
    "pending";
  };
  INSERT INTO delivery_license_renewal {
    id: type::record(
      "delivery_license_renewal",
      [$environment, $payment.transaction_id]
    ),
    environment: $environment,
    transaction_id: $payment.transaction_id,
    event_id: $event_id,
    paid_at: $payment.paid_at,
    order: IF $reason = NONE {
      $order.id;
    },
    requested_order_id: $payment.order_id,
    requested_license_id: $payment.license_id,
    expected_updates_until: $payment.expected_updates_until,
    status: $status,
    review_reason: $reason,
  } ON DUPLICATE KEY UPDATE event_id = event_id RETURN NONE;
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::claim_delivery_license_renewal($environment: string) {
  LET $job = SELECT *
  FROM ONLY delivery_license_renewal
  WHERE
    environment = $environment
    AND status = "pending"
    AND retry_at <= time::now()
    AND (
      order.active_license_renewal = NONE
      OR order.active_license_renewal = id
    )
  ORDER BY paid_at, id
  LIMIT 1;
  IF $job = NONE {
    RETURN NONE;
  };
  LET $order = SELECT * FROM ONLY $job.order;

  -- 一笔付款只分配一次目标日期。签发与回执之间重启时复用该版本。
  LET $target = IF $job.updates_until != NONE {
    $job.updates_until;
  } ELSE {
    IF $job.reversed_at != NONE
    OR fn::delivery_payment_reversed($environment, $job.transaction_id) {
      UPDATE $job.id SET status = "reversed" RETURN NONE;
      RETURN NONE;
    };
    LET $reason = IF $order.payment_status != "paid" {
      "original_payment_reversed";
    } ELSE IF $job.paid_at < $order.paid_at
    OR $job.paid_at < $order.license_renewal_paid_at {
      "out_of_order_payment";
    } ELSE IF $job.expected_updates_until != NONE
    AND $job.expected_updates_until != $order.license_updates_until {
      "checkout_term_changed";
    };
    IF $reason != NONE {
      UPDATE $job.id SET status = "review", review_reason = $reason RETURN NONE;
      RETURN NONE;
    };
    LET $paid_date = time::format($job.paid_at, "%Y-%m-%d");
    UPDATE $order.id SET active_license_renewal = $job.id RETURN NONE;
    fn::delivery_license_year_after(
      IF $paid_date > $order.license_updates_until {
        $paid_date;
      } ELSE {
        $order.license_updates_until;
      }
    );
  };
  UPDATE $job.id SET
    updates_until = $target,
    retry_at = time::now() + 2m
  RETURN NONE;
  RETURN {
    orderId: $order.provider_order_id,
    licenseId: $order.license_id,
    transactionId: $job.transaction_id,
    updatesUntil: $target,
  };
} PERMISSIONS NONE;

DEFINE FUNCTION IF NOT EXISTS fn::finish_delivery_license_renewal(
  $renewal: record<delivery_license_renewal>, $updates_until: string, $signed: bool
) {
  LET $job = SELECT * FROM ONLY $renewal;
  IF $job = NONE
  OR $job.updates_until != $updates_until {
    RETURN false;
  };
  IF $job.status IN ["signed", "reversed"] {
    RETURN true;
  };
  LET $order = SELECT * FROM ONLY $job.order;
  IF $job.status != "pending"
  OR $order.active_license_renewal != $renewal {
    RETURN false;
  };
  IF $signed {
    UPDATE $order.id SET
      license_updates_until = $updates_until,
      license_renewal_paid_at = $job.paid_at,
      active_license_renewal = NONE
    RETURN NONE;
    UPDATE $renewal SET status = "signed", signed_at = time::now() RETURN NONE;
  } ELSE IF $job.reversed_at != NONE
  OR $order.payment_status = "reversed"
  OR fn::delivery_payment_reversed($job.environment, $job.transaction_id)
  OR fn::delivery_payment_reversed($job.environment, $order.provider_order_id) {
    UPDATE $order.id SET active_license_renewal = NONE RETURN NONE;
    UPDATE $renewal SET status = "reversed" RETURN NONE;
  } ELSE {
    RETURN false;
  };
  RETURN true;
} PERMISSIONS NONE;

-- 每个截止日复用同一笔 CNY Checkout，两个提醒节点单独确认送达。
DEFINE TABLE IF NOT EXISTS delivery_license_reminder SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS order ON delivery_license_reminder TYPE record<delivery_order>;
DEFINE FIELD IF NOT EXISTS updates_until ON delivery_license_reminder TYPE string;
DEFINE FIELD IF NOT EXISTS checkout_url ON delivery_license_reminder TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_id ON delivery_license_reminder TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_until ON delivery_license_reminder TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS notified_30_at ON delivery_license_reminder TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS notified_7_at ON delivery_license_reminder TYPE option<datetime>;
