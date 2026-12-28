-- Read-only workspace preflight, for a schema-118 database using the
-- aa0353d1438c engine. Reference definitions are the exact serialized
-- official schema-118 events read from that isolated engine. Do not
-- reinterpret a different serialization as a confirmed custom definition.
LET $version = SELECT VALUE version FROM ONLY schema_version:current;
LET $physical = object::keys((INFO FOR DB).tables);
LET $bindings = SELECT VALUE table_name FROM sheet;
LET $fixed_workbook = (INFO FOR TABLE workbook).events.workbook_activity;
LET $fixed_roster = (INFO FOR TABLE creditor_roster).events.record_activity;
LET $fixed_ledger = (INFO FOR TABLE enterprise_ledger).events.record_activity;
LET $valid = count(SELECT id FROM sheet WHERE table_name INSIDE $physical
  AND IF workbook = NONE { false } ELSE { record::exists(workbook) });
LET $archived = count(SELECT id FROM sheet WHERE table_name INSIDE $physical
  AND IF workbook = NONE { false } ELSE { record::exists(workbook) AND workbook.lifecycle = "trash" });
RETURN {
  schema_version: $version,
  registered_sheets: array::len($bindings),
  missing_physical: count(SELECT id FROM sheet WHERE table_name NOTINSIDE $physical),
  missing_workbook: count(SELECT id FROM sheet WHERE table_name INSIDE $physical
    AND IF workbook = NONE { true } ELSE { !record::exists(workbook) }),
  valid_bindings: $valid,
  archived_bindings: $archived,
  static_unbound_tables:
    (IF "creditor_roster" INSIDE $physical AND count(SELECT id FROM sheet WHERE table_name = "creditor_roster"
      AND IF workbook = NONE { false } ELSE { record::exists(workbook) }) = 0 { 1 } ELSE { 0 })
    + (IF "enterprise_ledger" INSIDE $physical AND count(SELECT id FROM sheet WHERE table_name = "enterprise_ledger"
      AND IF workbook = NONE { false } ELSE { record::exists(workbook) }) = 0 { 1 } ELSE { 0 }),
  fixed_event_status: {
    workbook: IF $fixed_workbook = NONE { "missing" } ELSE IF $fixed_workbook = "DEFINE EVENT workbook_activity ON workbook WHEN $event = 'CREATE' OR $event = 'UPDATE' OR $event = 'DELETE' THEN { LET $verb = (IF $event = 'CREATE' { 'workbook.create' } ELSE IF $event = 'DELETE' { 'workbook.delete' } ELSE { 'workbook.rename' }); LET $rec = (IF $event = 'DELETE' { $before } ELSE { $after }); CREATE activity_event CONTENT { verb: $verb, target_kind: 'workbook', target_name: $rec.name, target: $rec.id }; }" { "match" } ELSE { "different" },
    roster: IF $fixed_roster = NONE { "missing" } ELSE IF $fixed_roster = "DEFINE EVENT record_activity ON creditor_roster WHEN $event = 'CREATE' OR $event = 'UPDATE' OR $event = 'DELETE' THEN { LET $rec = (IF $event = 'DELETE' { $before } ELSE { $after }); CREATE activity_event CONTENT { verb: (IF $event = 'DELETE' { 'record.delete' } ELSE { 'record.write' }), target_kind: 'record', target_name: '债权人名册', target: $rec.id, change_kind: string::lowercase($event), change_source: (IF $event = 'DELETE' { NONE } ELSE { $after.change_source }), changes: (IF $event = 'CREATE' { NONE } ELSE { fn::claims_record_changes($before, $after) }) }; }" { "match" } ELSE { "different" },
    ledger: IF $fixed_ledger = NONE { "missing" } ELSE IF $fixed_ledger = "DEFINE EVENT record_activity ON enterprise_ledger WHEN $event = 'CREATE' OR $event = 'UPDATE' OR $event = 'DELETE' THEN { LET $rec = (IF $event = 'DELETE' { $before } ELSE { $after }); CREATE activity_event CONTENT { verb: (IF $event = 'DELETE' { 'record.delete' } ELSE { 'record.write' }), target_kind: 'record', target_name: '企业账面', target: $rec.id, change_kind: string::lowercase($event), change_source: (IF $event = 'DELETE' { NONE } ELSE { $after.change_source }), changes: (IF $event = 'CREATE' { NONE } ELSE { fn::claims_record_changes($before, $after) }) }; }" { "match" } ELSE { "different" }
  }
};
