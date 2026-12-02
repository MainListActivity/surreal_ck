DEFINE FIELD IF NOT EXISTS require_partner_approval ON TABLE bankruptcy_case TYPE bool DEFAULT false;

DEFINE FIELD IF NOT EXISTS drafted_by ON TABLE claim_decision TYPE option<string> READONLY;
DEFINE FIELD IF NOT EXISTS approved_by ON TABLE claim_decision TYPE option<string> READONLY;
DEFINE FIELD IF NOT EXISTS approved_at ON TABLE claim_decision TYPE option<datetime> READONLY;
DEFINE FIELD IF NOT EXISTS approval_draft_id ON TABLE claim_decision TYPE option<record<claim_decision_draft>> READONLY;

DEFINE TABLE IF NOT EXISTS claim_decision_draft SCHEMAFULL PERMISSIONS
  FOR select, create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON TABLE claim_decision_draft TYPE record<claim_submission> READONLY;
DEFINE FIELD IF NOT EXISTS version ON TABLE claim_decision_draft TYPE int READONLY ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS submission_updated_at ON TABLE claim_decision_draft TYPE datetime;
DEFINE FIELD IF NOT EXISTS confirmed_principal ON TABLE claim_decision_draft TYPE number ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS confirmed_interest ON TABLE claim_decision_draft TYPE number ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS confirmed_penalty ON TABLE claim_decision_draft TYPE number ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS unconfirmed_amount ON TABLE claim_decision_draft TYPE number ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS reason ON TABLE claim_decision_draft TYPE string ASSERT string::len(string::trim($value)) INSIDE 1..=4000;
DEFINE FIELD IF NOT EXISTS item_decisions ON TABLE claim_decision_draft TYPE option<array<object>> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS temporary_voting_weight ON TABLE claim_decision_draft TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS temporary_voting_note ON TABLE claim_decision_draft TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 4000;
DEFINE FIELD IF NOT EXISTS status ON TABLE claim_decision_draft TYPE string DEFAULT "pending_approval"
  ASSERT $value INSIDE ["pending_approval", "approved", "returned"];
DEFINE FIELD IF NOT EXISTS drafted_by ON TABLE claim_decision_draft TYPE string;
DEFINE FIELD IF NOT EXISTS review_comment ON TABLE claim_decision_draft TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=4000;
DEFINE FIELD IF NOT EXISTS reviewed_by ON TABLE claim_decision_draft TYPE option<string>;
DEFINE FIELD IF NOT EXISTS reviewed_at ON TABLE claim_decision_draft TYPE option<datetime>
  VALUE IF $input = NONE { NONE } ELSE { time::now() };
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE claim_decision_draft TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS claim_decision_draft_version ON TABLE claim_decision_draft COLUMNS submission_id, version UNIQUE;

DEFINE EVENT OVERWRITE claim_decision_draft_submit ON TABLE claim_decision_draft
  WHEN $event = "CREATE" OR ($event = "UPDATE" AND $after.status = "pending_approval") THEN {
    LET $actor = fn::current_user();
    LET $submission = $after.submission_id;
    LET $latest = (SELECT VALUE version FROM claim_decision WHERE submission_id = $submission ORDER BY version DESC LIMIT 1)[0] ?? 0;
    IF $actor.kind != "human" OR $actor.disabled_at != NONE OR $after.drafted_by != <string>$actor
      OR $before.status = "approved" OR $after.status != "pending_approval"
      OR $after.reviewed_at != NONE OR $after.reviewed_by != NONE OR $after.review_comment != NONE
      OR $after.version != $latest + 1 OR $after.submission_updated_at != $submission.updated_at OR $submission.status = "closed"
      OR $submission.portal_stage NOTINSIDE ["under_review", "decision_published", "objected", "litigation_pending"] {
      THROW "claim draft: invalid submission";
    };
  };

