-- migration-compat-exception:
--   reason: 只把个别工作区缺失或不一致的系统表补成与模板相同的定义；其余工作区的这些表已是同样的定义，本迁移对它们不改变行为。
--   prior-step: 002、050、064、079、101、104 已定义相同的结构与权限

-- 系统表结构补齐：个别旧工作区的版本号是最新的，但前面某些建表语句没有生效。
-- 活动记录表的缺口由 115 开头补齐，这里处理其余各处。全部语句可重复执行，不修改、不删除任何已有行。

DEFINE TABLE IF NOT EXISTS claim_progress_event SCHEMAFULL;
ALTER TABLE claim_progress_event TYPE NORMAL SCHEMAFULL PERMISSIONS
  FOR select WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { fn::current_user() != NONE AND fn::current_user().disabled_at = NONE } })
  FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON TABLE claim_progress_event TYPE record<claim_submission> READONLY;
DEFINE FIELD OVERWRITE stage ON TABLE claim_progress_event TYPE string READONLY
  ASSERT $value INSIDE [
    "submitted", "accepted", "needs_info", "under_review", "decision_published", "objected", "litigation_pending", "final"
  ];
DEFINE FIELD IF NOT EXISTS actor ON TABLE claim_progress_event TYPE string READONLY;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE claim_progress_event TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX IF NOT EXISTS claim_progress_event_timeline ON TABLE claim_progress_event COLUMNS submission_id, created_at;
DEFINE EVENT OVERWRITE claim_progress_event_immutable ON TABLE claim_progress_event
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "claim progress event: append only"; };

ALTER TABLE claim_supplement PERMISSIONS
  FOR select WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { fn::current_user() != NONE AND fn::current_user().disabled_at = NONE } })
  FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS due_at ON TABLE claim_supplement TYPE option<datetime> READONLY;
DEFINE FIELD IF NOT EXISTS template_key ON TABLE claim_supplement TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=128;
DEFINE FIELD IF NOT EXISTS request_id ON TABLE claim_supplement TYPE option<record<claim_supplement>> READONLY;
DEFINE FIELD IF NOT EXISTS attachment_ids ON TABLE claim_supplement TYPE option<array<record<claim_attachment>>> READONLY
  ASSERT $value = NONE OR array::len($value) <= 20;

DEFINE EVENT OVERWRITE claim_supplement_request_progress ON TABLE claim_supplement
  WHEN $event = "CREATE" AND $after.direction = "manager_request"
  THEN {
    LET $submission = $after.submission_id;
    LET $prior = $submission.portal_stage ?? $submission.status;
    IF $prior NOTINSIDE ["submitted", "accepted", "needs_info", "under_review"] {
      THROW "claim supplement: submission is not under review";
    };
    IF $prior = "submitted" {
      UPDATE $submission SET portal_stage = "accepted", portal_stage_by = $after.actor;
    };
    IF $prior != "needs_info" {
      UPDATE $submission SET portal_stage = "needs_info", portal_stage_by = $after.actor;
    };
  };

-- 001 之后写入版本号时表已自动建成宽松结构，002 的「不存在才新建」因此从未生效。
ALTER TABLE schema_version TYPE NORMAL SCHEMAFULL PERMISSIONS
  FOR select WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { $auth.is_admin = true } })
  FOR create, update, delete NONE;

DEFINE FIELD OVERWRITE run_generation ON TABLE employee_trigger TYPE option<int> DEFAULT 0;

-- 企业账面表早于 050 就存在的工作区缺少长度校验；其余工作区已是同样的定义。
DEFINE FIELD OVERWRITE identity_code ON TABLE enterprise_ledger TYPE string
  ASSERT string::len($value) > 0 AND string::len($value) <= 128;
DEFINE FIELD OVERWRITE contract_ref ON TABLE enterprise_ledger TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 512;
DEFINE FIELD OVERWRITE note ON TABLE enterprise_ledger TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 2048;
