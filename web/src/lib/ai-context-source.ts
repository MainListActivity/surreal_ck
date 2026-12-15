import { buildAiContextSnapshot } from "@surreal-ck/shared/ai-context";
import type { GridColumnDef, GridRow, RecordIdString, RecordWriteProposal, RowPatchProposal } from "@surreal-ck/shared/dto";
import { deriveColumns } from "../features/editor/lib/derived-columns";
import {
  EMPTY_FIELD_TEXT,
  formatColumnValue,
  preloadReferenceFields,
  type ReferenceDisplayCache,
} from "../features/editor/lib/field-display";
import type { AiDrawerContextSnapshot } from "./ai-drawer";
import type { EditorSnapshot, SheetMeta, WorkbookMeta } from "./editor-store";
import { aiZh, type AiMessages } from "./i18n/ai.zh";

/** 构建抽屉快照所需的编辑器选择态切片（editorStore + editorUi 的当前值）。 */
export type DrawerEditorState = {
  workbook: WorkbookMeta | null;
  sheets: SheetMeta[];
  activeSheetId: RecordIdString | null;
  rows: GridRow[];
  visibleColumns: GridColumnDef[];
  selectedRowId: RecordIdString | null;
};

export type DrawerContextInput = {
  workspaceSlug: string | null | undefined;
  routeScreen: string;
  /** 仅 editor 路由下消费；其他路由传入也会被忽略，防止陈旧编辑器状态泄入快照。 */
  editor?: DrawerEditorState | null;
};

/**
 * 把「当前路由 + 编辑器选择态」映射成发往 `/api/chat` 的上下文快照。
 * 每次发消息时调用，永远基于当下状态构建——不缓存，因此不会发送陈旧快照。
 */
export function buildDrawerContextSnapshot(input: DrawerContextInput): AiDrawerContextSnapshot {
  const editor = input.routeScreen === "editor" ? input.editor ?? null : null;
  const sheetMeta = editor ? editor.sheets.find((s) => s.id === editor.activeSheetId) ?? null : null;

  const snapshot = buildAiContextSnapshot({
    route: {
      screen: input.routeScreen,
      workbookId: editor?.workbook?.id,
      sheetId: sheetMeta?.id,
    },
    workbook: editor?.workbook ?? null,
    sheet: sheetMeta ? { id: sheetMeta.id, label: sheetMeta.label, tableName: sheetMeta.tableName } : null,
    selectedRowId: editor?.selectedRowId ?? null,
    rows: editor?.rows,
    visibleColumns: editor?.visibleColumns,
  });

  return { ...snapshot, workspaceSlug: input.workspaceSlug ?? undefined };
}

type DrawerLabelEditorState = Pick<EditorSnapshot, "activeSheetId" | "columns" | "rows" | "sheets">;
type DrawerRowTarget = { sheetId?: RecordIdString; recordId?: RecordIdString };

function readableLabel(value: string | null | undefined): string | null {
  const label = value?.trim();
  // 历史数据表名称和标题字段可能直接使用内部标识。
  return label && !/\b(?:ent_[a-z0-9_]+|(?:sheet|workbook|app_user):\S+)/i.test(label) ? label : null;
}

function findLoadedRow(editor: DrawerLabelEditorState, { sheetId, recordId }: DrawerRowTarget): GridRow | undefined {
  if (!sheetId || sheetId !== editor.activeSheetId || !recordId) return undefined;
  return editor.rows.find((row) => row.id === recordId);
}

function buildLoadedRowTitle(
  editor: DrawerLabelEditorState,
  target: DrawerRowTarget,
  cache: Pick<ReferenceDisplayCache, "get">,
): string | null {
  const row = findLoadedRow(editor, target);
  if (!row) return null;
  const { title } = deriveColumns(editor.columns);
  if (!title) return null;

  const value = row.values[title.key];
  if (title.fieldType !== "reference" && !["string", "number", "boolean", "bigint"].includes(typeof value)) {
    return null;
  }
  const label = readableLabel(formatColumnValue(value, title, cache, { resolvedReferencesOnly: true }));
  return label === EMPTY_FIELD_TEXT || label === row.id ? null : label;
}

export function preloadDrawerRowTitles(
  editor: DrawerLabelEditorState,
  targets: readonly DrawerRowTarget[],
  cache: Pick<ReferenceDisplayCache, "ensure">,
): void {
  const { title } = deriveColumns(editor.columns);
  if (title?.fieldType !== "reference") return;
  const rows = targets.flatMap((target) => {
    const row = findLoadedRow(editor, target);
    return row ? [row] : [];
  });
  preloadReferenceFields(rows, [title], cache);
}

export function buildDrawerHeaderContextHint(
  snapshot: AiDrawerContextSnapshot,
  editor: DrawerLabelEditorState,
  cache: Pick<ReferenceDisplayCache, "get">,
  copy: AiMessages = aiZh,
): string {
  const workbookName = readableLabel(snapshot.workbook?.name);
  if (snapshot.route.screen !== "editor" || !snapshot.sheet) {
    const hint = readableLabel(snapshot.contextHint);
    const standardHint = (Object.keys(aiZh.routeHint) as (keyof AiMessages["routeHint"])[])
      .find((key) => aiZh.routeHint[key] === hint);
    return standardHint ? copy.routeHint[standardHint] : hint ?? workbookName ?? copy.currentPage;
  }

  const sheetLabel = readableLabel(snapshot.sheet.label) ?? copy.currentTable;
  if (!snapshot.selectedRow) return workbookName ? `${workbookName} / ${sheetLabel}` : sheetLabel;

  const title = buildLoadedRowTitle(editor, { sheetId: snapshot.sheet.id, recordId: snapshot.selectedRow.id }, cache);
  return `${sheetLabel} / ${title ?? copy.selectedRecord}`;
}

export function buildProposalFieldLabels(
  proposal: Pick<RowPatchProposal | RecordWriteProposal, "sheetId">,
  editor: DrawerLabelEditorState,
  copy: AiMessages = aiZh,
): ReadonlyMap<string, string> {
  // 同一个导入列键可能出现在多张表。必须使用提案目标表，不能错拿当前选中表。
  const columns = proposal.sheetId === editor.activeSheetId ? editor.columns
    : editor.sheets.find((sheet) => sheet.id === proposal.sheetId)?.columns ?? [];
  const labels = columns.map((column) => readableLabel(column.label));
  const counts = new Map<string, number>();
  for (const name of labels) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  const names = new Map<string, string>();
  columns.forEach((column, i) => {
    const name = labels[i];
    if (!name) return;
    names.set(column.key, counts.get(name) !== 1 ? name + " · " + copy.proposalColumn(i + 1) : name);
  });
  return names;
}

export function buildProposalTargetLabel(
  proposal: RowPatchProposal | RecordWriteProposal,
  editor: DrawerLabelEditorState,
  cache: Pick<ReferenceDisplayCache, "get">,
  copy: AiMessages = aiZh,
): string {
  const sheetLabel = readableLabel(editor.sheets.find((sheet) => sheet.id === proposal.sheetId)?.label);
  if (proposal.type === "record-write-proposal" && proposal.operation === "create") {
    return sheetLabel ?? copy.currentTable;
  }

  const title = buildLoadedRowTitle(editor, proposal, cache) ?? copy.targetRecord;
  return sheetLabel ? `${sheetLabel} · ${title}` : title;
}