DEFINE EVENT OVERWRITE claim_decision_draft_review ON TABLE claim_decision_draft
  WHEN $event = "UPDATE" AND $after.status INSIDE ["approved", "returned"] THEN {
    LET $actor = fn::current_user();
    IF $actor = NONE OR $actor.is_admin != true OR $actor.disabled_at != NONE OR session::ac() != "admin"
      OR $before.status != "pending_approval" OR $after.reviewed_by != <string>$actor
      OR $after.reviewed_at = NONE OR $after.drafted_by != $before.drafted_by
      OR $after.confirmed_principal != $before.confirmed_principal OR $after.confirmed_interest != $before.confirmed_interest
      OR $after.confirmed_penalty != $before.confirmed_penalty OR $after.unconfirmed_amount != $before.unconfirmed_amount
      OR $after.reason != $before.reason OR $after.item_decisions != $before.item_decisions
      OR $after.temporary_voting_weight != $before.temporary_voting_weight
      OR $after.temporary_voting_note != $before.temporary_voting_note {
      THROW "claim draft: invalid review";
    };
    IF $after.status = "approved" {
      IF $after.reviewed_by = $after.drafted_by { THROW "claim draft: separate approver required"; };
      IF $after.submission_id.updated_at != $before.submission_updated_at
        OR $after.submission_updated_at != $before.submission_updated_at {
        THROW "claim draft: submission changed";
      };
      CREATE claim_decision SET submission_id = $after.submission_id, version = $after.version,
        confirmed_principal = $after.confirmed_principal, confirmed_interest = $after.confirmed_interest,
        confirmed_penalty = $after.confirmed_penalty, unconfirmed_amount = $after.unconfirmed_amount,
        reason = $after.reason, item_decisions = $after.item_decisions, temporary_voting_weight = $after.temporary_voting_weight,
        temporary_voting_note = $after.temporary_voting_note, drafted_by = $after.drafted_by,
        approved_by = $after.reviewed_by, approved_at = $after.reviewed_at, approval_draft_id = $after.id;
    };
  };

DEFINE FUNCTION OVERWRITE fn::claim_decision_stage($submission: record<claim_submission>) -> string {
  IF (SELECT VALUE id FROM ONLY claim_objection WHERE target_submission_id = $submission
    AND status = "litigation_pending" LIMIT 1) != NONE { RETURN "litigation_pending"; };
  IF (SELECT VALUE id FROM ONLY claim_objection WHERE target_submission_id = $submission
    AND status = "pending" LIMIT 1) != NONE { RETURN "objected"; };
  RETURN "decision_published";
} PERMISSIONS NONE;

DEFINE EVENT OVERWRITE claim_submission_portal_transition ON TABLE claim_submission
  WHEN $event = "UPDATE" AND $before.portal_stage != $after.portal_stage THEN {
    LET $previous = $before.portal_stage ?? IF $before.status = "draft" { NONE }
      ELSE IF $before.status = "closed" { "final" } ELSE { $before.status };
    LET $next = $after.portal_stage;
    LET $allowed = ($next = "submitted" AND $previous = NONE AND $after.status = "submitted")
      OR ($next = "accepted" AND $previous = "submitted")
      OR ($next = "needs_info" AND $previous INSIDE ["accepted", "under_review"])
      OR ($next = "under_review" AND $previous INSIDE ["accepted", "needs_info"])
      OR ($next = "decision_published" AND $previous INSIDE ["under_review", "objected", "litigation_pending"])
      OR ($next = "objected" AND $previous INSIDE ["under_review", "decision_published", "litigation_pending"])
      OR ($next = "litigation_pending" AND $previous INSIDE ["under_review", "decision_published", "objected"])
      OR ($next = "final" AND $previous INSIDE ["decision_published", "litigation_pending"]);
    IF !$allowed OR $after.portal_stage_by = NONE
      OR ($next INSIDE ["objected", "litigation_pending"] AND fn::claim_decision_stage($after.id) != $next) {
      THROW "claim submission: invalid portal stage transition";
    };
    IF $next INSIDE ["decision_published", "final"] AND (SELECT VALUE id FROM ONLY claim_objection
      WHERE target_submission_id = $after.id AND status INSIDE ["pending", "litigation_pending"] LIMIT 1) != NONE {
      THROW "claim submission: unresolved objections";
    };
    CREATE claim_progress_event SET submission_id = $after.id, stage = $next, actor = $after.portal_stage_by;
  };

