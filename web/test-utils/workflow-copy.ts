import { readFileSync, readdirSync } from "node:fs";
import { parse } from "svelte/compiler";
import ts from "typescript";

const root = new URL("../src/", import.meta.url);
const scope =
  /^(?:features\/(?:editor|meeting|dashboard|observer)\/|screens\/Editor|components\/(?:WorkspaceLanguagePicker|AiDrawer|Research|Dashboard|JijiAssistant|JijiSupportWidget|Activity|DatePicker|InviteMemberDialog|ReferenceCard|RowPatchCard|OfficeDdlCard|CsvImport|RecordPicker|TemplateCheckRulesDialog|XlsxImportDialog)|lib\/(?:ai-|research-|meeting|dashboard|editor-|data-table|data-check|csv-import|reference-|activity-|record-drafts|xlsx-|import-batch|template-check|template-sheet|workbooks|workbook-home|workbook-data|finding-|members-data|invite-member|workbook-csv-export|spreadsheet-import-limits|resource-record-associations|workbook-templates|session-draft))/u;
export function workflowFiles() {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(
      (file) =>
        scope.test(file) &&
        /\.(ts|svelte)$/u.test(file) &&
        !/(?:\.(?:test|spec|fixture|d)\.ts|\/fixtures?\/)/u.test(file),
    )
    .sort();
}

export function scanWorkflow(file: string, source = readFileSync(new URL(file, root), "utf8")) {
  const hits: { file: string; line: number; offset: number; end: number; text: string; kind: string }[] = [];
  function record(text: string, offset: number, end: number, kind: string) {
    const clean = text.trim();
    if (!/[\p{Script=Han}A-Za-z]/u.test(clean)) return;
    hits.push({ file, line: source.slice(0, offset).split("\n").length, offset, end, text: clean, kind });
  }
  function script(start: number, end: number) {
    const tree = ts.createSourceFile(file + ".ts", source.slice(start, end), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && /^(console|logger)\./u.test(node.expression.getText(tree))) return;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const text = ts.isTemplateExpression(node)
          ? node.head.text + node.templateSpans.map((span, i) => "{" + i + "}" + span.literal.text).join("")
          : node.text;
        const ui =
          (ts.isPropertyAssignment(node.parent) &&
            /^(title|label|placeholder|description|hint|message|caption|tooltip)$/u.test(
              node.parent.name.getText(tree),
            )) ||
          (ts.isNewExpression(node.parent) && node.parent.expression.getText(tree) === "Error");
        record(text, start + node.getStart(tree), start + node.end, ui ? "ui" : "script");
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  if (!file.endsWith(".svelte")) script(0, source.length);
  else {
    const ast = parse(source, { modern: true });
    for (const block of [ast.instance, ast.module]) if (block) script(block.content.start, block.content.end);
    function visit(node: unknown, kind = "text"): void {
      if (Array.isArray(node)) {
        node.forEach((n) => visit(n, kind));
        return;
      }
      if (!node || typeof node !== "object") return;
      const f = node as Record<string, unknown>;
      if (f.type === "Attribute") {
        if (
          !/^(closeLabel|ariaLabel|aria-label|aria-description|aria-valuetext|title|placeholder|alt|label|description|hint|caption|emptyText|emptyLabel|buttonLabel|tooltip|message|prompt|text)$/u.test(
            String(f.name),
          )
        )
          return;
        kind = "attribute";
      }
      if (f.type === "Text") record(String(f.data), Number(f.start), Number(f.end), kind);
      if (f.type === "Literal" && typeof f.value === "string")
        record(f.value, Number(f.start), Number(f.end), kind === "attribute" ? kind : "expression");
      if (f.type === "TemplateElement" && f.value && typeof f.value === "object" && "cooked" in f.value)
        record(String(f.value.cooked), Number(f.start), Number(f.end), kind === "attribute" ? kind : "expression");
      for (const [key, value] of Object.entries(f))
        if (!["metadata", "loc", "comments"].includes(key)) {
          const input = f.type === "BinaryExpression" || key === "test" || key === "arguments";
          visit(value, input ? "expression" : kind);
        }
    }
    visit(ast.fragment);
  }
  return hits;
}

// Data formats, status comparisons and protocol literals are never translated.
const data = new Map<string, RegExp>([
  ["features/editor/lib/form-session-draft.svelte.ts", /^form-sheet-\{0\}-\{1\}fields$/u],
  ["features/editor/lib/grid-session-draft.ts", /^grid-\{0\}-\{1\}-\{2\}$/u],
  ["features/meeting/GuestMeetingScreen.svelte", /^not supported$/u],
  ["features/meeting/MeetingScreen.svelte", /^unsupported$/u],
  ["lib/dashboard-query.ts", /^label$/u],
  ["lib/meeting-presence-draft.ts", /^\{0\}-meeting-\{1\}$/u],
  ["lib/meeting/availability.ts", /^timeout$/u],
  ["lib/template-sheet-import.ts", /^(是|否|有|无)$/u],
  ["lib/data-check-runtime.ts", /^必填$/u],
  ["lib/meeting/roster-archive.ts", /^(表决权数额|text)$/u],
  ["lib/ai-drawer.ts", /^Unexpected chat run$/u],
  ["features/dashboard/widgets/PieWidget.svelte", /^label$/u],
  ["components/InviteMemberDialog.svelte", /^name@example\.com$/u],
]);

export function workflowViolations(file: string, source?: string) {
  return scanWorkflow(file, source).filter(({ text, kind }) => {
    if (data.get(file)?.test(text)) return false;
    if (/\p{Script=Han}/u.test(text)) return true;
    if (kind === "ui" || kind === "attribute" || kind === "text")
      return !/^(z|px|resource:\.\.\.|user:\.\.\.|field_key|YYYY-MM-DD HH:mm:ss)$/u.test(text);
    if (
      /^(?:Enter|Escape|Home|End|Arrow(?:Left|Right|Up|Down)|Page(?:Up|Down)|Bearer \{0\}|Asia\/Shanghai|Accept-Language|Content-Type|\w+Widget|\w+Error|not supported)$/u.test(
        text,
      )
    )
      return false;
    if (
      /^(?:revogr-edit |class CkCapture |@page|(?:SELECT|CREATE|DELETE|UPDATE|INSERT|RETURN|LET|WHERE|FROM|DEFINE|RELATE|UPSERT)\b)/u.test(
        text,
      )
    )
      return false;
    return /^[A-Z][a-z]|[a-z] [a-z]/u.test(text);
  });
}
