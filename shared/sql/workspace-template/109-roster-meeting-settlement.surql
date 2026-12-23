-- An additive display projection. Settlement authority and receipts live in
-- the control plane, never in this field or in a browser-provided value.
DEFINE FIELD IF NOT EXISTS settlement_pending ON TABLE roster_meeting TYPE option<bool>
  PERMISSIONS FOR select FULL FOR create, update NONE;
