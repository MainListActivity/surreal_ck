-- The id is the Paddle sandbox subscription. A committed dispatch claim is never expired into a second payment attempt.
DEFINE TABLE IF NOT EXISTS paddle_sandbox_change_attempt SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS workspace ON paddle_sandbox_change_attempt TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS subject ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS customer_id ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS quote_id ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS expires_at ON paddle_sandbox_change_attempt TYPE datetime;
DEFINE FIELD IF NOT EXISTS dispatch_at ON paddle_sandbox_change_attempt TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS billing_event_id ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS provider_revision ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS old_price ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS old_plan ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS old_seats ON paddle_sandbox_change_attempt TYPE int ASSERT $value >= 3 AND $value <= 100;
DEFINE FIELD IF NOT EXISTS old_next_bill ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS new_price ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS new_plan ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS new_seats ON paddle_sandbox_change_attempt TYPE int ASSERT $value >= 3 AND $value <= 100;
DEFINE FIELD IF NOT EXISTS immediate_minor ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS next_minor ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS recurring_minor ON paddle_sandbox_change_attempt TYPE string;
DEFINE FIELD IF NOT EXISTS state ON paddle_sandbox_change_attempt TYPE string
  ASSERT $value INSIDE ["quoted", "dispatching", "accepted", "unknown", "payment_declined", "permission_denied"];
