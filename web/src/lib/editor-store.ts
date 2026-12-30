import { editorRuntime } from "./i18n/editor-runtime";
import type { LegacyCreditorPresence } from "./legacy-creditor-presence";
import {
  coerceGridFieldValue,
  storedColumnToDTO,
  validateGridFieldValue,
  type StoredGridFieldDef,
} from "@surreal-ck/shared/field-schema";
import type {
  FilterClause,
  GridColumnDef,
  GridRow,
  RecordWriteProposal,
  RecordIdString,
  SortClause,
  ViewParams,
} from "@surreal-ck/shared/dto";
import { recordIdentityEquals, toRecordId } from "./record-id";
import type { CalendarFormatPreview } from "./date-format-preview";
import type { SurrealConn } from "./surreal";
import { currentLocale } from "./i18n/locale";
import { issueFromRuntime, issueFromWriteCause, writeIssueText, type WriteIssue, type WriteSurface } from "./write-issue";
import {
  openDataTableRuntime,
  type DataTableRuntime,
  type DataTableRuntimeSnapshot,
  type DataTableRuntimeError,
  type FieldRemovalPlan,
  type ImportCsvRowsInput,
  type ImportCsvRowsResult,
  type RecordCellConflict,
  type RecordUpdatePatch,
} from "./data-table-runtime";
import { isDraftRowId, recordDrafts } from "./record-drafts";
import type { RowDraftPersistence } from "./workbook-record-draft-session";
import type { QuotaFailureViewer } from "@surreal-ck/shared/native-quota";

export type TableViewRow = GridRow & { rowNumber: number };

export type TableViewCardRenderers = {
  title: GridColumnDef | null;
  secondary: GridColumnDef | null;
  status: GridColumnDef | null;
  amount: GridColumnDef | null;
  date: GridColumnDef | null;
};

export type SaveRowPatch = {
  id?: RecordIdString;
  values: Record<string, unknown>;
  baseValues?: Record<string, unknown>;
};

export type CellSaveConflict = RecordCellConflict & {
  fieldLabel: string;
};

export type TableViewActions = {
  selectRow: (id: RecordIdString | null) => void;
  openRecord: (id: RecordIdString) => void;
  saveRows: (patches: SaveRowPatch[]) => Promise<boolean>;
  saveFromSource: (source: Array<Record<string, unknown>>) => Promise<boolean>;
  deleteRows: (ids: Array<RecordIdString | string>) => Promise<boolean>;
  insertBlankRows: (
    targetRowId: RecordIdString | string | null,
    count: number,
    position: "above" | "below" | "end",
  ) => RecordIdString[];
  duplicateRowAsDraft: (sourceRowId: RecordIdString | string) => boolean;
};

export type TableViewAdapter = {
  visibleRows: TableViewRow[];
  visibleColumns: GridColumnDef[];
  renderers: TableViewCardRenderers;
  actions: TableViewActions;
  getColumn: (key: string | null | undefined) => GridColumnDef | null;
  coerceValue: (column: GridColumnDef, value: unknown) => unknown;
  validateValue: (column: GridColumnDef, value: unknown) => string | null;
  emptyValues: (columns?: GridColumnDef[]) => Record<string, unknown>;
};

/** 一个 sheet 的展示元数据；切 sheet 时整体替换。 */
export type SheetMeta = {
  id: RecordIdString;
  label: string;
  tableName: string;
  /** 模板内稳定数据表 key；空白/旧工作簿没有。 */
  templateSheetKey?: string;
  columns: GridColumnDef[];
};

/** 当前工作簿的展示元数据；AI 上下文快照与 Topbar 共用。 */
export type WorkbookMeta = {
  id: RecordIdString;
  name: string;
  /** 创建该工作簿的模板引用；空白工作簿没有。 */
  templateRef?: RecordIdString;
};

export type EditorState = {
  loading: boolean;
  saving: boolean;
  error: string | null;
  confirmedNoSheets: boolean;
  saveError: string | null;
  saveIssue: WriteIssue | null;
  saveReadback: boolean;
  saveConflict: CellSaveConflict | null;
  workbookId: RecordIdString | null;
  workbook: WorkbookMeta | null;
  activeSheetId: RecordIdString | null;
  sheets: SheetMeta[];
  columns: GridColumnDef[];
  rows: GridRow[];
  viewParams: ViewParams;
  /** 按 sheetId 分桶，持久业务记录与待填齐草稿保持分开。 */
  draftsBySheet: Record<string, GridRow[]>;
  draftPersistenceFailed: boolean;
};

/** `.svelte.ts` 镜像进 runes 的快照；不含派生视图（由 runes 层调 buildTableViewAdapter）。 */
export type EditorSnapshot = {
  loading: boolean;
  saving: boolean;
  error: string | null;
  confirmedNoSheets: boolean;
  saveError: string | null;
  saveIssue: WriteIssue | null;
  saveReadback: boolean;
  saveConflict: CellSaveConflict | null;
  workbook: WorkbookMeta | null;
  activeSheetId: RecordIdString | null;
  sheets: SheetMeta[];
  columns: GridColumnDef[];
  rows: GridRow[];
  viewParams: ViewParams;
  draftsBySheet: Record<string, GridRow[]>;
  draftPersistenceFailed?: boolean;
};

export type EditorDeps = {
  getConn: () => SurrealConn;
  /** 镜像进 runes，使组件响应式更新。纯逻辑层不依赖它。 */
  onChange?: (snapshot: EditorSnapshot) => void;
  /** UI 选择 / 打开记录的副作用；默认 no-op，避免与 UI 层耦合。 */
  selectRow?: (id: RecordIdString | null) => void;
  openRecord?: (id: RecordIdString) => void;
  /** 仅控制 quota error 的客户安全裁剪；授权仍由数据库执行。 */
  getQuotaFailureViewer?: () => QuotaFailureViewer;
  rowDraftPersistence?: RowDraftPersistence;
};

