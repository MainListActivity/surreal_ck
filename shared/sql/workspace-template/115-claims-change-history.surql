-- 债权人名册与企业账面的改动历史：谁、何时、哪一行、哪一列、原值与新值、来源。
-- 复用活动记录 activity_event，由数据库事件统一写入，网页、后端和直连写入都不会漏记。
--
-- 记录范围是「除下列以外的所有列」，因此管理员自行添加的币种、权重、分组等列自动包含：
-- 系统列、来源列，以及备注和联系方式（与金额、表决权、身份无关，只记录发生过改动）。
-- 新增没有原值，只记来源；删除保留被删行的原值。

-- 个别旧工作区没有执行过 010：下面的加字段语句会顺带建出宽松表，随后的 FLEXIBLE 与索引都会失败。
-- 先按 010 与 104 的定义补齐这张表和三个静态事件；其他工作区已是同样的定义，重复执行不改变行为。
DEFINE TABLE IF NOT EXISTS activity_event SCHEMAFULL CHANGEFEED 7d;
ALTER TABLE activity_event TYPE NORMAL SCHEMAFULL CHANGEFEED 7d PERMISSIONS
  FOR select WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { $auth != NONE } })
  FOR create WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND fn::workspace_writes_allowed() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { $auth != NONE } })
  FOR update, delete WHERE session::ac() != 'meeting_v2_gateway' AND fn::record_member_active() AND fn::workspace_writes_allowed() AND (IF session::ac() = 'system_workbook' { false } ELSE { IF session::ac() = 'roster_meeting_gateway' { false } ELSE { false } });
DEFINE FIELD IF NOT EXISTS actor ON TABLE activity_event TYPE option<record<user>> DEFAULT fn::current_user();
DEFINE FIELD IF NOT EXISTS verb ON TABLE activity_event TYPE string
  ASSERT $value INSIDE [
    "workbook.create", "workbook.rename", "workbook.delete",
    "sheet.create", "sheet.delete",
    "dashboard.create", "dashboard.delete",
    "field.define", "field.remove",
    "record.write", "record.delete",
    "ai.write", "resource.save"
  ];
DEFINE FIELD IF NOT EXISTS target_kind ON TABLE activity_event TYPE option<string>;
DEFINE FIELD IF NOT EXISTS target_name ON TABLE activity_event TYPE option<string>;
DEFINE FIELD IF NOT EXISTS target ON TABLE activity_event TYPE option<record>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE activity_event TYPE datetime VALUE time::now() READONLY;
DEFINE INDEX IF NOT EXISTS activity_event_created ON TABLE activity_event COLUMNS created_at;

DEFINE EVENT OVERWRITE workbook_activity ON TABLE workbook
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "CREATE" { "workbook.create" }
      ELSE IF $event = "DELETE" { "workbook.delete" }
      ELSE { "workbook.rename" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: $verb,
      target_kind: "workbook",
      target_name: $rec.name,
      target: $rec.id,
    };
  };

DEFINE EVENT OVERWRITE sheet_activity ON TABLE sheet
  WHEN $event = "CREATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "CREATE" { "sheet.create" } ELSE { "sheet.delete" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: $verb,
      target_kind: "sheet",
      target_name: $rec.label,
      target: $rec.id,
    };
  };

DEFINE EVENT OVERWRITE dashboard_page_activity ON TABLE dashboard_page
  WHEN $event = "CREATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "CREATE" { "dashboard.create" } ELSE { "dashboard.delete" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: $verb,
      target_kind: "dashboard",
      target_name: $rec.title,
      target: $rec.id,
    };
  };

-- 来源由写入方声明，只作说明；操作人、时间和前后值由数据库决定。
-- VALUE $input 让未声明来源的写入清空上一次的来源，不会沿用旧值。
DEFINE FIELD IF NOT EXISTS change_source ON TABLE creditor_roster TYPE option<string> VALUE $input
  ASSERT $value = NONE OR string::matches($value, '^((sheet|bulk|ai|review|sync)|import(:[A-Za-z0-9_-]{1,64})?)$');
DEFINE FIELD IF NOT EXISTS change_source ON TABLE enterprise_ledger TYPE option<string> VALUE $input
  ASSERT $value = NONE OR string::matches($value, '^((sheet|bulk|ai|review|sync)|import(:[A-Za-z0-9_-]{1,64})?)$');

DEFINE FIELD IF NOT EXISTS change_kind ON TABLE activity_event TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["create", "update", "delete"]
  PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS change_source ON TABLE activity_event TYPE option<string>
  PERMISSIONS FOR select FULL FOR create, update NONE;
