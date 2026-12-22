-- One durable, bounded recovery request per server-owned checkout attempt. No backfill or change to 102.
DEFINE TABLE IF NOT EXISTS paddle_checkout_return_probe SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS attempt ON TABLE paddle_checkout_return_probe TYPE record<paddle_checkout_attempt>;
DEFINE FIELD IF NOT EXISTS environment ON TABLE paddle_checkout_return_probe TYPE "sandbox" | "production";
DEFINE FIELD IF NOT EXISTS deadline ON TABLE paddle_checkout_return_probe TYPE datetime;
DEFINE FIELD IF NOT EXISTS next_at ON TABLE paddle_checkout_return_probe TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS tries ON TABLE paddle_checkout_return_probe TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS state ON TABLE paddle_checkout_return_probe TYPE "watching" | "done" | "review";
DEFINE INDEX IF NOT EXISTS paddle_checkout_return_probe_due ON TABLE paddle_checkout_return_probe FIELDS environment, next_at;
