DEFINE TABLE IF NOT EXISTS bankruptcy_case SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS case_name ON TABLE bankruptcy_case TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS case_number ON TABLE bankruptcy_case TYPE option<string>;
DEFINE FIELD IF NOT EXISTS court_name ON TABLE bankruptcy_case TYPE option<string>;
DEFINE FIELD IF NOT EXISTS debtor_name ON TABLE bankruptcy_case TYPE option<string>;
DEFINE FIELD IF NOT EXISTS administrator_name ON TABLE bankruptcy_case TYPE option<string>;
DEFINE FIELD IF NOT EXISTS procedure_type ON TABLE bankruptcy_case TYPE string DEFAULT "liquidation"
  ASSERT $value INSIDE ["liquidation", "reorganization", "conciliation", "pre_reorganization"];
DEFINE FIELD IF NOT EXISTS procedure_conversions ON TABLE bankruptcy_case TYPE option<array<object>> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS acceptance_date ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS filing_deadline ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS reorg_plan_deadline ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS bankruptcy_declared_at ON TABLE bankruptcy_case TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE bankruptcy_case TYPE datetime VALUE time::now();
DEFINE EVENT OVERWRITE bankruptcy_case_singleton ON TABLE bankruptcy_case
  WHEN $event = "CREATE" AND $after.id != bankruptcy_case:current THEN {
    THROW "bankruptcy case: use bankruptcy_case:current";
  };

DEFINE TABLE IF NOT EXISTS employee_claim SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS employee_name ON TABLE employee_claim TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS identity_code ON TABLE employee_claim TYPE option<string>;
DEFINE FIELD IF NOT EXISTS wage_amount ON TABLE employee_claim TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS compensation_amount ON TABLE employee_claim TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS total_amount ON TABLE employee_claim TYPE number DEFAULT 0 ASSERT $value >= 0;
DEFINE FIELD IF NOT EXISTS publicity_status ON TABLE employee_claim TYPE string DEFAULT "draft"
  ASSERT $value INSIDE ["draft", "publicized", "objected", "confirmed"];
DEFINE FIELD IF NOT EXISTS note ON TABLE employee_claim TYPE option<string>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE employee_claim TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE employee_claim TYPE datetime VALUE time::now();

DEFINE TABLE IF NOT EXISTS claim_objection SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR create, delete NONE;
DEFINE FIELD IF NOT EXISTS target_submission_id ON TABLE claim_objection TYPE record<claim_submission> READONLY;
DEFINE FIELD IF NOT EXISTS objector_roster_id ON TABLE claim_objection TYPE record<creditor_roster> READONLY;
DEFINE FIELD IF NOT EXISTS objector_name ON TABLE claim_objection TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=512;
DEFINE FIELD IF NOT EXISTS kind ON TABLE claim_objection TYPE string READONLY ASSERT $value INSIDE ["self", "cross_creditor"];
DEFINE FIELD IF NOT EXISTS grounds ON TABLE claim_objection TYPE string READONLY
  ASSERT string::len(string::trim($value)) INSIDE 1..=4000;
DEFINE FIELD IF NOT EXISTS requested_amount ON TABLE claim_objection TYPE option<number> READONLY
  ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS status ON TABLE claim_objection TYPE string DEFAULT "pending"
  ASSERT $value INSIDE ["pending", "upheld", "adjusted", "litigation_pending", "withdrawn"];
DEFINE FIELD IF NOT EXISTS manager_reply ON TABLE claim_objection TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=4000;
DEFINE FIELD IF NOT EXISTS lawsuit_case_no ON TABLE claim_objection TYPE option<string>
  ASSERT $value = NONE OR string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE claim_objection TYPE datetime DEFAULT time::now() READONLY;
DEFINE FIELD IF NOT EXISTS replied_at ON TABLE claim_objection TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS claim_objection_target ON TABLE claim_objection COLUMNS target_submission_id, status;
DEFINE INDEX IF NOT EXISTS claim_objection_objector ON TABLE claim_objection COLUMNS objector_roster_id;

DEFINE TABLE IF NOT EXISTS creditor_payout_account SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS roster_id ON TABLE creditor_payout_account TYPE record<creditor_roster> READONLY;
DEFINE FIELD IF NOT EXISTS account_name ON TABLE creditor_payout_account TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS bank_name ON TABLE creditor_payout_account TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS account_number ON TABLE creditor_payout_account TYPE string
  ASSERT string::matches($value, '^[0-9]{5,32}$');
DEFINE FIELD IF NOT EXISTS bank_code ON TABLE creditor_payout_account TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[0-9]{12}$');
DEFINE FIELD IF NOT EXISTS updated_at ON TABLE creditor_payout_account TYPE datetime VALUE time::now();
DEFINE INDEX IF NOT EXISTS creditor_payout_account_roster ON TABLE creditor_payout_account COLUMNS roster_id UNIQUE;
DEFINE EVENT OVERWRITE creditor_payout_account_portal_write ON TABLE creditor_payout_account
  WHEN $event INSIDE ["CREATE", "UPDATE", "DELETE"] AND session::ac() != NONE THEN {
    THROW "creditor payout account: portal required";
  };

