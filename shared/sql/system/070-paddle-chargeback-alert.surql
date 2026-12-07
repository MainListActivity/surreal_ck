DEFINE TABLE IF NOT EXISTS paddle_chargeback_alert SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS environment ON paddle_chargeback_alert TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS adjustment_id ON paddle_chargeback_alert TYPE string;
DEFINE FIELD IF NOT EXISTS transaction_id ON paddle_chargeback_alert TYPE string;
DEFINE FIELD IF NOT EXISTS next_attempt_at ON paddle_chargeback_alert TYPE datetime DEFAULT time::now();
DEFINE FIELD IF NOT EXISTS delivered_at ON paddle_chargeback_alert TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS paddle_chargeback_alert_due ON paddle_chargeback_alert COLUMNS delivered_at, next_attempt_at;