const EMPTY_VIEW_PARAMS: ViewParams = {
  filters: [],
  filterMode: "and",
  sorts: [],
  hiddenFields: [],
  groupBy: null,
};
export function createEditorStore(deps: EditorDeps) {
  const state: EditorState = {
    loading: false,
    saving: false,
    error: null,
    confirmedNoSheets: false,
    saveError: null,
    saveIssue: null,
    saveReadback: false,
    saveConflict: null,
    workbookId: null,
    workbook: null,
    activeSheetId: null,
    sheets: [],
    columns: [],
    rows: [],
    viewParams: { ...EMPTY_VIEW_PARAMS },
    draftsBySheet: {},
    draftPersistenceFailed: false,
  };

  let runtime: DataTableRuntime | null = null;
  const pendingCreatesBySheet = new Map<string, Map<string, string>>();
  let rowDraftScope: { namespace: string; workbookId: string } | null = null;

  function persistRowDrafts(): void {
    if (!deps.rowDraftPersistence) return;
    const namespace = deps.rowDraftPersistence.namespace();
    if (!rowDraftScope || rowDraftScope.namespace !== namespace) {
      state.draftPersistenceFailed = recordDrafts.count(state.draftsBySheet) > 0;
      return;
    }
    state.draftPersistenceFailed = !deps.rowDraftPersistence.save(
      rowDraftScope.namespace, rowDraftScope.workbookId, state.sheets,
      { draftsBySheet: state.draftsBySheet, pendingCreatesBySheet },
    );
  }
  const legacyWatchers = new Map<(value: LegacyCreditorPresence) => void, () => void>();

  function bindLegacyWatchers() {
    for (const [listener, unwatch] of legacyWatchers) {
      unwatch();
      listener(null);
      legacyWatchers.set(listener, runtime?.watchLegacyCreditorPresence(listener) ?? (() => {}));
    }
  }

  function watchLegacyCreditorPresence(listener: (value: LegacyCreditorPresence) => void): () => void {
    listener(null);
    legacyWatchers.set(listener, runtime?.watchLegacyCreditorPresence(listener) ?? (() => {}));
    return () => {
      legacyWatchers.get(listener)?.();
      legacyWatchers.delete(listener);
    };
  }

  let pendingConflictPatch: RecordUpdatePatch | null = null;
  let loadGeneration = 0;
  let pendingWorkbookRead: AbortController | null = null;

  function emit(): void {
    deps.onChange?.({
      loading: state.loading,
      saving: state.saving,
      error: state.error,
      confirmedNoSheets: state.confirmedNoSheets,
      saveError: state.saveError,
      saveIssue: state.saveIssue,
      saveReadback: state.saveReadback,
      saveConflict: state.saveConflict,
      workbook: state.workbook,
      activeSheetId: state.activeSheetId,
      sheets: state.sheets,
      columns: state.columns,
      rows: state.rows,
      viewParams: state.viewParams,
      draftsBySheet: state.draftsBySheet,
      draftPersistenceFailed: state.draftPersistenceFailed,
    });
  }

  function clearSaveFailure(): void {
    state.saveError = null;
    state.saveIssue = null;
    state.saveReadback = false;
  }

  function failSave(issue: WriteIssue, detail?: string): void {
    state.saveIssue = issue;
    state.saveError = detail ?? writeIssueText(issue, currentLocale.current);
  }

  function failRuntime(failure: DataTableRuntimeError, surface: WriteSurface = "data"): void {
    // Preserve field/conflict detail in the dedicated editor; the topbar only uses the fixed issue.
    const issue = issueFromRuntime(failure, surface);
    failSave(issue, issue.code === "structure-denied" ? undefined : failure.message);
  }

  function blockAddField(lapsed = false): void {
    failSave({ code: lapsed ? "add-field-lapsed" : "add-field-denied" });
    emit();
  }

  /** 把 state.rows 中持久化部分写回 bucket（不动 drafts），保持 rows 与 bucket 一致。 */
  function syncDraftBucket(): void {
    state.draftsBySheet = recordDrafts.syncBucket(state.activeSheetId, state.rows, state.draftsBySheet);
    if (recordDrafts.count(state.draftsBySheet) || state.draftPersistenceFailed) persistRowDrafts();
  }

  function applyRuntimeSnapshot(snapshot: DataTableRuntimeSnapshot): void {
    if (snapshot.dataTableId !== state.activeSheetId) return;
    state.columns = snapshot.columns;
    state.viewParams = snapshot.query;
    state.rows = recordDrafts.rowsWithDrafts(snapshot.dataTableId, snapshot.records, state.draftsBySheet);
    state.sheets = state.sheets.map((sheet) => sheet.id === snapshot.dataTableId
      ? { ...sheet, label: snapshot.label, columns: snapshot.columns }
      : sheet);
    // loading 只表示「这次打开/切换尚未拿到首屏」：loadWorkbook 进入时置 true，
    // 这里只在终态解除。后台 refresh 不得把它从 false 翻回 true，否则
    // EditorScreen 的 loading 分支会卸载 GridView，正在输入的单元格编辑器会被销毁。
    if (snapshot.status === "ready" || snapshot.status === "error") state.loading = false;
    state.error = snapshot.error?.message ?? null;
    emit();
  }

  /** 读 workbook 下所有 sheet，挑选 active sheet，派生 columns 并加载行 + 订阅 LIVE。 */
  async function loadWorkbook(workbookId: string, sheetId?: string): Promise<void> {
    const generation = ++loadGeneration;
    pendingWorkbookRead?.abort();
    const attempt = new AbortController();
    pendingWorkbookRead = attempt;
    const namespace = deps.rowDraftPersistence?.namespace() ?? null;
    const switchingWorkbook = !recordIdentityEquals(state.workbookId, workbookId)
      || (deps.rowDraftPersistence && (rowDraftScope?.namespace ?? null) !== namespace);
    if (switchingWorkbook) {
      state.draftsBySheet = {};
      state.draftPersistenceFailed = false;
      pendingCreatesBySheet.clear();
      rowDraftScope = null;
    }
    if (switchingWorkbook || (sheetId && !recordIdentityEquals(sheetId, state.activeSheetId))) clearSaveFailure();
    state.saveConflict = null;
    pendingConflictPatch = null;
    const previousRuntime = runtime;
    runtime = null;
    state.saving = false;
    bindLegacyWatchers();
    if (previousRuntime) await previousRuntime.close();
    if (generation !== loadGeneration) return;
    state.loading = true;
    state.error = null;
    state.confirmedNoSheets = false;
    state.workbookId = workbookId as RecordIdString;
    emit();
    try {
      const conn = deps.getConn();
      const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(20_000)]);
      const [sheets, workbook] = await Promise.all([
        fetchSheets(conn, workbookId, signal),
        fetchWorkbookMeta(conn, workbookId, signal),
      ]);
      if (generation !== loadGeneration) return;
      state.workbook = workbook;
      if (!sheets.length) {
        state.confirmedNoSheets = true;
        state.sheets = [];
        state.activeSheetId = null;
        state.columns = [];
        state.rows = [];
        state.error = editorRuntime().noSheets;
        return;
      }
      state.sheets = sheets;
      if (switchingWorkbook && namespace && deps.rowDraftPersistence?.namespace() === namespace) {
        // Use the validated, authenticated workspace and the currently read
        // workbook sheets. Never bind restored rows to an earlier scope.
        rowDraftScope = { namespace, workbookId: workbook.id };
        const restored = deps.rowDraftPersistence.load(namespace, workbook.id, sheets);
        state.draftsBySheet = restored.draftsBySheet;
        for (const [id, pending] of restored.pendingCreatesBySheet) pendingCreatesBySheet.set(id, pending);
      }
      const active = sheets.find((s) => recordIdentityEquals(s.id, sheetId)) ?? sheets[0];
      state.activeSheetId = active.id;
      let pendingCreateIds = pendingCreatesBySheet.get(active.id);
      if (!pendingCreateIds) { pendingCreateIds = new Map(); pendingCreatesBySheet.set(active.id, pendingCreateIds); }
      const opened = await openDataTableRuntime({
        conn: deps.getConn(),
        workbookId,
        dataTableId: active.id,
        query: state.viewParams,
        quotaViewer: deps.getQuotaFailureViewer?.(),
        pendingCreateIds,
        ...(deps.rowDraftPersistence ? { persistDraftCreateIntent: () => {
          if (generation === loadGeneration) persistRowDrafts();
        } } : {}),
        onChange: snapshot => { if (generation === loadGeneration) applyRuntimeSnapshot(snapshot); },
      });
      if (generation !== loadGeneration) {
        await opened.close();
        return;
      }
      runtime = opened;
      bindLegacyWatchers();
      applyRuntimeSnapshot(opened.snapshot);
    } catch (err) {
      // The other ordinary metadata read must not outlive this failed attempt.
      attempt.abort();
      if (generation === loadGeneration) state.error = String(err);
    } finally {
      if (pendingWorkbookRead === attempt) pendingWorkbookRead = null;
      if (generation === loadGeneration) { state.loading = false; emit(); }
    }
  }

  /** 仅重查当前 sheet 的行，不动 sheet/columns/viewParams 结构。 */
  async function reloadRows(): Promise<void> {
    const current = runtime;
    if (!current || !state.activeSheetId) return;
    syncDraftBucket();
    state.error = null;
    emit();
    try {
      await current.refresh();
      if (current === runtime) applyRuntimeSnapshot(current.snapshot);
    } catch (err) {
      if (current === runtime) { state.error = String(err); emit(); }
    }
  }

  async function retryWorkbookRead(workbookId: string, sheetId?: string): Promise<void> {
    if (state.loading || !state.error || state.confirmedNoSheets) return;
    if (runtime && recordIdentityEquals(state.workbookId, workbookId)
      && (!sheetId || recordIdentityEquals(state.activeSheetId, sheetId))) {
      await reloadRows();
    } else {
      await loadWorkbook(workbookId, sheetId);
    }
  }

  async function switchSheet(sheetId: string): Promise<void> {
    if (!state.workbookId) return;
    syncDraftBucket();
    state.viewParams = { ...EMPTY_VIEW_PARAMS };
    await loadWorkbook(state.workbookId, sheetId);
  }

  async function renameWorkbook(name: string): Promise<boolean> {
    const nextName = name.trim();
    if (!nextName) {
      failSave({ code: "schema" }, editorRuntime().workbookRequired);
      emit();
      return false;
    }
    if (!state.workbook) return false;
    if (state.workbook.name === nextName) return true;

    const generation = loadGeneration;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      await deps.getConn().updateRecord(state.workbook.id, { name: nextName });
      if (generation !== loadGeneration) return false;
      state.workbook = { ...state.workbook, name: nextName };
      return true;
    } catch (err) {
      if (generation === loadGeneration) failSave(issueFromWriteCause(err, "structure", deps.getQuotaFailureViewer?.()));
      return false;
    } finally {
      if (generation === loadGeneration) {
        state.saving = false;
        emit();
      }
    }
  }

  async function renameSheet(sheetId: string, label: string): Promise<boolean> {
    const nextLabel = label.trim();
    if (!nextLabel) {
      failSave({ code: "schema" }, editorRuntime().tableRequired);
      emit();
      return false;
    }
    const target = state.sheets.find((sheet) => sheet.id === sheetId);
    if (!target) return false;
    if (target.label === nextLabel) return true;

    const generation = loadGeneration;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      await deps.getConn().updateRecord(sheetId, { label: nextLabel });
      if (generation !== loadGeneration) return false;
      state.sheets = state.sheets.map((sheet) =>
        sheet.id === sheetId ? { ...sheet, label: nextLabel } : sheet,
      );
      return true;
    } catch (err) {
      if (generation === loadGeneration) failSave(issueFromWriteCause(err, "structure", deps.getQuotaFailureViewer?.()));
      return false;
    } finally {
      if (generation === loadGeneration) {
        state.saving = false;
        emit();
      }
    }
  }

  async function setFilters(
    filters: FilterClause[],
    filterMode: "and" | "or" = state.viewParams.filterMode ?? "and",
  ): Promise<void> {
    state.viewParams = { ...state.viewParams, filters, filterMode };
    if (runtime) await runtime.setQuery(state.viewParams);
  }

  async function setSorts(sorts: SortClause[]): Promise<void> {
    state.viewParams = { ...state.viewParams, sorts };
    if (runtime) await runtime.setQuery(state.viewParams);
  }

  function setHiddenFields(hiddenFields: string[]): void {
    state.viewParams = { ...state.viewParams, hiddenFields };
    emit();
  }

  function setGroupBy(groupBy: string | null): void {
    state.viewParams = { ...state.viewParams, groupBy };
    emit();
  }

  /** 写持久化行（更新真实行 / 新建持久化行）；不接受 draft id。 */
  async function saveRows(
    rawPatches: SaveRowPatch[],
  ): Promise<boolean> {
    const current = runtime;
    if (!current) return false;
    const persisted = rawPatches.filter((patch): patch is SaveRowPatch & { id: RecordIdString } => !!patch.id);
    const creates = rawPatches.filter((patch) => !patch.id);
    state.saving = true;
    clearSaveFailure();
    state.saveConflict = null;
    pendingConflictPatch = null;
    emit();
    try {
      return await current.bulk(rawPatches.length, async () => {
        if (persisted.length) {
          const result = await current.updateRecords(persisted);
          if (runtime !== current) return false;
          if (!result.ok) {
            failRuntime(result.error);
            if (result.error.conflict) {
              const conflict = result.error.conflict;
              const sourcePatch = persisted.find((patch) => patch.id === conflict.recordId);
              pendingConflictPatch = sourcePatch
                ? {
                    id: sourcePatch.id,
                    values: { ...sourcePatch.values },
                    ...(sourcePatch.baseValues ? { baseValues: { ...sourcePatch.baseValues } } : {}),
                  }
                : null;
              state.saveConflict = {
                ...conflict,
                fieldLabel: state.columns.find((column) => column.key === conflict.fieldKey)?.label ?? conflict.fieldKey,
              };
            }
            return false;
          }
          if (result.reconciled) state.saveReadback = true;
        }
        for (const create of creates) {
          const result = await current.promoteDraft(create.values);
          if (runtime !== current) return false;
          if (result.status !== "promoted") {
            if (result.status === "failed") failRuntime(result.error);
            else failSave({ code: "schema" }, editorRuntime().invalidRecord);
            return false;
          }
          if (result.reconciled) state.saveReadback = true;
        }
        if (runtime === current) applyRuntimeSnapshot(current.snapshot);
        return true;
      });
    } catch (err) {
      if (runtime === current) failSave(issueFromWriteCause(err, "data", deps.getQuotaFailureViewer?.()));
      return false;
    } finally {
      if (runtime === current) {
        state.saving = false;
        emit();
      }
    }
  }

  /** 冲突提示里的「用我的值覆盖」以用户看到的当前值为新锚点；第三人抢先写入会再次冲突。 */
  async function overwriteSaveConflict(): Promise<boolean> {
    const patch = pendingConflictPatch;
    const conflict = state.saveConflict;
    if (!conflict || !patch) return false;
    state.saveConflict = null;
    pendingConflictPatch = null;
    return await saveRows([{
      ...patch,
      baseValues: { ...(patch.baseValues ?? {}), [conflict.fieldKey]: conflict.currentValue },
    }]);
  }

  /** 冲突提示里的「保留当前值」：放弃本次提交并重查权威行，确保网格内编辑值被撤回。 */
  async function keepSaveConflict(): Promise<void> {
    state.saveConflict = null;
    state.saveError = null;
    pendingConflictPatch = null;
    if (state.saveIssue?.code === "cell-conflict") clearSaveFailure();
    await reloadRows();
  }

  async function importCsvRows(input: ImportCsvRowsInput): Promise<ImportCsvRowsResult> {
    const current = runtime;
    if (!current) {
      return {
        importedCount: 0,
        rejected: input.rows.map((sourceCells, index) => ({
          rowNumber: input.rowNumbers?.[index] ?? index + 2,
          field: editorRuntime().wholeRecord,
          reason: editorRuntime().notOpen,
          sourceCells: [...sourceCells],
        })),
      };
    }
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await current.importCsvRows(input);
      if (runtime !== current) return result;
      if (result.writeIssue) failSave(result.writeIssue);
      else if (result.rejected.length) failSave({ code: "schema" });
      applyRuntimeSnapshot(current.snapshot);
      return result;
    } catch (cause) {
      if (runtime === current) failSave(issueFromWriteCause(cause, "data", deps.getQuotaFailureViewer?.()));
      throw cause;
    } finally {
      if (runtime === current) {
        state.saving = false;
        emit();
      }
    }
  }

  /**
   * 提案 values 的 key 可能是模型照抄的列 label 而非存储 key（恢复出的旧卡仍可能如此）。
   * 存储 key 始终优先；只有唯一 label 才能归一。归一后的目标键若发生碰撞，
   * 在调用数据库前拒绝整次写入，避免静默覆盖或丢值。
   */
  function remapProposalValuesToFieldKeys(
    values: Record<string, unknown>,
  ): { ok: true; values: Record<string, unknown> } | { ok: false; message: string } {
    const fieldKeys = new Set(state.columns.map((column) => column.key));
    const labelToKeys = new Map<string, string[]>();
    for (const column of state.columns) {
      if (!column.label || column.label === column.key) continue;
      const keys = labelToKeys.get(column.label) ?? [];
      keys.push(column.key);
      labelToKeys.set(column.label, keys);
    }

    const next: Record<string, unknown> = {};
    let changed = false;
    const sourcesByTarget = new Map<string, string>();
    for (const [field, value] of Object.entries(values)) {
      let key = field;
      if (!fieldKeys.has(field)) {
        const matches = labelToKeys.get(field);
        if (matches?.length === 1) key = matches[0];
        else if (matches && matches.length > 1) {
          return { ok: false, message: editorRuntime().ambiguousLabel(field) };
        }
      }
      const previousSource = sourcesByTarget.get(key);
      if (previousSource !== undefined) {
        return { ok: false, message: editorRuntime().conflictingFields(previousSource, field) };
      }
      if (key !== field) changed = true;
      sourcesByTarget.set(key, field);
      next[key] = value;
    }
    return { ok: true, values: changed ? next : values };
  }

  /** AI 提案与手工编辑共用活动数据表运行时，不再根据物理表名另开写入路径。 */
  async function writeRecordPatch(
    sheetId: string,
    recordId: RecordIdString,
    values: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (sheetId !== state.activeSheetId || !runtime) {
      return { ok: false, message: editorRuntime().proposalTable };
    }
    const mapped = remapProposalValuesToFieldKeys(values);
    if (!mapped.ok) return mapped;
    const ok = await saveRows([{ id: recordId, values: mapped.values }]);
    return ok ? { ok: true } : { ok: false, message: state.saveError ?? editorRuntime().recordFailed };
  }

  /** AI 跨记录提案：确认后才通过活动数据表运行时 create/update。 */
  async function writeRecordProposal(
    proposal: RecordWriteProposal,
    values: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (proposal.sheetId !== state.activeSheetId || !runtime) {
      return { ok: false, message: editorRuntime().proposalTable };
    }
    if (proposal.operation === "update" && !proposal.recordId) {
      return { ok: false, message: editorRuntime().noTarget };
    }
    const mapped = remapProposalValuesToFieldKeys(values);
    if (!mapped.ok) return mapped;
    const ok = await saveRows([
      proposal.operation === "update"
        ? { id: proposal.recordId, values: mapped.values }
        : { values: mapped.values },
    ]);
    return ok ? { ok: true } : { ok: false, message: state.saveError ?? editorRuntime().recordFailed };
  }

  /** 删行：draft 本地丢弃，持久化行走 deleteRows（DELETE by RecordId）。 */
  async function deleteRows(ids: Array<RecordIdString | string>): Promise<boolean> {
    if (!state.activeSheetId || !ids.length) return false;
    const drafts = ids.filter((id) => isDraftRowId(id));
    const persisted = ids.filter((id) => !isDraftRowId(id)) as RecordIdString[];

    if (drafts.length) {
      const next = recordDrafts.discardIds(state.activeSheetId, state.rows, state.draftsBySheet, drafts);
      state.rows = next.rows;
      state.draftsBySheet = next.draftsBySheet;
      const pending = pendingCreatesBySheet.get(state.activeSheetId);
      for (const id of drafts) pending?.delete(id);
      persistRowDrafts();
      emit();
    }

    if (!persisted.length) return true;

    const current = runtime;
    if (!current) return false;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await current.deleteRecords(persisted);
      if (current !== runtime) return false;
      if (!result.ok) {
        failRuntime(result.error);
        return false;
      }
      const removed = new Set<string>(persisted);
      state.rows = state.rows.filter((row) => !removed.has(row.id));
      return true;
    } catch (err) {
      if (current === runtime) failSave(issueFromWriteCause(err, "data", deps.getQuotaFailureViewer?.()));
      return false;
    } finally {
      if (current === runtime) { state.saving = false; emit(); }
    }
  }

  function insertBlankRows(
    targetRowId: RecordIdString | string | null,
    count: number,
    position: "above" | "below" | "end",
  ): RecordIdString[] {
    const next = recordDrafts.insert(
      state.activeSheetId,
      state.rows,
      state.draftsBySheet,
      state.columns,
      targetRowId,
      count,
      position,
    );
    if (!next) return [];
    state.rows = next.rows;
    state.draftsBySheet = next.draftsBySheet;
    persistRowDrafts();
    emit();
    return next.insertedIds ?? [];
  }

  function duplicateRowAsDraft(sourceRowId: RecordIdString | string): boolean {
    const next = recordDrafts.duplicate(
      state.activeSheetId,
      state.rows,
      state.draftsBySheet,
      state.columns,
      sourceRowId,
    );
    if (!next) return false;
    state.rows = next.rows;
    state.draftsBySheet = next.draftsBySheet;
    persistRowDrafts();
    emit();
    return true;
  }

  /** 合并 draft 新值并尝试晋升：校验通过 → createRecord 写库换真实 id；否则只更新内存 draft。 */
  async function commitDraftEdit(
    draftId: string,
    values: Record<string, unknown>,
  ): Promise<{ promoted: boolean; newId?: RecordIdString }> {
    const active = runtime;
    const sheetId = state.activeSheetId;
    if (!active || !sheetId) return { promoted: false };
    const merged = recordDrafts.merge(sheetId, state.rows, state.draftsBySheet, draftId, values);
    if (!merged) return { promoted: false };
    state.rows = merged.rows;
    state.draftsBySheet = merged.draftsBySheet;
    persistRowDrafts();
    emit();

    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await active.promoteDraft(values, draftId);
      if (runtime !== active || state.activeSheetId !== sheetId) return { promoted: false };
      if (result.status === "incomplete") return { promoted: false };
      if (result.status === "failed") {
        failRuntime(result.error);
        return { promoted: false };
      }
      if (result.reconciled) state.saveReadback = true;
      const promotedRow = result.record;
      const next = recordDrafts.promote(sheetId, state.rows, state.draftsBySheet, draftId, promotedRow);
      state.rows = next.rows;
      state.draftsBySheet = next.draftsBySheet;
      return { promoted: true, newId: promotedRow.id };
    } catch (err) {
      if (active === runtime) failSave(issueFromWriteCause(err, "data", deps.getQuotaFailureViewer?.()));
      return { promoted: false };
    } finally {
      if (active === runtime) { state.saving = false; persistRowDrafts(); emit(); }
    }
  }

  /**
   * 接收 grid 全量 source（含 draft + persisted），diff 出变更行并分流：
   * persisted → saveRows；draft → commitDraftEdit（达标晋升 / 否则只更新内存）。
   * 返回值仅表示「持久化是否有错」；draft 校验未通过不算失败。
   */
  async function saveFromSource(source: Array<Record<string, unknown>>): Promise<boolean> {
    const active = runtime;
    const sheetId = state.activeSheetId;
    if (!active || !sheetId || !state.columns.length) return false;
    const { persistedPatches, draftEdits } = recordDrafts.diffSource(source, state.rows, state.columns);
    const sameSheet = () => active === runtime && sheetId === state.activeSheetId;
    try {
      return await active.bulk(persistedPatches.length + draftEdits.length, async () => {
        if (!sameSheet()) return false;
        const saved = !persistedPatches.length || await saveRows(persistedPatches);
        let failure = saved ? null : state.saveError;
        let issue = saved ? null : state.saveIssue;
        let savedRows = saved ? persistedPatches.length : (issue?.savedRows ?? 0);
        let reconciled = state.saveReadback;
        for (const edit of draftEdits) {
          if (!sameSheet()) return false;
          if (issue?.code === "unconfirmed" || issue?.code === "workbook-archived") {
            // Keep each remaining pasted draft's values in the existing bucket,
            // but do not send new writes after a lifecycle refusal/unknown.
            const remaining = recordDrafts.merge(sheetId, state.rows, state.draftsBySheet, edit.draftId, edit.values);
            if (remaining) { state.rows = remaining.rows; state.draftsBySheet = remaining.draftsBySheet; persistRowDrafts(); }
            continue;
          }
          const promoted = await commitDraftEdit(edit.draftId, edit.values);
          if (promoted.promoted) savedRows++;
          reconciled ||= state.saveReadback;
          if (state.saveError && (!failure || state.saveIssue?.code === "unconfirmed" || state.saveIssue?.code === "workbook-archived")) {
            failure = state.saveError;
            issue = state.saveIssue;
          }
        }
        if (!sameSheet()) return false;
        if (failure) {
          const base = issue ?? { code: "unknown" as const };
          failSave(savedRows ? { ...base, savedRows } : base, savedRows ? undefined : failure);
          emit();
        } else if (reconciled) {
          state.saveReadback = true;
          emit();
        }
        return saved && !failure;
      });
    } catch (cause) {
      if (sameSheet()) {
        failSave(issueFromWriteCause(cause, "data", deps.getQuotaFailureViewer?.()));
        emit();
      }
      return false;
    }
  }

  /**
   * 整体更新当前 sheet 的字段集合（编辑/删除/重排统一走这里）：
   * DDL diff + column_defs 原子持久化交给当前 DataTableRuntime，成功后同步内存
   * columns / sheets 元数据，并把已删列从行 values 中裁剪掉。
   */
  async function updateFields(columns: GridColumnDef[]): Promise<boolean> {
    const current = runtime;
    if (!current || !state.activeSheetId) return false;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await current.updateFields(columns);
      if (current !== runtime) return false;
      if (!result.ok) {
        failRuntime(result.error, "structure");
        return false;
      }
      state.columns = result.value;
      state.sheets = state.sheets.map((s) => (s.id === state.activeSheetId ? { ...s, columns: result.value } : s));
      const kept = new Set(result.value.map((c) => c.key));
      state.draftsBySheet = Object.fromEntries(Object.entries(state.draftsBySheet).map(([id, drafts]) => [
        id,
        drafts.map((draft) => ({
          ...draft,
          values: Object.fromEntries(Object.entries(draft.values).filter(([key]) => kept.has(key))),
        })),
      ]));
      applyRuntimeSnapshot(current.snapshot);
      if (recordDrafts.count(state.draftsBySheet) || state.draftPersistenceFailed) persistRowDrafts();
      return true;
    } catch (err) {
      if (current === runtime) failSave(issueFromWriteCause(err, "structure", deps.getQuotaFailureViewer?.()));
      return false;
    } finally {
      if (current === runtime) { state.saving = false; emit(); }
    }
  }

  function newField(): GridColumnDef {
    const existingKeys = new Set(state.columns.map((col) => col.key));
    const existingLabels = new Set(state.columns.map((col) => col.label));
    let i = state.columns.length + 1;
    let key = `field_${i}`;
    while (existingKeys.has(key)) {
      i += 1;
      key = `field_${i}`;
    }
    let labelIndex = state.columns.length + 1;
    let label = editorRuntime().defaultField(labelIndex);
    while (existingLabels.has(label)) {
      labelIndex += 1;
      label = editorRuntime().defaultField(labelIndex);
    }
    return { key, label, fieldType: "text", required: false };
  }

  async function addField(column = newField()): Promise<boolean> {
    return updateFields([...state.columns, column]);
  }

  async function removeFieldByKey(key: string): Promise<boolean> {
    const plan = await planFieldRemoval(key);
    if (!plan) return false;
    if (plan.blockers.length) {
      failSave({ code: "field-in-use" }, editorRuntime().usedBy(plan.blockers.map((item) => item.label).join(editorRuntime().listSeparator)));
      emit();
      return false;
    }
    if (plan.affectedRecordCount > 0) {
      failSave({ code: "confirm-removal" }, editorRuntime().confirmDeletion(plan.affectedRecordCount));
      emit();
      return false;
    }
    return confirmFieldRemoval(plan.token);
  }

  async function planCalendarFormat(key: string, format: string): Promise<CalendarFormatPreview | null> {
    const active = runtime;
    if (!active) return null;
    clearSaveFailure();
    const result = await active.planCalendarFormat(key, format);
    if (runtime !== active) return null;
    if (!result.ok) { failRuntime(result.error, "structure"); emit(); return null; }
    return result.value;
  }

  function clearCalendarFormatPreview(): void {
    runtime?.clearCalendarFormatPreview();
  }

  async function confirmCalendarFormat(token: string): Promise<boolean> {
    const active = runtime;
    if (!active || !state.activeSheetId) return false;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await active.confirmCalendarFormat(token);
      if (runtime !== active) return false;
      if (!result.ok) { failRuntime(result.error, "structure"); return false; }
      applyRuntimeSnapshot(active.snapshot);
      return true;
    } finally {
      if (active === runtime) { state.saving = false; emit(); }
    }
  }

  async function planFieldRemoval(key: string): Promise<FieldRemovalPlan | null> {
    const current = runtime;
    if (!current) return null;
    const result = await current.planFieldRemoval(key);
    if (current !== runtime) return null;
    if (!result.ok) {
      failRuntime(result.error, "structure");
      emit();
      return null;
    }
    return result.value;
  }

  async function confirmFieldRemoval(token: string): Promise<boolean> {
    const current = runtime;
    if (!current || !state.activeSheetId) return false;
    state.saving = true;
    clearSaveFailure();
    emit();
    try {
      const result = await current.confirmFieldRemoval(token);
      if (current !== runtime) return false;
      if (!result.ok) {
        failRuntime(result.error, "structure");
        return false;
      }
      const kept = new Set(result.value.map((column) => column.key));
      state.draftsBySheet = Object.fromEntries(Object.entries(state.draftsBySheet).map(([id, drafts]) => [
        id,
        drafts.map((draft) => ({
          ...draft,
          values: Object.fromEntries(Object.entries(draft.values).filter(([key]) => kept.has(key))),
        })),
      ]));
      applyRuntimeSnapshot(current.snapshot);
      if (recordDrafts.count(state.draftsBySheet) || state.draftPersistenceFailed) persistRowDrafts();
      return true;
    } finally {
      if (current === runtime) { state.saving = false; emit(); }
    }
  }

  /** 按给定 key 顺序重排列；忽略未知 key，缺失的列维持原顺序追加；同序短路不发请求。 */
  async function reorderFields(orderedKeys: string[]): Promise<boolean> {
    const byKey = new Map(state.columns.map((col) => [col.key, col]));
    const next: GridColumnDef[] = [];
    const seen = new Set<string>();
    for (const key of orderedKeys) {
      const col = byKey.get(key);
      if (!col || seen.has(key)) continue;
      next.push(col);
      seen.add(key);
    }
    for (const col of state.columns) {
      if (!seen.has(col.key)) next.push(col);
    }
    if (next.length !== state.columns.length) return false;
    if (next.every((col, idx) => col.key === state.columns[idx].key)) return true;
    return updateFields(next);
  }

  /** 切 workspace / 离开工作簿：丢弃 drafts、退订 LIVE、状态归零。 */
  function reset(retirePending = false): void {
    loadGeneration += 1;
    pendingWorkbookRead?.abort();
    pendingWorkbookRead = null;
    const previousRuntime = runtime;
    runtime = null;
    bindLegacyWatchers();
    void previousRuntime?.close(retirePending ? { retirePending: true } : undefined);
    state.saving = false;
    state.workbookId = null;
    state.workbook = null;
    state.activeSheetId = null;
    state.sheets = [];
    state.columns = [];
    state.rows = [];
    state.error = null;
    state.confirmedNoSheets = false;
    clearSaveFailure();
    state.saveConflict = null;
    pendingConflictPatch = null;
    state.viewParams = { ...EMPTY_VIEW_PARAMS };
    // Leaving the view clears only memory. The same authenticated tab can
    // restore its workbook-specific rows; explicit sign-out handles removal.
    state.draftsBySheet = {};
    state.draftPersistenceFailed = false;
    pendingCreatesBySheet.clear();
    rowDraftScope = null;
    emit();
  }

  function getVisibleColumns(): GridColumnDef[] {
    const hidden = new Set(state.viewParams.hiddenFields ?? []);
    return state.columns.filter((col) => !hidden.has(col.key));
  }

  function getVisibleRows(): TableViewRow[] {
    return state.rows.map((row, index) => ({ ...row, rowNumber: index + 1 }));
  }

  function getColumn(key: string | null | undefined): GridColumnDef | null {
    if (!key) return null;
    return state.columns.find((col) => col.key === key) ?? null;
  }

  function emptyValues(columns: GridColumnDef[] = state.columns): Record<string, unknown> {
    return Object.fromEntries(columns.map((col) => [col.key, col.fieldType === "checkbox" ? false : null]));
  }

  function tableViewAdapter(): TableViewAdapter {
    const visibleColumns = getVisibleColumns();
    return {
      visibleRows: getVisibleRows(),
      visibleColumns,
      renderers: deriveRenderers(visibleColumns),
      actions: {
        selectRow: (id) => deps.selectRow?.(id),
        openRecord: (id) => deps.openRecord?.(id),
        saveRows,
        saveFromSource,
        deleteRows,
        insertBlankRows,
        duplicateRowAsDraft,
      },
      getColumn,
      coerceValue: (column, value) => coerceGridFieldValue(value, column),
      validateValue: (column, value) => validateGridFieldValue(value, column)[0] ?? null,
      emptyValues,
    };
  }

  return {
    get loading() { return state.loading; },
    get saving() { return state.saving; },
    get error() { return state.error; },
    get confirmedNoSheets() { return state.confirmedNoSheets; },
    get saveError() { return state.saveError; },
    get saveIssue() { return state.saveIssue; },
    get saveConflict() { return state.saveConflict; },
    get workbook() { return state.workbook; },
    get activeSheetId() { return state.activeSheetId; },
    get sheets() { return state.sheets; },
    get columns() { return state.columns; },
    get rows() { return state.rows; },
    get viewParams(): ViewParams { return state.viewParams; },
    get visibleColumns(): GridColumnDef[] { return getVisibleColumns(); },
    get tableViewAdapter(): TableViewAdapter { return tableViewAdapter(); },
    get pendingDraftCount(): number { return recordDrafts.count(state.draftsBySheet); },
    blockAddField,
    loadWorkbook,
    retryWorkbookRead,
    reloadRows,
    watchLegacyCreditorPresence,
    switchSheet,
    renameWorkbook,
    renameSheet,
    setFilters,
    setSorts,
    setHiddenFields,
    setGroupBy,
    saveRows,
    overwriteSaveConflict,
    keepSaveConflict,
    importCsvRows,
    writeRecordPatch,
    writeRecordProposal,
    saveFromSource,
    deleteRows,
    insertBlankRows,
    duplicateRowAsDraft,
    commitDraftEdit,
    updateFields,
    newField,
    addField,
    removeFieldByKey,
    planCalendarFormat,
    confirmCalendarFormat,
    clearCalendarFormatPreview,
    planFieldRemoval,
    confirmFieldRemoval,
    reorderFields,
    reset,
  };
}