DEFINE TABLE IF NOT EXISTS court_ruling SCHEMAFULL PERMISSIONS
  FOR select WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE
  })
  FOR create, update WHERE (IF session::ac() = 'roster_meeting_gateway' { false } ELSE {
    fn::current_user() != NONE AND fn::current_user().disabled_at = NONE AND fn::current_user().is_admin = true
  })
  FOR delete NONE;
DEFINE FIELD IF NOT EXISTS ruling_type ON TABLE court_ruling TYPE string
  ASSERT $value INSIDE ["acceptance", "claims_confirmation", "reorg_approval", "reorg_cramdown",
    "reorg_to_liquidation", "conciliation_approval", "distribution_approval", "closure"];
DEFINE FIELD IF NOT EXISTS ruling_number ON TABLE court_ruling TYPE string
  ASSERT string::len(string::trim($value)) INSIDE 1..=256;
DEFINE FIELD IF NOT EXISTS ruled_at ON TABLE court_ruling TYPE string
  ASSERT string::matches($value, '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
DEFINE FIELD IF NOT EXISTS summary ON TABLE court_ruling TYPE option<string>;
DEFINE FIELD IF NOT EXISTS submission_ids ON TABLE court_ruling TYPE option<array<string>>;
DEFINE FIELD IF NOT EXISTS created_at ON TABLE court_ruling TYPE datetime DEFAULT time::now() READONLY;

DEFINE FIELD OVERWRITE portal_stage ON TABLE claim_submission TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE [
    "submitted", "accepted", "needs_info", "under_review", "decision_published", "objected", "litigation_pending", "final"
  ];
DEFINE FIELD IF NOT EXISTS is_late_supplement ON TABLE claim_submission TYPE option<bool>;
DEFINE FIELD OVERWRITE portal_stage_by ON TABLE claim_submission TYPE option<string>
  ASSERT $value = NONE OR string::len($value) INSIDE 1..=512;
DEFINE FIELD OVERWRITE stage ON TABLE claim_progress_event TYPE string READONLY
  ASSERT $value INSIDE [
    "submitted", "accepted", "needs_info", "under_review", "decision_published", "objected", "litigation_pending", "final"
  ];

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
      OR ($next = "objected" AND $previous = "decision_published")
      OR ($next = "litigation_pending" AND $previous INSIDE ["decision_published", "objected"])
      OR ($next = "final" AND $previous INSIDE ["decision_published", "litigation_pending"]);
    IF !$allowed OR $after.portal_stage_by = NONE {
      THROW "claim submission: invalid portal stage transition";
    };
    IF $next = "final" AND (SELECT VALUE id FROM ONLY claim_objection
      WHERE target_submission_id = $after.id AND status INSIDE ["pending", "litigation_pending"] LIMIT 1) != NONE {
      THROW "claim submission: unresolved objections";
    };
    CREATE claim_progress_event SET submission_id = $after.id, stage = $next, actor = $after.portal_stage_by;
  };

DEFINE FIELD IF NOT EXISTS item_decisions ON TABLE claim_decision TYPE option<array<object>> FLEXIBLE READONLY;
DEFINE FIELD IF NOT EXISTS item_decisions.*.item_index ON TABLE claim_decision TYPE option<int>
  ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS item_decisions.*.title ON TABLE claim_decision TYPE option<string>;
DEFINE FIELD IF NOT EXISTS item_decisions.*.nature ON TABLE claim_decision TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["ordinary", "employee", "secured", "construction_priority", "tax", "subordinated", "other"];
DEFINE FIELD IF NOT EXISTS item_decisions.*.collateral_tag ON TABLE claim_decision TYPE option<string>;
DEFINE FIELD IF NOT EXISTS item_decisions.*.confirmed_principal ON TABLE claim_decision TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS item_decisions.*.confirmed_interest ON TABLE claim_decision TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS item_decisions.*.confirmed_penalty ON TABLE claim_decision TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS item_decisions.*.unconfirmed_amount ON TABLE claim_decision TYPE option<number> ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS item_decisions.*.voting_group ON TABLE claim_decision TYPE option<string>;
DEFINE FIELD IF NOT EXISTS item_decisions.*.waived_priority ON TABLE claim_decision TYPE option<bool>;
DEFINE FIELD IF NOT EXISTS temporary_voting_weight ON TABLE claim_decision TYPE option<number> READONLY
  ASSERT $value = NONE OR $value >= 0;
DEFINE FIELD IF NOT EXISTS temporary_voting_note ON TABLE claim_decision TYPE option<string> READONLY;

