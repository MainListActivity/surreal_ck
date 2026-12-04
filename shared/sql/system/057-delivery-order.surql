-- 公司侧交付控制面。浏览器的凭证密文和对应 age 身份由交付服务独立保存。
DEFINE TABLE IF NOT EXISTS delivery_order SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS environment ON delivery_order TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS provider_order_id ON delivery_order TYPE string;
DEFINE FIELD IF NOT EXISTS paddle_customer_id ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS plan_code ON delivery_order TYPE "pc_license_usd" | "pc_license_eur" | "pc_license_cny";
DEFINE FIELD IF NOT EXISTS payment_status ON delivery_order TYPE "paid" | "reversed";
DEFINE FIELD IF NOT EXISTS paid_at ON delivery_order TYPE datetime;
DEFINE FIELD IF NOT EXISTS account ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS billing_country ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS legal_set ON delivery_order TYPE option<"us" | "eu" | "cn">;
DEFINE FIELD IF NOT EXISTS checkout_terms_version ON delivery_order TYPE option<string>;

DEFINE FIELD IF NOT EXISTS state ON delivery_order TYPE "paid" | "credentials_pending" | "preflight_failed" | "plan_ready" | "consent_given" | "provisioning" | "deploying" | "handover" | "completed" | "failed" | "rolling_back" | "rolled_back";
DEFINE FIELD IF NOT EXISTS revision ON delivery_order TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS cloud ON delivery_order TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS credential_id ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS upload_token_hash ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS upload_until ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS credentials_deadline ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS credentials_received_at ON delivery_order TYPE option<datetime>;

DEFINE FIELD IF NOT EXISTS plan ON delivery_order TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS plan_hash ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS terms_version ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS terms_hash ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS consent_at ON delivery_order TYPE option<datetime>;

DEFINE FIELD IF NOT EXISTS lease_id ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_until ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS checkpoint ON delivery_order TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS failed_from ON delivery_order TYPE option<"provisioning" | "deploying" | "handover" | "rolling_back">;
DEFINE FIELD IF NOT EXISTS failure ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS created_resources ON delivery_order TYPE array<object> FLEXIBLE DEFAULT [];
DEFINE FIELD IF NOT EXISTS audit ON delivery_order TYPE array<object> FLEXIBLE DEFAULT [];
DEFINE FIELD IF NOT EXISTS created_at ON delivery_order TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS updated_at ON delivery_order TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS completed_at ON delivery_order TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS delivery_order_provider_unique ON delivery_order FIELDS environment, provider_order_id UNIQUE;
DEFINE INDEX IF NOT EXISTS delivery_order_execution ON delivery_order FIELDS environment, payment_status, state;

-- 账单原始事件和既有快照保持独立。退款和拒付保留支付事实，交付状态仍由状态机管理。
DEFINE INDEX IF NOT EXISTS billing_event_adjusted_transaction ON billing_event FIELDS environment, data.transaction_id;

DEFINE FUNCTION IF NOT EXISTS fn::delivery_payment_reversed($environment: string, $transaction: string) {
  RETURN (SELECT VALUE id FROM billing_event
    WHERE environment = $environment AND data.transaction_id = $transaction
    AND event_type IN ["adjustment.created", "adjustment.updated"]
    AND data.action IN ["refund", "chargeback", "chargeback_warning"] AND data.status = "approved"
    LIMIT 1) != [];
} PERMISSIONS NONE;
