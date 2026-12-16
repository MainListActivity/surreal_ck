-- 测试主体 purge 审计（088）：保留 IdP 用户的例外必须留下不可变审计。
-- 只记录 subject、执行 agent、动作与邮箱域；不记录完整邮箱、链接 token 或业务数据。

DEFINE TABLE IF NOT EXISTS test_subject_purge_audit SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS subject ON TABLE test_subject_purge_audit TYPE string;
DEFINE FIELD IF NOT EXISTS actor_subject ON TABLE test_subject_purge_audit TYPE string;
DEFINE FIELD IF NOT EXISTS action ON TABLE test_subject_purge_audit TYPE string
  ASSERT $value INSIDE ["idp_user_preserved"];
DEFINE FIELD IF NOT EXISTS email_domain ON TABLE test_subject_purge_audit TYPE string;
DEFINE FIELD IF NOT EXISTS idempotency_key ON TABLE test_subject_purge_audit TYPE string;
DEFINE FIELD IF NOT EXISTS occurred_at ON TABLE test_subject_purge_audit TYPE datetime
  VALUE time::now();
DEFINE INDEX IF NOT EXISTS test_subject_purge_audit_idempotency_unique
  ON TABLE test_subject_purge_audit COLUMNS idempotency_key UNIQUE;
DEFINE EVENT IF NOT EXISTS test_subject_purge_audit_immutable ON TABLE test_subject_purge_audit
  WHEN $event = "UPDATE"
  OR $event = "DELETE"
  THEN {
    THROW "immutable-control-plane-record:test_subject_purge_audit";
  };
