-- Optional so a quote written by the previous Origin may still be read after an upgrade.
-- A previously persisted quote without both fields must be refreshed before any charge.
DEFINE FIELD IF NOT EXISTS confirmed_currency ON paddle_sandbox_change_attempt TYPE option<string>;
DEFINE FIELD IF NOT EXISTS confirmed_unit_minor ON paddle_sandbox_change_attempt TYPE option<string>;
