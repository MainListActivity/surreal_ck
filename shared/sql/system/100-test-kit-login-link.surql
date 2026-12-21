-- Tiny one-per-subject credential store and token-free issuance/consumption audit.
DEFINE TABLE IF NOT EXISTS test_kit_login_link SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subject ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS agent ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS email ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS issue_id ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS token_hash ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS challenge_hash ON test_kit_login_link TYPE string;
DEFINE FIELD IF NOT EXISTS expires_at ON test_kit_login_link TYPE datetime;
DEFINE FIELD IF NOT EXISTS issued_at ON test_kit_login_link TYPE datetime;
DEFINE FIELD IF NOT EXISTS consumed_at ON test_kit_login_link TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS test_kit_login_link_token ON test_kit_login_link FIELDS token_hash UNIQUE;
DEFINE TABLE IF NOT EXISTS test_kit_login_audit SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subject ON test_kit_login_audit TYPE string;
DEFINE FIELD IF NOT EXISTS agent ON test_kit_login_audit TYPE string;
DEFINE FIELD IF NOT EXISTS action ON test_kit_login_audit TYPE "issued" | "consumed";
DEFINE FIELD IF NOT EXISTS occurred_at ON test_kit_login_audit TYPE datetime;
