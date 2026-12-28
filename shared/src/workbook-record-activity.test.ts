import { expect, test } from "bun:test";
import { buildWorkbookRecordActivity, classifyGeneratedWorkbookRecordActivity, isGeneratedWorkbookRecordActivity } from "./workbook-record-activity";

test("ordinary generated activity retains all row actions and one lifecycle lookup", () => {
  const event = buildWorkbookRecordActivity("ent_example_main");
  expect(event).toContain('fn::workbook_entity_write_unbound("ent_example_main")');
  expect(event.match(/fn::workbook_entity_write_unbound/g)).toHaveLength(1);
  for (const verb of ["record.create", "record.update", "record.delete"]) expect(event).toContain(`"${verb}"`);
  expect(event).toContain("workbook_binding_unresolved: IF $unbound { true } ELSE { NONE }");
  expect(isGeneratedWorkbookRecordActivity("ent_example_main", event)).toBe(true);
  expect(() => buildWorkbookRecordActivity("invalid name")).toThrow("invalid entity table name");
});

test("generated-event recognition preserves custom definitions", () => {
  const legacy = `DEFINE EVENT record_activity ON ent_example_main
WHEN ($event = 'CREATE' OR $event = 'UPDATE' OR $event = 'DELETE') THEN {
  LET $verb = (IF $event = 'DELETE' { 'record.delete' } ELSE { 'record.write' });
  LET $rec = (IF $event = 'DELETE' { $before } ELSE { $after });
  CREATE activity_event CONTENT { target: $rec.id, target_kind: 'record', verb: $verb };
}`;

  expect(isGeneratedWorkbookRecordActivity("ent_example_main", legacy)).toBe(true);
  expect(classifyGeneratedWorkbookRecordActivity("ent_example_main", legacy)).toBe("legacy");
  expect(classifyGeneratedWorkbookRecordActivity("ent_example_main", buildWorkbookRecordActivity("ent_example_main"))).toBe("current");
  expect(classifyGeneratedWorkbookRecordActivity("ent_example_main", undefined)).toBe("missing");
  expect(classifyGeneratedWorkbookRecordActivity("ent_example_main", legacy.replace("'record.write'", "'resource.save'"))).toBe("custom");
  expect(classifyGeneratedWorkbookRecordActivity("invalid name", undefined)).toBe("custom");
  expect(isGeneratedWorkbookRecordActivity("ent_example_main", legacy.replace("'record.write'", "'resource.save'"))).toBe(false);
  expect(isGeneratedWorkbookRecordActivity("ent_example_main", legacy.replace("target_kind: 'record'", "target_kind: 'record', target_name: 'custom'"))).toBe(false);
  expect(isGeneratedWorkbookRecordActivity("another_table", legacy)).toBe(false);
  expect(isGeneratedWorkbookRecordActivity("ent_example_main", legacy.replace("OR $event = 'UPDATE'", ""))).toBe(false);
});