-- 前后值的可见范围等于原行的读取权限；原行已删除时只有管理员可见。
DEFINE FIELD IF NOT EXISTS changes ON TABLE activity_event TYPE option<array<object>>
  PERMISSIONS
    FOR select WHERE fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
      AND (fn::current_user().is_admin = true OR record::exists(target))
    FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS changes.* ON TABLE activity_event TYPE object FLEXIBLE;
ALTER FIELD changes.* ON TABLE activity_event FLEXIBLE;
DEFINE INDEX IF NOT EXISTS activity_event_target ON TABLE activity_event COLUMNS target, created_at;

DEFINE EVENT OVERWRITE activity_event_history_immutable ON TABLE activity_event
  WHEN $event INSIDE ["UPDATE", "DELETE"] AND $before.change_kind != NONE THEN { THROW "record history: append only"; };

DEFINE FUNCTION OVERWRITE fn::claims_record_changes($old: option<object>, $new: option<object>) -> array<object> {
  LET $was = $old ?? {};
  LET $now = $new ?? {};
  LET $skip = ["id", "created_at", "updated_at", "change_source", "note", "contact_name", "contact_channel"];
  LET $keys = array::union(object::keys($was), object::keys($now));
  RETURN $keys.filter(|$key| $key NOTINSIDE $skip AND $was[$key] != $now[$key])
    .map(|$key| { RETURN { field: $key, before: $was[$key], after: $now[$key] }; });
} PERMISSIONS NONE;

DEFINE EVENT OVERWRITE record_activity ON TABLE creditor_roster
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: IF $event = "DELETE" { "record.delete" } ELSE { "record.write" },
      target_kind: "record", target_name: "债权人名册", target: $rec.id,
      change_kind: string::lowercase($event),
      change_source: IF $event = "DELETE" { NONE } ELSE { $after.change_source },
      changes: IF $event = "CREATE" { NONE } ELSE { fn::claims_record_changes($before, $after) },
    };
  };
DEFINE EVENT OVERWRITE record_activity ON TABLE enterprise_ledger
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: IF $event = "DELETE" { "record.delete" } ELSE { "record.write" },
      target_kind: "record", target_name: "企业账面", target: $rec.id,
      change_kind: string::lowercase($event),
      change_source: IF $event = "DELETE" { NONE } ELSE { $after.change_source },
      changes: IF $event = "CREATE" { NONE } ELSE { fn::claims_record_changes($before, $after) },
    };
  };

-- 与 083 相同，仅为名册更新标明来源是债权审查（转让登记）。
DEFINE EVENT OVERWRITE claim_transfer_record_apply ON TABLE claim_transfer_record WHEN $event = "CREATE" THEN {
  LET $roster = $after.roster_id;
  LET $submission = SELECT VALUE id FROM ONLY claim_submission WHERE roster_id = $roster LIMIT 1;
  IF session::ac() != "admin" OR fn::current_user().is_admin != true OR fn::current_user().disabled_at != NONE
    OR $roster.name != $after.original_creditor_name OR $roster.employee_claim_id != NONE
    OR $roster.transfer_identity_pending = true
    OR $submission != $after.submission_id
    OR $after.transferee_identity_code = $roster.identity_code {
    THROW "claim transfer: roster changed or identity not eligible";
  };
  LET $decision = SELECT version, confirmed_principal, confirmed_interest, confirmed_penalty FROM ONLY claim_decision
    WHERE submission_id = $submission ORDER BY version DESC LIMIT 1;
  LET $amount = IF $decision != NONE {
    $decision.confirmed_principal + $decision.confirmed_interest + $decision.confirmed_penalty
  } ELSE IF $submission != NONE AND $submission.status != "draft" {
    ($submission.principal ?? 0) + ($submission.fixed_interest ?? 0) + ($submission.penalty ?? 0)
  } ELSE { 0 };
  IF ($decision != NONE OR $amount > 0) AND math::round($after.transfer_amount * 100) != math::round($amount * 100) {
    THROW "claim transfer: full amount required";
  };
  LET $code = $after.transferee_identity_code ?? ("TRANSFER-" + <string>record::id($after.id));
  UPDATE $roster SET name = $after.transferee_name, identity_code = $code,
    subject_type = $after.transferee_subject_type ?? subject_type, contact_name = NONE, contact_channel = NONE, transfer_identity_pending = ($after.transferee_identity_code = NONE),
    change_source = "review";
  IF $submission != NONE { UPDATE $submission SET identity_code = $code; };
  LET $revoked = UPDATE claim_access_token SET status = "revoked" WHERE roster_id = $roster AND status = "active" RETURN id;
  FOR $revoked_token IN $revoked {
    CREATE claim_portal_audit SET action = "token_revoked", target = $revoked_token.id, actor = $after.recorded_by;
  };
  DELETE creditor_payout_account WHERE roster_id = $roster;
};
