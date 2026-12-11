-- Private upload ledger. Only the service can inspect it. The canonical
-- claim_attachment table still contains only completed uploads, including legacy rows.
DEFINE TABLE IF NOT EXISTS claim_upload_intent SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS submission_id ON claim_upload_intent TYPE record<claim_submission>;
DEFINE FIELD IF NOT EXISTS attachment_id ON claim_upload_intent TYPE record<claim_attachment>;
DEFINE FIELD IF NOT EXISTS attachment_type ON claim_upload_intent TYPE string;
DEFINE FIELD IF NOT EXISTS file_name ON claim_upload_intent TYPE string;
DEFINE FIELD IF NOT EXISTS content_type ON claim_upload_intent TYPE string;
DEFINE FIELD IF NOT EXISTS byte_size ON claim_upload_intent TYPE int;
DEFINE FIELD IF NOT EXISTS sha256 ON claim_upload_intent TYPE string;
DEFINE FIELD IF NOT EXISTS storage_key ON claim_upload_intent TYPE string;
DEFINE FIELD IF NOT EXISTS state ON claim_upload_intent TYPE string ASSERT $value IN ['pending','retry','ready'];
DEFINE FIELD IF NOT EXISTS writer ON claim_upload_intent TYPE option<string>;
DEFINE FIELD IF NOT EXISTS write_until ON claim_upload_intent TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS next_check ON claim_upload_intent TYPE option<datetime>;
DEFINE INDEX IF NOT EXISTS claims_upload_due ON claim_upload_intent FIELDS state,next_check;
DEFINE INDEX IF NOT EXISTS claims_upload_by_submission ON claim_upload_intent FIELDS submission_id,state;
