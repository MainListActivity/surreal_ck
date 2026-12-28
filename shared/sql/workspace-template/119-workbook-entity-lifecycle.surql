-- 119: extend activity classification and carry the existing workbook lifecycle
-- into normal entity write events. Existing rows and activity history are unchanged.
-- The unique sheet.table_name index resolves the binding. No shared workbook
-- record is updated or locked by a normal entity event.
DEFINE FUNCTION IF NOT EXISTS fn::workbook_entity_guard_enabled() -> bool {
  RETURN true;
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::workbook_entity_binding_state($table: string) -> string {
  -- Resolve the actual linked record and its minimal state in the same
  -- indexed projection. An absent sheet and an absent workbook stay
  -- distinguishable from a valid archived workbook; no metadata is written.
  LET $owners = SELECT VALUE (SELECT id, lifecycle FROM ONLY $parent.workbook)
    FROM sheet WHERE table_name = $table LIMIT 1;
  IF array::len($owners) = 0 OR $owners[0] = NONE { RETURN "unbound"; };
  RETURN IF $owners[0].lifecycle = "trash" { "trash" } ELSE { "active" };
} PERMISSIONS NONE;

DEFINE FUNCTION OVERWRITE fn::workbook_entity_write_unbound($table: string) -> bool {
  LET $state = fn::workbook_entity_binding_state($table);
  IF $state = "trash" AND fn::workbook_entity_guard_enabled() {
    THROW "workbook:trash-read-only";
  };
  RETURN $state = "unbound";
} PERMISSIONS NONE;

-- Preserve all previously valid verbs; only new events use the finer categories.
DEFINE FIELD OVERWRITE verb ON TABLE activity_event TYPE string
  ASSERT $value INSIDE [
    "workbook.create", "workbook.rename", "workbook.delete",
    "workbook.trash", "workbook.restore", "workbook.delete_permanent",
    "sheet.create", "sheet.delete",
    "dashboard.create", "dashboard.delete",
    "field.define", "field.remove",
    "record.write", "record.create", "record.update", "record.delete",
    "ai.write", "resource.save"
  ];
DEFINE FIELD IF NOT EXISTS workbook_binding_unresolved ON TABLE activity_event TYPE option<bool>
  PERMISSIONS FOR select FULL FOR create, update NONE;

DEFINE EVENT OVERWRITE workbook_activity ON TABLE workbook
  WHEN $event = "CREATE" OR $event = "DELETE" OR ($event = "UPDATE" AND (
    $before.name != $after.name OR ($before.lifecycle ?? "active") != ($after.lifecycle ?? "active")
  ))
  THEN {
    LET $verb = IF $event = "CREATE" { "workbook.create" }
      ELSE IF $event = "DELETE" { "workbook.delete_permanent" }
      ELSE IF ($before.lifecycle ?? "active") != ($after.lifecycle ?? "active") {
        IF $after.lifecycle = "trash" { "workbook.trash" } ELSE { "workbook.restore" }
      } ELSE { "workbook.rename" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT {
      verb: $verb, target_kind: "workbook", target_name: $rec.name, target: $rec.id,
    };
  };

-- Retain the existing 115 source and change-history semantics for the standard
-- roster and ledger, including visibility and old append-only records.
DEFINE EVENT OVERWRITE record_activity ON TABLE creditor_roster
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    LET $unbound = fn::workbook_entity_write_unbound("creditor_roster");
    CREATE activity_event CONTENT {
      verb: IF $event = "CREATE" { "record.create" } ELSE IF $event = "UPDATE" { "record.update" } ELSE { "record.delete" },
      workbook_binding_unresolved: IF $unbound { true } ELSE { NONE },
      target_kind: "record", target_name: "债权人名册", target: $rec.id,
      change_kind: string::lowercase($event),
      change_source: IF $event = "DELETE" { NONE } ELSE { $after.change_source },
      changes: IF $event = "CREATE" { NONE } ELSE { fn::claims_record_changes($before, $after) },
    };
  };
DEFINE EVENT OVERWRITE record_activity ON TABLE enterprise_ledger
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    LET $unbound = fn::workbook_entity_write_unbound("enterprise_ledger");
    CREATE activity_event CONTENT {
      verb: IF $event = "CREATE" { "record.create" } ELSE IF $event = "UPDATE" { "record.update" } ELSE { "record.delete" },
      workbook_binding_unresolved: IF $unbound { true } ELSE { NONE },
      target_kind: "record", target_name: "企业账面", target: $rec.id,
      change_kind: string::lowercase($event),
      change_source: IF $event = "DELETE" { NONE } ELSE { $after.change_source },
      changes: IF $event = "CREATE" { NONE } ELSE { fn::claims_record_changes($before, $after) },
    };
  };
