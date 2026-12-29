-- Expand only. The original intake and the published decision chain stay intact.
DEFINE FIELD IF NOT EXISTS paper_addition_actor ON claim_upload_intent TYPE option<string> READONLY PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_addition ON claim_upload_intent TYPE option<record<claim_paper_addition>> PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_sequence ON claim_submission TYPE option<int> PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_ready_at ON claim_upload_intent TYPE option<datetime> PERMISSIONS NONE;

DEFINE TABLE IF NOT EXISTS claim_paper_addition SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON claim_paper_addition TYPE record<claim_submission>;
DEFINE FIELD IF NOT EXISTS sequence_no ON claim_paper_addition TYPE int ASSERT $value > 0;
DEFINE FIELD IF NOT EXISTS corrects ON claim_paper_addition TYPE option<record<claim_paper_addition>>;
DEFINE FIELD IF NOT EXISTS reason ON claim_paper_addition TYPE string;
DEFINE FIELD IF NOT EXISTS received ON claim_paper_addition TYPE string;
DEFINE FIELD IF NOT EXISTS note ON claim_paper_addition TYPE string;
DEFINE FIELD IF NOT EXISTS files ON claim_paper_addition TYPE array<record<claim_attachment>>;
DEFINE FIELD IF NOT EXISTS actor ON claim_paper_addition TYPE string;
DEFINE FIELD IF NOT EXISTS actor_name ON claim_paper_addition TYPE string;
DEFINE FIELD IF NOT EXISTS decision_version ON claim_paper_addition TYPE int;
DEFINE FIELD IF NOT EXISTS created_at ON claim_paper_addition TYPE datetime VALUE time::now() READONLY;
DEFINE INDEX IF NOT EXISTS paper_sequence_unique ON claim_paper_addition FIELDS submission_id, sequence_no UNIQUE;

DEFINE TABLE IF NOT EXISTS claim_paper_disposition SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS addition ON claim_paper_disposition TYPE record<claim_paper_addition>;
DEFINE FIELD IF NOT EXISTS outcome ON claim_paper_disposition TYPE string ASSERT $value IN ["retain","reconsider","return"];
DEFINE FIELD IF NOT EXISTS reason ON claim_paper_disposition TYPE string ASSERT string::len(string::trim($value)) IN 1..=4000;
DEFINE FIELD IF NOT EXISTS decision_version ON claim_paper_disposition TYPE int;
DEFINE FIELD IF NOT EXISTS request_text ON claim_paper_disposition TYPE string;
DEFINE FIELD IF NOT EXISTS actor ON claim_paper_disposition TYPE string;
DEFINE FIELD IF NOT EXISTS actor_name ON claim_paper_disposition TYPE string;
DEFINE FIELD IF NOT EXISTS created_at ON claim_paper_disposition TYPE datetime VALUE time::now() READONLY;
DEFINE INDEX IF NOT EXISTS paper_disposition_unique ON claim_paper_disposition FIELDS addition UNIQUE;

DEFINE INDEX IF NOT EXISTS paper_correction_lookup ON claim_paper_addition FIELDS corrects;
DEFINE INDEX IF NOT EXISTS paper_attachment_lookup ON claim_upload_intent FIELDS attachment_id;

DEFINE EVENT OVERWRITE paper_addition_upload_check ON claim_upload_intent
  WHEN $event = "CREATE" AND $after.paper_addition_actor != NONE THEN {
  LET $operator = fn::current_user();
  LET $s = $after.submission_id;
  IF session::ac() != "admin" OR $operator = NONE OR $operator.disabled_at != NONE OR $operator.kind != "human"
    OR $operator.subject != $after.paper_addition_actor OR !fn::workspace_writes_allowed()
    OR $s.paper_actor = NONE OR $s.status = "draft" OR $s.roster_id.identity_code != $s.identity_code
    OR $s.roster_id.transfer_identity_pending = true { THROW "paper-operator-denied"; };
};

DEFINE EVENT OVERWRITE paper_addition_check ON claim_paper_addition THEN {
  IF $event != "CREATE" { THROW "paper-record-retained"; };
  LET $operator = fn::current_user();
  IF session::ac() != "admin" OR $operator = NONE OR $operator.disabled_at != NONE OR $operator.kind != "human"
    OR $operator.subject != $after.actor OR !fn::workspace_writes_allowed() { THROW "paper-operator-denied"; };
  LET $s = $after.submission_id;
  IF $s.paper_actor = NONE OR $s.status = "draft" OR $s.roster_id.identity_code != $s.identity_code
    OR $s.roster_id.transfer_identity_pending = true OR $after.sequence_no != ($s.paper_sequence ?? 0) + 1
    OR (string::trim($after.note) = "" AND array::len($after.files) = 0)
    OR $after.decision_version != ((SELECT VALUE version FROM claim_decision WHERE submission_id=$s ORDER BY version DESC LIMIT 1)[0] ?? 0)
    { THROW "paper-conflict"; };
  LET $old = $after.corrects;
  IF $old != NONE AND ($old.submission_id != $s OR string::trim($after.reason) = ""
    OR (SELECT id FROM claim_paper_addition WHERE corrects=$old AND id!=$after.id LIMIT 1) != []) {
    THROW "paper-conflict";
  };
  FOR $file IN $after.files {
    LET $bound = UPDATE claim_upload_intent SET paper_addition=$after.id
      WHERE submission_id=$s AND attachment_id=$file AND paper_addition_actor=$after.actor
        AND state="ready" AND paper_addition=NONE RETURN AFTER;
    IF array::len($bound)!=1 { THROW "paper-conflict"; };
    LET $i = $bound[0];
    CREATE $file SET submission_id=$s, attachment_type=$i.attachment_type, file_name=$i.file_name,
      content_type=$i.content_type, byte_size=$i.byte_size, storage_key=$i.storage_key, uploaded_at=$i.paper_ready_at;
  };
  UPDATE $s SET paper_sequence=$after.sequence_no;
};
DEFINE EVENT OVERWRITE paper_disposition_check ON claim_paper_disposition THEN {
  IF $event != "CREATE" { THROW "paper-record-retained"; };
  LET $operator = fn::current_user();
  IF session::ac() != "admin" OR $operator = NONE OR $operator.disabled_at != NONE OR $operator.kind != "human"
    OR $operator.subject != $after.actor OR !fn::workspace_writes_allowed() { THROW "paper-operator-denied"; };
  LET $item = $after.addition;
  IF $item.decision_version = NONE OR $item.decision_version < 1
    OR (SELECT id FROM claim_paper_addition WHERE corrects=$item LIMIT 1) != [] { THROW "paper-conflict"; };
  LET $s = $item.submission_id;
  IF $after.decision_version != (SELECT VALUE version FROM claim_decision WHERE submission_id=$s ORDER BY version DESC LIMIT 1)[0]
    OR $s.roster_id.identity_code != $s.identity_code OR $s.roster_id.transfer_identity_pending = true
    OR ($after.outcome="reconsider" AND $s.portal_stage="final")
    OR ($after.outcome="return" AND string::trim($after.request_text)="") { THROW "paper-conflict"; };
  UPDATE $s SET updated_at=time::now();
};
