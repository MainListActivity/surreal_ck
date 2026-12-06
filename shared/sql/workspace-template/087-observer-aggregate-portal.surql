-- 查看凭证与债权申报完全独立。参与者账号不能读取管理人标签、校验材料或审计。
DEFINE TABLE IF NOT EXISTS observer_access_token SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS token_hash ON TABLE observer_access_token TYPE string
  READONLY;
DEFINE FIELD IF NOT EXISTS code_hash ON TABLE observer_access_token TYPE string
  READONLY;
DEFINE FIELD IF NOT EXISTS label ON TABLE observer_access_token TYPE string
  READONLY
  ASSERT string::len($value) INSIDE 1..=120;
DEFINE FIELD IF NOT EXISTS role ON TABLE observer_access_token TYPE string
  READONLY
  ASSERT $value INSIDE ["committee", "court"];
DEFINE FIELD IF NOT EXISTS status ON TABLE observer_access_token TYPE string
  ASSERT $value INSIDE ["active", "revoked"];
DEFINE FIELD IF NOT EXISTS expires_at ON TABLE observer_access_token TYPE datetime
  READONLY;
DEFINE FIELD IF NOT EXISTS last_access_at ON TABLE observer_access_token TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS access_count ON TABLE observer_access_token TYPE int
  DEFAULT 0
  ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS failure_count ON TABLE observer_access_token TYPE int
  DEFAULT 0
  ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS failure_window_start ON TABLE observer_access_token TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS locked_until ON TABLE observer_access_token TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS observer_access_token_hash ON TABLE observer_access_token FIELDS token_hash
  UNIQUE;

DEFINE TABLE IF NOT EXISTS observer_access_audit SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS action ON TABLE observer_access_audit TYPE string
  READONLY
  ASSERT $value INSIDE ["issued", "revoked", "accessed"];
DEFINE FIELD IF NOT EXISTS token_id ON TABLE observer_access_audit TYPE record<observer_access_token>
  READONLY;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE observer_access_audit TYPE datetime
  READONLY;
DEFINE FIELD IF NOT EXISTS actor ON TABLE observer_access_audit TYPE option<string>
  READONLY;
DEFINE FIELD IF NOT EXISTS role ON TABLE observer_access_audit TYPE option<string>
  READONLY
  ASSERT $value = NONE
  OR $value INSIDE ["committee", "court"];
DEFINE INDEX IF NOT EXISTS observer_audit_token_time ON TABLE observer_access_audit FIELDS token_id, occurred_at;
DEFINE EVENT OVERWRITE observer_audit_immutable ON TABLE observer_access_audit
  WHEN $event INSIDE ["UPDATE", "DELETE"]
  THEN {
    THROW "observer access audit: append only";
  };

-- 单一发布指针与历次曝光的私有比较依据一起原子更新。
DEFINE TABLE IF NOT EXISTS observer_snapshot SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS revision ON TABLE observer_snapshot TYPE int
  DEFAULT 0
  ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS body ON TABLE observer_snapshot TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS protection_key ON TABLE observer_snapshot TYPE option<string>;
DEFINE FIELD IF NOT EXISTS evidence ON TABLE observer_snapshot TYPE option<array<object>> FLEXIBLE;
UPSERT observer_snapshot:published SET revision = revision ?? 0;