-- 065 的不可修改事件继续生效。发布新版时追加进度和发布审计。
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
  -- 更新申报行，确保发布新版本与异议及法院锁定争用同一行。
  UPDATE $submission SET portal_stage = "decision_published", portal_stage_by = $after.published_by;
  IF $stage = "decision_published" {
    CREATE claim_progress_event SET submission_id = $submission, stage = "decision_published", actor = $after.published_by;
  };
  CREATE claim_portal_audit SET action = "decision_published", target = $after.id, actor = $after.published_by;
};

DEFINE EVENT OVERWRITE claim_objection_file ON TABLE claim_objection WHEN $event = "CREATE" THEN {
  IF session::ac() != NONE OR $after.status != "pending" {
    THROW "claim objection: portal required";
  };
  LET $own = SELECT id, status FROM ONLY claim_submission WHERE roster_id = $after.objector_roster_id LIMIT 1;
  LET $target = SELECT id, status, portal_stage FROM ONLY $after.target_submission_id;
  IF $own = NONE OR $own.status = "draft" OR $target = NONE OR $target.status INSIDE ["draft", "closed"]
    OR $target.portal_stage = "final"
    OR ($after.kind = "self" AND ($target.id != $own.id OR $target.portal_stage != "decision_published"))
    OR ($after.kind = "cross_creditor" AND $target.id = $own.id) {
    THROW "claim objection: ineligible submission";
  };
  IF (SELECT VALUE id FROM ONLY claim_objection WHERE target_submission_id = $target.id
    AND objector_roster_id = $after.objector_roster_id AND id != $after.id
    AND status INSIDE ["pending", "litigation_pending"] LIMIT 1) != NONE {
    THROW "claim objection: already open";
  };
  IF $after.kind = "self" {
    UPDATE $target.id SET portal_stage = "objected", portal_stage_by = $after.objector_name;
  } ELSE {
    -- 与法院批次锁定写同一申报行，禁止检查无异议后再插入异议。
    UPDATE $target.id SET updated_at = time::now();
  };
};

DEFINE EVENT OVERWRITE claim_objection_review ON TABLE claim_objection
  WHEN $event = "UPDATE" AND $before.status != $after.status THEN {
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
    IF $after.status = "adjusted" AND (SELECT VALUE id FROM ONLY claim_decision
      WHERE submission_id = $submission AND published_at >= $after.created_at LIMIT 1) = NONE {
      THROW "claim objection: revised decision required";
    };
    LET $litigation = SELECT VALUE id FROM ONLY claim_objection WHERE target_submission_id = $submission
      AND status = "litigation_pending" LIMIT 1;
    IF $litigation != NONE AND $stage INSIDE ["decision_published", "objected", "litigation_pending"] {
      UPDATE $submission SET portal_stage = "litigation_pending", portal_stage_by = <string>fn::current_user();
    } ELSE IF $stage INSIDE ["objected", "litigation_pending"]
      AND (SELECT VALUE id FROM ONLY claim_objection WHERE target_submission_id = $submission
        AND status INSIDE ["pending", "litigation_pending"] LIMIT 1) = NONE {
      UPDATE $submission SET portal_stage = "decision_published", portal_stage_by = <string>fn::current_user();
    } ELSE {
      UPDATE $submission SET updated_at = time::now();
    };
  };

DEFINE EVENT OVERWRITE claim_objection_keep_history ON TABLE claim_objection WHEN $event = "DELETE" THEN {
  THROW "claim objection: cannot delete";
};

-- 一条确认裁定和所列申报的锁定在同一事务内成功或回滚。
DEFINE EVENT OVERWRITE court_ruling_confirm_claims ON TABLE court_ruling
  WHEN $event = "CREATE" AND $after.ruling_type = "claims_confirmation" THEN {
    LET $ids = $after.submission_ids ?? [];
    IF array::len($ids) = 0 OR array::len(array::distinct($ids)) != array::len($ids) {
      THROW "court ruling: unique submission IDs required";
    };
    FOR $id IN $ids {
      LET $submission = <record<claim_submission>>$id;
      IF (SELECT VALUE id FROM ONLY claim_decision WHERE submission_id = $submission LIMIT 1) = NONE {
        THROW "court ruling: submission has no published decision";
      };
      LET $updated = UPDATE $submission SET portal_stage = "final", portal_stage_by = <string>$after.id
        WHERE status != "closed" AND portal_stage = "decision_published" RETURN id;
      IF array::len($updated) != 1 {
        THROW "court ruling: only published undisputed submissions can be confirmed";
      };
    };
  };

DEFINE EVENT OVERWRITE court_ruling_keep_confirmed_batch ON TABLE court_ruling
  WHEN ($event = "UPDATE" AND ($before.ruling_type = "claims_confirmation" OR $after.ruling_type = "claims_confirmation")
    AND ($before.ruling_type != $after.ruling_type OR $before.submission_ids != $after.submission_ids))
    OR ($event = "DELETE" AND $before.ruling_type = "claims_confirmation") THEN {
    THROW "court ruling: confirmed batch is immutable";
  };
