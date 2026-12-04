DEFINE TABLE IF NOT EXISTS privacy_request SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS kind ON privacy_request TYPE string
  ASSERT $value INSIDE ["access", "correction", "deletion", "export", "appeal"];
DEFINE FIELD IF NOT EXISTS jurisdiction ON privacy_request TYPE string
  ASSERT $value INSIDE ["eea-uk", "oregon", "other", "unknown"];
DEFINE FIELD IF NOT EXISTS original_request ON privacy_request TYPE option<record<privacy_request>>
  ASSERT IF $this.kind = "appeal" THEN $value != NONE AND $value.decision = "denied" AND $value.kind != "appeal"
    ELSE $value = NONE END;
DEFINE FIELD IF NOT EXISTS received_at ON privacy_request TYPE datetime READONLY
  ASSERT $value <= time::now();
DEFINE FIELD IF NOT EXISTS due_at ON privacy_request TYPE datetime
  VALUE IF $this.jurisdiction INSIDE ["eea-uk", "unknown"] THEN $this.received_at + 28d
    ELSE $this.received_at + 45d END;
DEFINE FIELD IF NOT EXISTS responded_at ON privacy_request TYPE option<datetime>
  ASSERT $value = NONE OR ($value >= $this.received_at AND $value <= time::now());
DEFINE FIELD IF NOT EXISTS decision ON privacy_request TYPE option<string>
  ASSERT $value = NONE OR $value INSIDE ["fulfilled", "denied", "referred"];
DEFINE INDEX IF NOT EXISTS privacy_request_response_due ON privacy_request COLUMNS responded_at, due_at;