DEFINE EVENT OVERWRITE claim_decision_publish ON TABLE claim_decision WHEN $event = "CREATE" THEN {
  LET $submission = $after.submission_id;
  LET $stage = $submission.portal_stage;
  IF $stage NOTINSIDE ["under_review", "decision_published", "objected", "litigation_pending"] {
    THROW "claim decision: submission is not under review";
  };
  IF $after.item_decisions != NONE {
    LET $items = $after.item_decisions;
    LET $count = array::len($submission.claim_items ?? []);
    IF $count = 0 OR array::len($items) != $count OR array::len(array::distinct($items.item_index)) != $count
      OR array::any($items, |$item| (
        $item.item_index = NONE OR $item.item_index >= $count OR $item.title = NONE OR $item.nature = NONE
        OR $item.confirmed_principal = NONE OR $item.confirmed_interest = NONE
        OR $item.confirmed_penalty = NONE OR $item.unconfirmed_amount = NONE
      )) {
      THROW "claim decision: item coverage mismatch";
    };
    IF math::round(math::sum($items.confirmed_principal) * 100) != math::round($after.confirmed_principal * 100)
      OR math::round(math::sum($items.confirmed_interest) * 100) != math::round($after.confirmed_interest * 100)
      OR math::round(math::sum($items.confirmed_penalty) * 100) != math::round($after.confirmed_penalty * 100)
      OR math::round(math::sum($items.unconfirmed_amount) * 100) != math::round($after.unconfirmed_amount * 100) {
      THROW "claim decision: item totals mismatch";
    };
  };
  LET $latest = (SELECT VALUE version FROM claim_decision
    WHERE submission_id = $submission AND id != $after.id ORDER BY version DESC LIMIT 1)[0] ?? 0;
  IF $after.version != $latest + 1 { THROW "claim decision: version changed"; };
  LET $approval = $after.approval_draft_id;
  IF (bankruptcy_case:current.require_partner_approval = true OR $approval != NONE
    OR $after.approved_by != NONE OR $after.approved_at != NONE OR $after.drafted_by != NONE)
    AND ($approval = NONE OR $approval.status != "approved" OR $approval.submission_id != $submission
      OR $approval.version != $after.version OR $after.drafted_by != $approval.drafted_by
      OR $after.approved_by != $approval.reviewed_by OR $after.approved_by != $after.published_by
      OR $after.approved_at != $approval.reviewed_at OR $after.approved_by = $after.drafted_by
      OR $after.confirmed_principal != $approval.confirmed_principal OR $after.confirmed_interest != $approval.confirmed_interest
      OR $after.confirmed_penalty != $approval.confirmed_penalty OR $after.unconfirmed_amount != $approval.unconfirmed_amount
      OR $after.reason != $approval.reason OR $after.item_decisions != $approval.item_decisions
      OR $after.temporary_voting_weight != $approval.temporary_voting_weight
      OR $after.temporary_voting_note != $approval.temporary_voting_note) {
    THROW "claim decision: partner approval required";
  };
  -- 更新申报行，确保发布新版本与异议及法院锁定争用同一行。
  LET $next = fn::claim_decision_stage($submission);
  UPDATE $submission SET portal_stage = $next, portal_stage_by = $after.published_by;
  IF $stage = $next {
    CREATE claim_progress_event SET submission_id = $submission, stage = $next, actor = $after.published_by;
  };
  CREATE claim_portal_audit SET action = "decision_published", target = $after.id, actor = $after.published_by;
};

DEFINE EVENT OVERWRITE claim_objection_review ON TABLE claim_objection
  WHEN $event = "UPDATE" AND ($before.status != $after.status OR $before.lawsuit_case_no != $after.lawsuit_case_no) THEN {
    LET $submission = $after.target_submission_id;
    LET $stage = $submission.portal_stage;
    IF $after.replied_at = NONE OR $stage = "final" OR $submission.status = "closed"
      OR $after.status = "pending"
      OR ($before.status NOTINSIDE ["pending", "litigation_pending"]
        AND !($before.status INSIDE ["upheld", "adjusted"] AND $after.status = "litigation_pending"))
      OR ($after.status = "litigation_pending" AND (
        $after.lawsuit_case_no = NONE OR $stage NOTINSIDE ["decision_published", "objected", "litigation_pending"]
      ))
      OR ($after.status INSIDE ["upheld", "adjusted"] AND $after.manager_reply = NONE) {
      THROW "claim objection: invalid review";
    };
    IF $before.status != $after.status AND $after.status = "adjusted" AND (SELECT VALUE id FROM ONLY claim_decision
      WHERE submission_id = $submission AND published_at > $after.created_at LIMIT 1) = NONE {
      THROW "claim objection: revised decision required";
    };
    IF $stage INSIDE ["decision_published", "objected", "litigation_pending"] {
      UPDATE $submission SET portal_stage = fn::claim_decision_stage($submission), portal_stage_by = <string>fn::current_user();
    } ELSE {
      UPDATE $submission SET updated_at = time::now();
    };
  };

