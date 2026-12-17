-- Paddle webhook 可靠收件箱的处理状态。事件本体仍在 billing_event；状态行记录租约、
-- 重试与终态，处理 worker 崩溃后由后续实例按 fencing token 接管。
DEFINE TABLE IF NOT EXISTS billing_event_state SCHEMAFULL PERMISSIONS NONE;

DEFINE FIELD IF NOT EXISTS billing_event ON TABLE billing_event_state
  TYPE record<billing_event>;
DEFINE FIELD IF NOT EXISTS event_id ON TABLE billing_event_state
  TYPE string;
DEFINE FIELD IF NOT EXISTS event_type ON TABLE billing_event_state
  TYPE string;
DEFINE FIELD IF NOT EXISTS environment ON TABLE billing_event_state
  TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE billing_event_state
  TYPE datetime;
DEFINE FIELD IF NOT EXISTS state ON TABLE billing_event_state
  TYPE string
  ASSERT $value INSIDE [
    "pending",
    "processing",
    "processed",
    "failed",
    "terminal_failed",
  ];
DEFINE FIELD IF NOT EXISTS attempt_count ON TABLE billing_event_state
  TYPE int
  DEFAULT 0
  ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS next_attempt_at ON TABLE billing_event_state
  TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS lease_owner ON TABLE billing_event_state
  TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_expires_at ON TABLE billing_event_state
  TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS fencing_token ON TABLE billing_event_state
  TYPE int
  DEFAULT 0
  ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS checkout_claim ON TABLE billing_event_state
  TYPE option<record<paddle_checkout_claim>>;
DEFINE FIELD IF NOT EXISTS last_error_code ON TABLE billing_event_state
  TYPE option<string>;
DEFINE FIELD IF NOT EXISTS last_error_details ON TABLE billing_event_state
  TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS processed_at ON TABLE billing_event_state
  TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE billing_event_state
  TYPE datetime
  DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE billing_event_state
  TYPE datetime
  VALUE time::now();

DEFINE INDEX IF NOT EXISTS billing_event_state_billing_event_unique
  ON TABLE billing_event_state FIELDS billing_event UNIQUE;
DEFINE INDEX IF NOT EXISTS billing_event_state_ready
  ON TABLE billing_event_state FIELDS state, next_attempt_at, occurred_at, event_id;
