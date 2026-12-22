-- Existing portal rows have no paper attributes. No backfill or index rebuild.
DEFINE FIELD IF NOT EXISTS paper_actor ON claim_submission TYPE option<string> READONLY PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_name ON claim_submission TYPE option<string> READONLY PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_source ON claim_submission TYPE option<string> READONLY PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_received ON claim_submission TYPE option<string> READONLY PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS paper_zone ON claim_submission TYPE option<string> READONLY PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS paper_review ON claim_submission TYPE option<bool> READONLY PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FIELD IF NOT EXISTS paper_upload ON claim_submission TYPE option<record<claim_attachment>> PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS paper_actor ON claim_upload_intent TYPE option<string> READONLY PERMISSIONS NONE;

DEFINE TABLE IF NOT EXISTS claim_paper_audit SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON claim_paper_audit TYPE record<claim_submission>;
DEFINE FIELD IF NOT EXISTS attachment_id ON claim_paper_audit TYPE option<record<claim_attachment>>;
DEFINE FIELD IF NOT EXISTS action ON claim_paper_audit TYPE string ASSERT $value IN ["received","uploaded","submitted"];
DEFINE FIELD IF NOT EXISTS actor ON claim_paper_audit TYPE string;
DEFINE FIELD IF NOT EXISTS created_at ON claim_paper_audit TYPE datetime VALUE time::now() READONLY;
DEFINE EVENT OVERWRITE paper_audit_immutable ON claim_paper_audit WHEN $event != "CREATE" THEN {
  THROW "paper-audit-immutable";
};
DEFINE EVENT OVERWRITE paper_receipt ON claim_submission WHEN $event = "CREATE" AND $after.paper_actor != NONE THEN {
  IF $after.status != "draft" OR $after.paper_received = NONE OR $after.paper_source = NONE
    OR $after.paper_zone = NONE OR $after.paper_name = NONE OR $after.paper_review = NONE {
    THROW "paper-receipt-incomplete";
  };
  CREATE claim_paper_audit SET submission_id=$after.id, action="received", actor=$after.paper_actor;
};
-- In particular, an older portal must not submit or edit an intake in progress.
DEFINE EVENT OVERWRITE paper_guard ON claim_submission WHEN $before.paper_actor != NONE THEN {
  IF $event = "DELETE" { THROW "paper-record-retained"; };
  IF $before.status = "draft" AND $before.paper_upload = $after.paper_upload {
    IF $after.status != "submitted" OR $after.portal_stage != "submitted" OR $after.portal_stage_by != "paper-manager" {
      THROW "paper-draft-locked";
    };
    CREATE claim_paper_audit SET submission_id=$after.id, action="submitted", actor=$before.paper_actor;
  };
};
DEFINE EVENT OVERWRITE paper_upload_guard ON claim_upload_intent WHEN $event = "CREATE" THEN {
  LET $s = $after.submission_id;
  IF ($s.paper_actor != NONE AND $s.status = "draft" AND $after.paper_actor != $s.paper_actor)
    OR ($after.paper_actor != NONE AND ($s.status != "draft" OR $after.paper_actor != $s.paper_actor)) {
    THROW "paper-upload-locked";
  };
  -- Touch the same row as submission, so a racing upload and finalization
  -- cannot both commit against the same old attachment list.
  IF $after.paper_actor != NONE {
    UPDATE $s SET paper_upload=$after.attachment_id;
  };
};
DEFINE EVENT OVERWRITE paper_upload_log ON claim_upload_intent
  WHEN $event = "UPDATE" AND $before.state != "ready" AND $after.state = "ready" AND $after.paper_actor != NONE THEN {
    CREATE claim_paper_audit SET submission_id=$after.submission_id, attachment_id=$after.attachment_id,
      action="uploaded", actor=$after.paper_actor;
  };
DEFINE FIELD IF NOT EXISTS paper_zone ON bankruptcy_case TYPE option<string> PERMISSIONS FOR select FULL FOR create, update NONE;
DEFINE FUNCTION OVERWRITE fn::paper_intake_ready() { RETURN true; } PERMISSIONS NONE;