DEFINE FIELD IF NOT EXISTS supplement_fee_status ON TABLE claim_submission TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["unpaid", "waived", "paid"]
  PERMISSIONS FOR select WHERE session::ac() != 'roster_meeting_gateway'
    FOR create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']
      AND fn::current_user().is_admin = true AND fn::current_user().disabled_at = NONE;
DEFINE FIELD IF NOT EXISTS supplement_fee_note ON TABLE claim_submission TYPE option<string>
  ASSERT $value = NONE OR string::len($value) <= 1000
  PERMISSIONS FOR select WHERE session::ac() != 'roster_meeting_gateway'
    FOR create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway']
      AND fn::current_user().is_admin = true AND fn::current_user().disabled_at = NONE;

DEFINE TABLE IF NOT EXISTS claim_transfer_record SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user().kind = "human" AND fn::current_user().disabled_at = NONE
  })
  FOR create WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    session::ac() != 'creditor_portal' AND fn::current_user().is_admin = true AND fn::current_user().disabled_at = NONE
  })
  FOR update, delete NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON TABLE claim_transfer_record TYPE option<record<claim_submission>> READONLY;
DEFINE FIELD IF NOT EXISTS roster_id ON TABLE claim_transfer_record TYPE record<creditor_roster> READONLY;
DEFINE FIELD IF NOT EXISTS original_creditor_name ON TABLE claim_transfer_record TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=512;
DEFINE FIELD IF NOT EXISTS original_identity_code ON TABLE claim_transfer_record TYPE string
  VALUE <string>$this.roster_id.identity_code READONLY;
DEFINE FIELD IF NOT EXISTS transferee_name ON TABLE claim_transfer_record TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=512;
DEFINE FIELD IF NOT EXISTS transferee_subject_type ON TABLE claim_transfer_record TYPE option<string> READONLY
  ASSERT $value = NONE OR $value INSIDE ["enterprise", "person"];
DEFINE FIELD IF NOT EXISTS transferee_identity_code ON TABLE claim_transfer_record TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=128;
DEFINE FIELD IF NOT EXISTS transfer_amount ON TABLE claim_transfer_record TYPE number READONLY ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS notice_date ON TABLE claim_transfer_record TYPE string READONLY
  ASSERT string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS note ON TABLE claim_transfer_record TYPE option<string> READONLY
  ASSERT $value = NONE OR string::len($value) <= 1000;
DEFINE FIELD IF NOT EXISTS recorded_by ON TABLE claim_transfer_record TYPE string VALUE <string>fn::current_user() READONLY;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE claim_transfer_record TYPE datetime DEFAULT time::now() READONLY;
DEFINE INDEX IF NOT EXISTS claim_transfer_record_roster ON TABLE claim_transfer_record COLUMNS roster_id, created_at;

DEFINE FIELD IF NOT EXISTS transfer_identity_pending ON TABLE creditor_roster TYPE option<bool>
  PERMISSIONS FOR select FULL
    FOR create, update WHERE session::ac() = "admin" AND fn::current_user().is_admin = true;
DEFINE EVENT OVERWRITE claim_transfer_bind ON TABLE creditor_roster
  WHEN $event = "UPDATE" AND $before.transfer_identity_pending = true AND $after.transfer_identity_pending = false THEN {
    IF session::ac() != "admin" OR fn::current_user().is_admin != true OR fn::current_user().disabled_at != NONE
      OR $after.identity_code = $before.identity_code {
      THROW "claim transfer: invalid identity binding";
    };
    UPDATE claim_submission SET identity_code = $after.identity_code WHERE roster_id = $after.id;
  };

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
    subject_type = $after.transferee_subject_type ?? subject_type, contact_name = NONE, contact_channel = NONE, transfer_identity_pending = ($after.transferee_identity_code = NONE);
  IF $submission != NONE { UPDATE $submission SET identity_code = $code; };
  LET $revoked = UPDATE claim_access_token SET status = "revoked" WHERE roster_id = $roster AND status = "active" RETURN id;
  FOR $revoked_token IN $revoked {
    CREATE claim_portal_audit SET action = "token_revoked", target = $revoked_token.id, actor = $after.recorded_by;
  };
  DELETE creditor_payout_account WHERE roster_id = $roster;
};

