-- One application-owned end-of-period change per Paddle subscription.
-- The provider is not called while a request is pending; the worker dispatches at the period boundary.
DEFINE TABLE IF NOT EXISTS paddle_period_end_change SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subscription_id ON paddle_period_end_change TYPE string ASSERT string::starts_with($value, "sub_");
DEFINE FIELD IF NOT EXISTS environment ON paddle_period_end_change TYPE string ASSERT $value INSIDE ["sandbox", "production"];
DEFINE FIELD IF NOT EXISTS workspace ON paddle_period_end_change TYPE record<workspace>;
DEFINE FIELD IF NOT EXISTS subject ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS customer_id ON paddle_period_end_change TYPE string ASSERT string::starts_with($value, "ctm_");
DEFINE FIELD IF NOT EXISTS verified_email ON paddle_period_end_change TYPE string ASSERT string::ends_with($value, "@qa.maplayer.top");
DEFINE FIELD IF NOT EXISTS old_plan ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS old_price ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS old_seats ON paddle_period_end_change TYPE int ASSERT $value >= 3 AND $value <= 100;
DEFINE FIELD IF NOT EXISTS target_plan ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS target_price ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS target_seats ON paddle_period_end_change TYPE int ASSERT $value >= 3 AND $value <= 100;
DEFINE FIELD IF NOT EXISTS effective_at ON paddle_period_end_change TYPE datetime;\nDEFINE FIELD IF NOT EXISTS execute_at ON paddle_period_end_change TYPE datetime;\nDEFINE FIELD IF NOT EXISTS cancel_deadline_at ON paddle_period_end_change TYPE datetime;
DEFINE FIELD IF NOT EXISTS requested_by ON paddle_period_end_change TYPE string;
DEFINE FIELD IF NOT EXISTS state ON paddle_period_end_change TYPE string
  ASSERT $value INSIDE ["pending", "executing", "retryable", "applied", "canceled", "failed", "missed"];
DEFINE FIELD IF NOT EXISTS attempts ON paddle_period_end_change TYPE int ASSERT $value >= 0 AND $value <= 3;
DEFINE FIELD IF NOT EXISTS next_attempt_at ON paddle_period_end_change TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS last_attempt_at ON paddle_period_end_change TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS applied_at ON paddle_period_end_change TYPE option<datetime>;\nDEFINE FIELD IF NOT EXISTS provider_applied_at ON paddle_period_end_change TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS canceled_at ON paddle_period_end_change TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS last_error ON paddle_period_end_change TYPE option<string>;
DEFINE FIELD IF NOT EXISTS created_at ON paddle_period_end_change TYPE datetime;
DEFINE FIELD IF NOT EXISTS updated_at ON paddle_period_end_change TYPE datetime;
DEFINE INDEX IF NOT EXISTS paddle_period_end_change_subscription ON paddle_period_end_change COLUMNS subscription_id UNIQUE;