/** 读 workbook 下所有 sheet 记录，按 table_name + column_defs 派生展示元数据。 */
async function fetchSheets(conn: SurrealConn, workbookId: string, signal?: AbortSignal): Promise<SheetMeta[]> {
  // workbook 是 record 字段，与 string 比较永远不相等——绑定时包成 RecordId。
  const records = await conn.query<Record<string, unknown>>(
    "SELECT * FROM sheet WHERE workbook = $wb ORDER BY created_at ASC",
    { wb: toRecordId(workbookId) }, { signal },
  );
  return records.map((rec) => ({
    id: String(rec.id) as RecordIdString,
    label: typeof rec.label === "string" ? rec.label : "",
    tableName: String(rec.table_name),
    ...(typeof rec.template_sheet_key === "string" ? { templateSheetKey: rec.template_sheet_key } : {}),
    columns: ((rec.column_defs as StoredGridFieldDef[] | undefined) ?? []).map(storedColumnToDTO),
  }));
}

/** 读 workbook 展示名和模板引用；读不到时保留可用的 RecordId 展示名。 */
async function fetchWorkbookMeta(conn: SurrealConn, workbookId: string, signal?: AbortSignal): Promise<WorkbookMeta> {
  const records = await conn.query<{ name?: unknown; template?: unknown }>(
    "SELECT name, template FROM $wb",
    { wb: toRecordId(workbookId) }, { signal },
  );
  const record = records[0];
  return {
    id: workbookId as RecordIdString,
    name: typeof record?.name === "string" && record.name.trim() ? record.name : workbookId,
    ...(record?.template != null ? { templateRef: String(record.template) as RecordIdString } : {}),
  };
}

/** 隐藏字段过滤后的可见列。供 runes 层从快照派生用。 */
export function visibleColumnsFrom(columns: GridColumnDef[], hiddenFields: string[] | undefined): GridColumnDef[] {
  const hidden = new Set(hiddenFields ?? []);
  return columns.filter((col) => !hidden.has(col.key));
}

/** 给行加上 1-based rowNumber。供 runes 层从快照派生用。 */
export function visibleRowsFrom(rows: GridRow[]): TableViewRow[] {
  return rows.map((row, index) => ({ ...row, rowNumber: index + 1 }));
}

export { deriveRenderers };

function deriveRenderers(columns: GridColumnDef[]): TableViewCardRenderers {
  return {
    title: columns[0] ?? null,
    secondary: columns[1] ?? null,
    status:
      columns.find((col) => /status|状态/i.test(col.key) || /状态/.test(col.label)) ??
      columns.find((col) => col.options?.length) ??
      null,
    amount: columns.find((col) => col.fieldType === "number" || col.fieldType === "decimal") ?? null,
    date: columns.find((col) => col.fieldType === "date") ?? null,
  };
}
