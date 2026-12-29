-- Only newly created paper drafts enter this queue. Existing drafts and reviews stay live.
DEFINE TABLE IF NOT EXISTS claim_paper_check SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON claim_paper_check TYPE record<claim_submission> READONLY;
DEFINE FIELD IF NOT EXISTS outcome ON claim_paper_check TYPE string ASSERT $value IN ["pending","verified","exception"];
DEFINE FIELD IF NOT EXISTS reviewer ON claim_paper_check TYPE option<string>;
DEFINE FIELD IF NOT EXISTS reviewed_at ON claim_paper_check TYPE option<datetime> VALUE IF $input != NONE { time::now() } ELSE { NONE };
DEFINE FIELD IF NOT EXISTS reason ON claim_paper_check TYPE option<string>;
DEFINE INDEX IF NOT EXISTS paper_check_unique ON claim_paper_check FIELDS submission_id UNIQUE;

DEFINE EVENT OVERWRITE paper_check_new ON claim_submission WHEN $event = "CREATE" AND $after.paper_actor != NONE THEN {
  CREATE claim_paper_check SET submission_id=$after.id, outcome="pending";
};

DEFINE EVENT OVERWRITE paper_check_once ON claim_paper_check THEN {
  LET $s = $after.submission_id;
  IF $event = "DELETE" { THROW "paper-check-retained"; };
  IF $event = "CREATE" {
    IF $s.paper_actor = NONE OR $s.status != "draft" OR $after.outcome != "pending"
      OR $after.reviewer != NONE OR $after.reviewed_at != NONE OR $after.reason != NONE {
      THROW "paper-check-invalid";
    };
  } ELSE {
    LET $u = fn::current_user();
    IF $before.outcome != "pending" OR $after.outcome = "pending" OR $after.reviewed_at = NONE
      OR $s.status = "draft" OR $s.portal_stage NOTINSIDE ["submitted","accepted","needs_info"]
      OR $s.roster_id.identity_code != $s.identity_code OR $s.roster_id.transfer_identity_pending = true
      OR session::ac() != "admin" OR $u = NONE OR $u.kind != "human" OR $u.disabled_at != NONE
      OR $u.is_admin != true OR $u.subject != $after.reviewer OR !fn::workspace_writes_allowed() {
      THROW "paper-check-denied";
    };
    IF $after.outcome = "verified" AND ($u.subject = $s.paper_actor OR $after.reason != NONE) {
      THROW "paper-check-denied";
    };
    IF $after.outcome = "exception" AND ($u.subject != $s.paper_actor
      OR string::trim($after.reason ?? "") = "" OR string::len($after.reason ?? "") > 2000
      OR (SELECT id FROM user WHERE kind="human" AND is_admin=true AND disabled_at=NONE
        AND subject != $u.subject LIMIT 1) != []) {
      THROW "paper-check-denied";
    };
  };
};

DEFINE EVENT OVERWRITE paper_check_stage ON claim_submission
  WHEN $event = "UPDATE" AND $before.portal_stage != $after.portal_stage AND $after.portal_stage = "under_review" THEN {
  IF (SELECT id FROM claim_paper_check WHERE submission_id=$after.id AND outcome="pending" LIMIT 1) != [] {
    THROW "paper-check-required";
  };
};
