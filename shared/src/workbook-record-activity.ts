import { escapeIdent } from "surrealdb";
import { isSafeSheetTableName } from "./resource-quota";

/** DDL for the generated activity event of an ordinary entity table. */
export function buildWorkbookRecordActivity(tableName: string): string {
  if (!isSafeSheetTableName(tableName)) throw new Error("invalid entity table name");
  return `DEFINE EVENT OVERWRITE record_activity ON TABLE ${escapeIdent(tableName)}
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $unbound = fn::workbook_entity_write_unbound("${tableName}");
    LET $verb = IF $event = "CREATE" { "record.create" } ELSE IF $event = "UPDATE" { "record.update" } ELSE { "record.delete" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id, workbook_binding_unresolved: IF $unbound { true } ELSE { NONE } };
  };`;
}

function legacyRecordActivity(tableName: string): string {
  return `DEFINE EVENT OVERWRITE record_activity ON TABLE ${escapeIdent(tableName)}
  WHEN $event = "CREATE" OR $event = "UPDATE" OR $event = "DELETE"
  THEN {
    LET $verb = IF $event = "DELETE" { "record.delete" } ELSE { "record.write" };
    LET $rec = IF $event = "DELETE" { $before } ELSE { $after };
    CREATE activity_event CONTENT { verb: $verb, target_kind: "record", target: $rec.id };
  };`;
}

// Only recognize the exact checked-in generated event. INFO FOR TABLE's
// serialization can vary quoting, redundant outer IF parentheses, whitespace,
// keyword case and object field ordering. Normalize only those features; a
// custom condition, statement, expression or field is not a generated event.
function canonicalEvent(sql: string): string | undefined {
  const tokenPattern = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_$][A-Za-z0-9_$]*|\S/gu;
  const tokens = [...sql.matchAll(tokenPattern)].map(([token]) => {
    if (token.startsWith('"') || token.startsWith("'")) {
      // Generated event literals never need escape sequences. An unfamiliar
      // escaping representation is conservatively treated as a custom event.
      return token.includes("\\") ? token : JSON.stringify(token.slice(1, -1));
    }
    return ["DEFINE", "EVENT", "OVERWRITE", "ON", "TABLE", "WHEN", "OR", "THEN", "LET", "IF", "ELSE", "CREATE", "CONTENT", "NONE"].includes(token.toUpperCase())
      ? token.toUpperCase() : token;
  });
  if (tokens[0] !== "DEFINE" || tokens[1] !== "EVENT") return;
  if (tokens[2] === "OVERWRITE") tokens.splice(2, 1);
  if (tokens[3] === "ON" && tokens[4] === "TABLE") tokens.splice(4, 1);
  // Remove only an outer balanced grouping around an IF expression or the
  // whole WHEN predicate, never grouping inside comparisons or functions.
  const closing = (start: number, open: string, close: string): number => {
    let depth = 0;
    for (let i = start; i < tokens.length; i++) {
      if (tokens[i] === open) depth++;
      if (tokens[i] === close && --depth === 0) return i;
    }
    return -1;
  };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "(") continue;
    const end = closing(i, "(", ")");
    if (end < 0) return;
    if (tokens[i + 1] === "IF" || (tokens[i - 1] === "WHEN" && tokens[end + 1] === "THEN")) {
      tokens.splice(end, 1);
      tokens.splice(i, 1);
      i--;
    }
  }
  const create = tokens.findIndex((token, index) => token === "CREATE" && tokens[index + 1] === "activity_event" && tokens[index + 2] === "CONTENT" && tokens[index + 3] === "{");
  if (create < 0) return;
  const start = create + 3;
  const end = closing(start, "{", "}");
  if (end < 0) return;
  const fields: string[][] = [];
  let field: string[] = [], braces = 0, parentheses = 0, brackets = 0;
  for (const token of tokens.slice(start + 1, end)) {
    if (token === "," && braces === 0 && parentheses === 0 && brackets === 0) {
      if (field.length === 0) return;
      fields.push(field); field = []; continue;
    }
    if (token === "{") braces++;
    if (token === "}") braces--;
    if (token === "(") parentheses++;
    if (token === ")") parentheses--;
    if (token === "[") brackets++;
    if (token === "]") brackets--;
    field.push(token);
  }
  if (field.length) fields.push(field);
  if (fields.some(item => item[1] !== ":") || new Set(fields.map(item => item[0])).size !== fields.length) return;
  fields.sort((a, b) => a[0].localeCompare(b[0]));
  tokens.splice(start + 1, end - start - 1, ...fields.flatMap((item, index) => index ? [",", ...item] : item));
  if (tokens.at(-1) === ";") tokens.pop();
  return JSON.stringify(tokens);
}

export type WorkbookActivityDefinition = "legacy" | "current" | "custom" | "missing";

/** Exactly the same serialization normalization used by the migration. */
export function classifyWorkbookActivityDefinition(
  definition: string | undefined,
  legacy: string,
  current: string,
): WorkbookActivityDefinition {
  if (definition === undefined) return "missing";
  const actual = canonicalEvent(definition);
  if (actual === undefined) return "custom";
  if (actual === canonicalEvent(current)) return "current";
  if (actual === canonicalEvent(legacy)) return "legacy";
  return "custom";
}

export function classifyGeneratedWorkbookRecordActivity(
  tableName: string, definition: string | undefined,
): WorkbookActivityDefinition {
  if (!isSafeSheetTableName(tableName)) return "custom";
  return classifyWorkbookActivityDefinition(definition, legacyRecordActivity(tableName), buildWorkbookRecordActivity(tableName));
}

export function isGeneratedWorkbookRecordActivity(tableName: string, definition: string): boolean {
  const kind = classifyGeneratedWorkbookRecordActivity(tableName, definition);
  return kind === "legacy" || kind === "current";
}