DEFINE EVENT OVERWRITE claim_transfer_record_immutable ON TABLE claim_transfer_record
  WHEN $event INSIDE ["UPDATE", "DELETE"] THEN { THROW "claim transfer: append only"; };

DEFINE FIELD IF NOT EXISTS account_name ON TABLE employee_claim TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=256
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS bank_name ON TABLE employee_claim TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=256
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS account_number ON TABLE employee_claim TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{5,32}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];
DEFINE FIELD IF NOT EXISTS bank_code ON TABLE employee_claim TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{12}$')
  PERMISSIONS FOR select, create, update WHERE session::ac() NOTINSIDE ['creditor_portal', 'roster_meeting_gateway'];

DEFINE FIELD IF NOT EXISTS employee_claim_id ON TABLE creditor_roster TYPE option<record<employee_claim>> READONLY
  PERMISSIONS FOR create WHERE session::ac() = "admin" AND fn::current_user().is_admin = true;
DEFINE FIELD IF NOT EXISTS voting_weight ON TABLE creditor_roster TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS reorg_group_summary ON TABLE creditor_roster TYPE option<string>;

DEFINE EVENT OVERWRITE creditor_payout_account_portal_write ON TABLE creditor_payout_account
  WHEN $event INSIDE ["CREATE", "UPDATE", "DELETE"] AND session::ac() != NONE THEN {
    IF session::ac() != "admin" OR fn::current_user().is_admin != true OR fn::current_user().disabled_at != NONE {
      THROW "creditor payout account: portal required";
    };
    IF $event = "DELETE" {
      -- 登记转让时清除原持有人的收款账户。
      IF $before.roster_id.employee_claim_id = NONE AND (SELECT VALUE id FROM ONLY claim_transfer_record
        WHERE roster_id = $before.roster_id AND created_at >= $before.updated_at LIMIT 1) = NONE {
        THROW "creditor payout account: portal required";
      };
    } ELSE {
      LET $employee = $after.roster_id.employee_claim_id;
      IF $employee = NONE OR $employee.publicity_status NOTINSIDE ["publicized", "confirmed"]
        OR $after.account_name != $employee.account_name OR $after.bank_name != $employee.bank_name
        OR $after.account_number != $employee.account_number OR $after.bank_code != $employee.bank_code {
        THROW "creditor payout account: portal required";
      };
    };
  };

-- 无权重字段的旧名册仍可按户计票，职工专用行只参与重整职工组。
DEFINE API OVERWRITE '/internal/roster-meeting/voting-basis'
  FOR post PERMISSIONS WHERE fn::is_roster_meeting_gateway() THEN {
    LET $meeting = SELECT * FROM ONLY <record<roster_meeting>>$request.body.meeting;
    IF $meeting = NONE { RETURN { status: 404 }; };
    LET $sheet = SELECT table_name, column_defs FROM ONLY $meeting.roster_sheet WHERE workbook.id != NONE;
    IF $sheet = NONE OR !string::matches($sheet.table_name, '^[a-z][a-z0-9_]{0,62}$') { RETURN { status: 404 }; };
    LET $standard_weight = ($sheet.column_defs ?? []).filter(|$column|
      $column.key = 'voting_weight' AND $column.field_type IN ['number', 'decimal']);
    LET $weight = $meeting.vote_weight_key ?? $standard_weight[0].key;
    LET $procedure_type = bankruptcy_case:current.procedure_type;
    LET $threshold = $meeting.voting_settings.threshold ?? $procedure_type;
    RETURN {
      status: 200,
      body: {
        procedureType: $procedure_type,
        votingSettings: $meeting.voting_settings,
        hasWeightField: $weight != NONE,
        employeeTotalAmount: IF $threshold IN ['reorganization', 'reorganization_grouped'] {
          (SELECT VALUE math::sum(total_amount) FROM employee_claim WHERE publicity_status != 'draft' GROUP ALL)[0]
        },
        rows: (SELECT id, IF $weight != NONE { $this[$weight] } AS voting_weight, reorg_group_summary,
          ($sheet.table_name = 'creditor_roster' AND employee_claim_id != NONE) AS employee_only
          FROM type::table($sheet.table_name) ORDER BY id LIMIT 10001)
      }
    };
  } SECURITY DEFINER;
