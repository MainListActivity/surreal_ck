DEFINE TABLE IF NOT EXISTS system_workbook SCHEMAFULL PERMISSIONS NONE;
DEFINE FIELD IF NOT EXISTS verifier ON TABLE system_workbook TYPE option<string>
  ASSERT $value = NONE OR string::matches($value, '^[a-f0-9]{64}$');
INSERT INTO system_workbook { id: system_workbook:origin }
  ON DUPLICATE KEY UPDATE verifier = verifier RETURN NONE;

DEFINE ACCESS OVERWRITE system_workbook ON DATABASE TYPE RECORD
  SIGNUP NONE
  SIGNIN {
    LET $verifier = SELECT VALUE verifier FROM ONLY system_workbook:origin;
    IF $verifier = NONE OR $verifier != crypto::sha256(<string>$proof) {
      THROW 'system-workbook:denied';
    };
    RETURN system_workbook:origin;
  }
  DURATION FOR TOKEN 10m, FOR SESSION 1h;

ALTER TABLE workbook PERMISSIONS
  FOR select WHERE session::ac() NOTINSIDE ['roster_meeting_gateway', 'system_workbook'] AND $auth != NONE
  FOR create WHERE IF session::ac() = 'system_workbook' {
    $auth = system_workbook:origin AND id = workbook:claims_reconciliation AND name = '债权对账'
  } ELSE { session::ac() != 'roster_meeting_gateway' AND $auth.is_admin = true }
  FOR update, delete WHERE session::ac() NOTINSIDE ['roster_meeting_gateway', 'system_workbook'] AND $auth.is_admin = true;

ALTER TABLE sheet PERMISSIONS
  FOR select WHERE session::ac() NOTINSIDE ['roster_meeting_gateway', 'system_workbook'] AND $auth != NONE
  FOR create WHERE IF session::ac() = 'system_workbook' {
    $auth = system_workbook:origin
      AND (table_name IN ['creditor_roster', 'enterprise_ledger'] OR string::matches(table_name, '^mtg_arch_[a-f0-9]{16}$'))
  } ELSE { session::ac() != 'roster_meeting_gateway' AND $auth.is_admin = true }
  FOR update, delete WHERE session::ac() NOTINSIDE ['roster_meeting_gateway', 'system_workbook'] AND $auth.is_admin = true;

DEFINE EVENT OVERWRITE sheet_binding_guard ON TABLE sheet
  WHEN $event IN ['CREATE', 'UPDATE']
    AND ($event = 'CREATE' OR $before.table_name != $after.table_name OR $before.workbook != $after.workbook)
    AND !string::matches($after.table_name, '^ent_[a-z0-9_]{1,59}$')
    AND !(session::ac() = 'system_workbook' AND $auth = system_workbook:origin AND $event = 'CREATE'
      AND ($after.table_name IN ['creditor_roster', 'enterprise_ledger'] OR string::matches($after.table_name, '^mtg_arch_[a-f0-9]{16}$')))
  THEN {
    IF $after.table_name IN ['creditor_roster', 'enterprise_ledger']
      OR string::matches($after.table_name, '^mtg_arch_')
      OR !string::matches($after.table_name, '^[a-z][a-z0-9_]{0,62}$') {
      THROW 'sheet-binding:quota-counted-entity-required';
    };
    LET $rules = (INFO FOR QUOTA ON DATABASE (session::db()) STRUCTURE).policy.rules ?? [];
    IF !array::any($rules, |$rule| {
      RETURN $rule.resource = 'table' AND $rule.limit.kind = 'finite'
        AND (IF $rule.selector.kind = 'exact' { $rule.selector.table = $after.table_name }
          ELSE { string::matches($after.table_name, $rule.selector.pattern) });
    }) {
      THROW 'sheet-binding:quota-counted-entity-required';
    };
  };
