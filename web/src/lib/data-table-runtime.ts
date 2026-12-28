import { isDraftRowId } from "./record-drafts";
import { isWriteOutcomeUnconfirmed, WORKBOOK_WRITE_UNCONFIRMED } from "@surreal-ck/shared/workbook-entity-lifecycle";
import { DateTime } from "surrealdb";
import { editorRuntime } from "./i18n/editor-runtime";
import { nativeNotice, notifyQuota } from "./quota/rejection";
import {
  buildSurrealFieldSchema,
  coerceGridFieldValue,
  gridColumnToStoredDef,
  normalizeGridColumnDef,
  storedColumnToDTO,
  validateGridFieldValue,
  type StoredGridFieldDef,
} from "@surreal-ck/shared/field-schema";
import type {
  GridColumnDef,
  GridRow,
  RecordIdString,
  ViewParams,
} from "@surreal-ck/shared/dto";
import { mapNullsToSurrealNone } from "@surreal-ck/shared/surreal-values";
import { tracksRecordHistory } from "@surreal-ck/shared/workbook-system-specs";
import {
  extractNativeQuotaError,
  mapQuotaFailure,
  type QuotaFailure,
  type QuotaFailureViewer,
} from "@surreal-ck/shared/native-quota";
import {
  buildSelect,
  prepareRecordFields,
  wrapRecordField,
} from "./workbook-data";
import { parseRecordIdentity, recordIdentityEquals, recordValueToString, toRecordId } from "./record-id";
import { quotaExceededMessage } from "./quota/presentation";
import { BULK_WRITE_MIN_ROWS, cancelPendingWriteRetries, isWorkspaceConnectionWriteLocked, withBulkWrites, type LiveMessage, type SurrealConn, type SurrealTransactionWriter } from "./surreal";
import { isImportWriteUnconfirmed } from "./import-write-ack";
import { createWriteReadbackBatch } from "./workspace-write-readback";
import { issueFromRuntime, issueFromWriteCause, missingFieldRejection, writeIssueText, type WriteIssue } from "./write-issue";
import { currentLocale } from "./i18n/locale";
import {
  normalizeTemplateImportRows,
  type TemplateImportMapping,
  type TemplateImportRejectedRow,
} from "./template-sheet-import";
import { calendarFormatPreviewRows, calendarFormatValuesKey, isCalendarFormatChange, onlyCalendarFormatChanged, type CalendarFormatPreview } from "./date-format-preview";
import { importFingerprint } from "./import-batch";
import { createLegacyCreditorPresence, readLegacyCreditorWitness, type LegacyCreditorPresence } from "./legacy-creditor-presence";

const PAGE = { limit: 500, start: 0 } as const;
const SYSTEM_FIELDS = new Set(["id", "workspace", "created_by", "created_at", "updated_at"]);
const REFRESH_DEBOUNCE_MS = 25;
const SAFE_IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;

export type DataTableRuntimeErrorCode =
  | "validation"
  | "permission-denied"
  | "not-found"
  | "conflict"
  | "unavailable"
  | "outcome-unknown"
  | "quota-exceeded"
  | "quota-policy-changed"
  | "quota-unavailable"
  | "closed"
  | "unexpected";

export type RecordCellConflict = {
  recordId: RecordIdString;
  fieldKey: string;
  baseValue: unknown;
  attemptedValue: unknown;
  currentValue: unknown;
  actorName: string | null;
};

export type DataTableRuntimeError = {
  code: DataTableRuntimeErrorCode;
  message: string;
  retryable: boolean;
  fieldErrors?: Record<string, string[]>;
  quotaFailure?: QuotaFailure;
  conflict?: RecordCellConflict;
  writeIssue?: WriteIssue;
};

export type RecordUpdatePatch = {
  id: RecordIdString;
  values: Record<string, unknown>;
  /** 用户开始编辑时的单元格值；缺省用运行时当前行值，用于数据库条件更新。 */
  baseValues?: Record<string, unknown>;
};

export type RuntimeResult<T = void> =
  | { ok: true; value: T; reconciled?: true }
  | { ok: false; error: DataTableRuntimeError };

export type DraftPromotionResult =
  | { status: "incomplete"; fieldErrors: Record<string, string[]> }
  | { status: "promoted"; record: GridRow; reconciled?: true }
  | { status: "failed"; error: DataTableRuntimeError };

export type FieldRemovalPlan = {
  token: string;
  fieldKey: string;
  fieldLabel: string;
  affectedRecordCount: number;
  sampleValues: unknown[];
  transientDependencies: string[];
  blockers: Array<{ kind: "dashboard-view" | "unknown"; id: string; label: string }>;
};

export type DataTableRuntimeStatus =
  | "opening"
  | "ready"
  | "refreshing"
  | "closing"
  | "closed"
  | "error";

export type DataTableRuntimeSnapshot = {
  status: DataTableRuntimeStatus;
  dataTableId: RecordIdString;
  label: string;
  columns: GridColumnDef[];
  records: GridRow[];
  query: ViewParams;
  error: DataTableRuntimeError | null;
};

export type OpenDataTableRuntimeInput = {
  conn: SurrealConn;
  workbookId: string;
  dataTableId: string;
  query: ViewParams;
  onChange?: (snapshot: DataTableRuntimeSnapshot) => void;
  quotaViewer?: QuotaFailureViewer;
  pendingCreateIds?: Map<string, string>;
  /** When a preserved new grid row begins creation, record its ordinary
   * client-owned ID before submitting. Existing non-grid callers are unchanged. */
  persistDraftCreateIntent?: () => void;
};

export type ImportCsvRowsInput = {
  rows: string[][];
  rowNumbers?: number[];
  mappings: TemplateImportMapping[];
  batch?: {
    id: string;
    sheetName: string;
  };
};

export type ImportCsvRowsResult = {
  importedCount: number;
  rejected: TemplateImportRejectedRow[];
  replayedCount?: number;
  outcomeUnknownCount?: number;
  writeIssue?: WriteIssue;
};

export type FullDataTableScanResult = {
  records: GridRow[];
  scannedCount: number;
  stale: boolean;
};

export type RecordFieldRepairPlan = {
  token: string;
  recordId: RecordIdString;
  fieldKey: string;
  fieldLabel: string;
  before: unknown;
  after: unknown;
  beforeFingerprint: string;
};

export type RecordFieldRepairResult = {
  record: GridRow;
  alreadyConfirmed: boolean;
};

type StoredImportBatchRow = {
  status?: "success" | "rejected" | "outcome_unknown";
  target_record?: unknown;
};

type StoredDataTable = {
  id: unknown;
  workbook?: unknown;
  label?: unknown;
  table_name?: unknown;
  column_defs?: StoredGridFieldDef[];
};

type RuntimeMeta = {
  id: RecordIdString;
  label: string;
  tableName: string;
  columns: GridColumnDef[];
};

export type DataTableRuntime = Awaited<ReturnType<typeof openDataTableRuntime>>;

/**
 * 打开一个活动数据表的唯一执行 Module。调用方只提供工作簿 / 数据表标识与查询意图；
 * 真实表名、字段存储形态、记录编解码、LIVE 顺序和 mutation 调度全部留在 Implementation 内。
 */
export async function openDataTableRuntime(input: OpenDataTableRuntimeInput) {
  const { conn } = input;
  const meta = await loadRuntimeMeta(conn, input.workbookId, input.dataTableId);
  const quotaViewer: QuotaFailureViewer =
    input.quotaViewer?.kind === "workspace_admin"
      || input.quotaViewer?.kind === "operator"
      ? input.quotaViewer
      : {
          kind: "participant",
          operated_table: meta.tableName,
        };
  let status: DataTableRuntimeStatus = "opening";
  let columns = meta.columns;
  let records: GridRow[] = [];
  let query = cloneView(input.query);
  let error: DataTableRuntimeError | null = null;
  let unsubscribeLive: (() => void) | null = null;
  let liveBuffer: LiveMessage[] = [];
  let bufferingLive = true;
  let hasSnapshot = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshPromise: Promise<void> | null = null;
  let liveRevision = 0;
  let closePromise: Promise<void> | null = null;
  let retired = false;
  function assertNotRetired() { if (retired) throw new RuntimeRetiredError(); }
  let schemaTail: Promise<unknown> = Promise.resolve();
  const recordTails = new Map<string, Promise<unknown>>();
  // 严格结构表可能没有附带写入的字段；被数据库明确拒绝后，本次打开期间不再附带该字段。
  const omittedFields = new Set<string>();
  const historySource = (source: string): Record<string, unknown> =>
    tracksRecordHistory(meta.tableName) && !omittedFields.has("change_source") ? { change_source: source } : {};
  let calendarFormatPlan: {
    preview: CalendarFormatPreview;
    valuesKey: string;
    schemaKey: string;
  } | null = null;
  const removalPlans = new Map<string, FieldRemovalPlan & { schemaFingerprint: string }>();
  const repairPlans = new Map<string, RecordFieldRepairPlan>();
  const unconfirmedImports = new Set<string>();
  const writeReadback = new AbortController();
  // 查询与实时网格共享同一当前成员连接；只检查本活动名册，不扫描已加载/筛选窗口。
  const legacyPresence = meta.tableName === "creditor_roster" ? createLegacyCreditorPresence(async () => {
    const rows = await conn.query<{ id: unknown }>(
      "SELECT id FROM type::table($tb) WHERE subject_type = $legacy LIMIT 1",
      { tb: meta.tableName, legacy: "individual" },
    );
    return readLegacyCreditorWitness(rows);
  }) : null;

  function watchLegacyCreditorPresence(listener: (value: LegacyCreditorPresence) => void): () => void {
    if (!legacyPresence || !columns.some((column) => column.key === "subject_type")) {
      listener(false);
      return () => {};
    }
    return legacyPresence.watch(listener);
  }

  const checkWrite = createWriteReadbackBatch(conn, writeReadback.signal, async (ids) => {
    // Target primary record IDs directly: do not scan the table or perform N queries.
    const rows = await conn.query<Record<string, unknown>>(
      "SELECT * FROM $records", { records: ids.map(id => parseRecordIdentity(id) ?? toRecordId(id)) },
    );
    const verified = new Map<string, Record<string, unknown>>();
    for (const id of ids) {
      const matching = rows.filter(row => recordIdentityEquals(row.id, id));
      if (matching.length === 1) verified.set(id, matching[0]!);
    }
    return verified;
  });

  async function readSubmittedRow(id: string, cause: unknown) {
    if (parseRecordIdentity(id)?.table.name !== meta.tableName || !(isImportWriteUnconfirmed(cause) || isWriteOutcomeUnconfirmed(cause))) return null;
    return checkWrite(id);
  }

  function bulk<T>(rows: number, run: () => Promise<T>): Promise<T> {
    return rows >= BULK_WRITE_MIN_ROWS ? withBulkWrites(conn, run) : run();
  }

  function classifyRuntimeError(cause: unknown, submitted = false): DataTableRuntimeError {
    const result = classifyError(cause, quotaViewer);
    if (submitted && !result.quotaFailure &&
      (result.writeIssue?.code === "unknown" || result.writeIssue?.code === "network" ||
       (!result.writeIssue && result.code === "unexpected" && isWriteOutcomeUnconfirmed(cause)))) {
      return runtimeError("outcome-unknown", writeIssueText({ code: "unconfirmed" }, currentLocale.current), false);
    }
    // 只有运行时知道参与者正在操作的表，可补充经裁剪后的资源名。
    if (result.quotaFailure && (quotaViewer.kind === "participant" || result.quotaFailure.code === "quota_conflict")) {
      notifyQuota(nativeNotice(result.quotaFailure));
    }
    return result;
  }

  function snapshot(): DataTableRuntimeSnapshot {
    return {
      status,
      dataTableId: meta.id,
      label: meta.label,
      columns: columns.map(cloneColumn),
      records: records.map(cloneRow),
      query: cloneView(query),
      error: error ? { ...error, fieldErrors: cloneFieldErrors(error.fieldErrors) } : null,
    };
  }

  function emit(): void {
    input.onChange?.(snapshot());
  }

  function ensureOpen(): RuntimeResult<void> | null {
    if (status !== "closing" && status !== "closed") return null;
    return { ok: false, error: runtimeError("closed", editorRuntime().tableClosed, false) };
  }

  async function queryRecords(): Promise<GridRow[]> {
    const built = buildSelect(meta.tableName, query, columns, PAGE);
    const raw = await conn.query<Record<string, unknown>>(built.sql, built.bindings);
    return raw.map((record) => recordToGrid(record, columns));
  }

  async function scanAllRecords(options: {
    pageSize?: number;
    signal?: AbortSignal;
    onProgress?: (scannedCount: number) => void;
  } = {}): Promise<FullDataTableScanResult> {
    const pageSize = Math.max(1, Math.min(1_000, Math.trunc(options.pageSize ?? 500)));
    const before = await scanFingerprint(conn, meta.tableName);
    const scanned: GridRow[] = [];
    for (let start = 0; ; start += pageSize) {
      if (options.signal?.aborted) throw new DOMException(editorRuntime().checkCancelled, "AbortError");
      const page = await conn.query<Record<string, unknown>>(
        `SELECT * FROM type::table($tb) ORDER BY id ASC LIMIT ${pageSize} START ${start}`,
        { tb: meta.tableName },
      );
      scanned.push(...page.map((record) => recordToGrid(record, columns)));
      options.onProgress?.(scanned.length);
      if (page.length < pageSize) break;
    }
    const after = await scanFingerprint(conn, meta.tableName);
    return {
      records: scanned,
      scannedCount: scanned.length,
      stale: before !== after,
    };
  }

  async function planRecordFieldRepair(input: {
    recordId: RecordIdString;
    fieldKey: string;
    value: unknown;
  }): Promise<RuntimeResult<RecordFieldRepairPlan>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<RecordFieldRepairPlan>;
    const column = columns.find((candidate) => candidate.key === input.fieldKey);
    if (!column) return { ok: false, error: runtimeError("not-found", editorRuntime().missingField(input.fieldKey), false) };
    if (column.fieldType === "formula") {
      return { ok: false, error: runtimeError("validation", editorRuntime().invalidCorrection, false) };
    }
    try {
      const rows = await conn.query<Record<string, unknown>>(
        "SELECT * FROM type::table($tb) WHERE id = $record LIMIT 1",
        { tb: meta.tableName, record: toRecordId(input.recordId) },
      );
      const raw = rows[0];
      if (!raw) return { ok: false, error: runtimeError("not-found", editorRuntime().recordUnavailable(input.recordId), false) };
      const current = recordToGrid(raw, columns);
      const after = coerceGridFieldValue(input.value, column);
      const validation = validateValues({ ...current.values, [input.fieldKey]: after }, columns);
      if (Object.keys(validation).length) {
        return { ok: false, error: runtimeError("validation", editorRuntime().invalidCorrection, false, validation) };
      }
      const plan: RecordFieldRepairPlan = {
        token: crypto.randomUUID(), recordId: input.recordId, fieldKey: input.fieldKey,
        fieldLabel: column.label, before: current.values[input.fieldKey], after,
        beforeFingerprint: importFingerprint({ value: current.values[input.fieldKey] ?? null }),
      };
      repairPlans.set(plan.token, plan);
      return { ok: true, value: plan };
    } catch (cause) {
      return { ok: false, error: classifyRuntimeError(cause) };
    }
  }

  async function confirmRecordFieldRepair(input: {
    token: string;
    findingId: string;
    idempotencyKey: string;
  }): Promise<RuntimeResult<RecordFieldRepairResult>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<RecordFieldRepairResult>;
    const plan = repairPlans.get(input.token);
    if (!plan) return { ok: false, error: runtimeError("conflict", editorRuntime().stalePreview, false) };
    const column = columns.find((candidate) => candidate.key === plan.fieldKey);
    if (!column) return { ok: false, error: runtimeError("conflict", editorRuntime().schemaChanged, false) };
    try {
      const outcome = await conn.transaction(async (tx) => {
        assertNotRetired();
        const existing = await tx.query<Record<string, unknown>>(
          "SELECT id FROM data_check_finding_event WHERE idempotency_key = $key LIMIT 1",
          { key: input.idempotencyKey },
        );
        if (existing.length) {
          const latest = await tx.query<Record<string, unknown>>(
            "SELECT * FROM type::table($tb) WHERE id = $record LIMIT 1",
            { tb: meta.tableName, record: toRecordId(plan.recordId) },
          );
          return { raw: latest[0], alreadyConfirmed: true };
        }
        const rows = await tx.query<Record<string, unknown>>(
          "SELECT * FROM type::table($tb) WHERE id = $record LIMIT 1",
          { tb: meta.tableName, record: toRecordId(plan.recordId) },
        );
        const raw = rows[0];
        if (!raw) throw new RuntimeConflictError(editorRuntime().accessChanged);
        const current = recordToGrid(raw, columns);
        if (importFingerprint({ value: current.values[plan.fieldKey] ?? null }) !== plan.beforeFingerprint) {
          throw new RuntimeConflictError(editorRuntime().concurrentChange);
        }
        assertNotRetired();
        const updatedRaw = await tx.updateRecord<Record<string, unknown>>(plan.recordId, {
          [plan.fieldKey]: wrapRecordField(plan.after, column),
          ...historySource("sheet"),
        });
        assertNotRetired();
        await tx.updateRecord(input.findingId, {
          status: "pending_review",
          resolution_reason: undefined,
          resolved_at: undefined,
        });
        assertNotRetired();
        await tx.createRecord("data_check_finding_event", {
          finding: toRecordId(input.findingId), kind: "repair_confirmed",
          idempotency_key: input.idempotencyKey, field: plan.fieldKey,
          before_value: plan.before, after_value: plan.after,
        });
        assertNotRetired();
        return { raw: { ...raw, ...updatedRaw, [plan.fieldKey]: plan.after }, alreadyConfirmed: false };
      }, { retryConflicts: true });
      if (!outcome.raw) return { ok: false, error: runtimeError("not-found", editorRuntime().correctionUnreadable, false) };
      const record = recordToGrid(outcome.raw, columns);
      integrateReturnedRecord(record, records.find((candidate) => candidate.id === record.id));
      return { ok: true, value: { record, alreadyConfirmed: outcome.alreadyConfirmed } };
    } catch (cause) {
      if (cause instanceof RuntimeConflictError) {
        return { ok: false, error: runtimeError("conflict", cause.message, false) };
      }
      return { ok: false, error: classifyRuntimeError(cause) };
    }
  }

  function applySafeLive(message: LiveMessage): boolean {
    const id = String(message.value.id);
    const index = records.findIndex((record) => record.id === id);
    if (message.action === "DELETE") {
      if (index !== -1) records = records.filter((record) => record.id !== id);
      // 删除可能需要从下一页补一条，窗口不再可证明完整。
      return false;
    }
    if (message.action !== "CREATE" && message.action !== "UPDATE") return false;
    if (index === -1) return false;
    if (columns.some((column) => column.fieldType === "formula" && !Object.hasOwn(message.value, column.key))) return false;

    const next = recordToGrid(message.value, columns);
    const previous = records[index];
    const dependencies = filterDependencyKeys(query);
    if ([...dependencies].some((key) => !sameValue(previous.values[key], next.values[key]))) {
      return false;
    }
    records = records.map((record) => (record.id === id ? next : record));
    return true;
  }

  function onLive(message: LiveMessage): void {
    if (status === "closing" || status === "closed") return;
    legacyPresence?.committedRow(String(message.value.id), message.value.subject_type, message.action === "DELETE");
    if (bufferingLive || status === "refreshing") {
      liveBuffer.push(message);
      return;
    }
    const before = records;
    if (applySafeLive(message)) {
      emit();
      return;
    }
    // DELETE 可立即从窗口移除，但仍需重查补齐分页边缘。
    if (records !== before) emit();
    scheduleRefresh();
  }

  function scheduleRefresh(): void {
    if (status === "closing" || status === "closed" || refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshWindow(true);
    }, REFRESH_DEBOUNCE_MS);
  }

  async function refresh(recheckLegacy = true): Promise<void> {
    if (recheckLegacy) legacyPresence?.invalidate();
    if (refreshPromise) await refreshPromise;
    await refreshWindow(false);
  }

  async function refreshWindow(preserveOrder: boolean): Promise<void> {
    const closed = ensureOpen();
    if (closed || refreshPromise) return refreshPromise ?? undefined;
    const revision = liveRevision;
    refreshPromise = (async () => {
      status = "refreshing";
      error = null;
      bufferingLive = true;
      emit();
      try {
        let fetched = await queryRecords();
        if (hasSnapshot && revision !== liveRevision) {
          if (!ensureOpen()) status = "ready";
          return;
        }
        const receivedDuringQuery = liveBuffer.length > 0;
        liveBuffer = [];
        // 若查询期间发生变化，再查一次即可取得这些变化后的权威窗口；第二次查询期间
        // 的事件继续缓冲，完成后按安全规则合并，无法证明安全则排下一次防抖刷新。
        if (receivedDuringQuery) fetched = await queryRecords();
        if (hasSnapshot && revision !== liveRevision) {
          if (!ensureOpen()) status = "ready";
          return;
        }
        if (ensureOpen()) return;
        hasSnapshot = true;
        records = preserveOrder ? reconcileRecordOrder(records, fetched) : fetched;
        const tail = liveBuffer;
        liveBuffer = [];
        bufferingLive = false;
        status = "ready";
        for (const message of tail) {
          if (!applySafeLive(message)) scheduleRefresh();
        }
      } catch (cause) {
        if (!ensureOpen()) {
          if (hasSnapshot && conn.status !== "disconnected" &&
            (revision !== liveRevision || conn.status === "reconnecting" || isImportWriteUnconfirmed(cause))) {
            // LIVE's resume path will re-read this window; do not unmount the
            // grid/form (an editor can still contain unsaved user input).
            status = "ready";
          } else {
            error = classifyRuntimeError(cause);
            status = "error";
          }
        }
      } finally {
        bufferingLive = false;
        emit();
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  function integrateReturnedRecord(record: GridRow, previous?: GridRow, publish = emit): void {
    legacyPresence?.committedRow(String(record.id), record.values.subject_type);
    const dependencies = filterDependencyKeys(query);
    const safe = previous
      && records.some((item) => item.id === previous.id)
      && [...dependencies].every((key) => sameValue(previous.values[key], record.values[key]));
    if (safe) {
      records = records.map((item) => (item.id === record.id ? record : item));
      publish();
    } else {
      scheduleRefresh();
    }
  }

  function runRecordMutation<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = recordTails.get(key) ?? Promise.resolve();
    const current = schemaTail
      .catch(() => undefined)
      .then(() => previous.catch(() => undefined))
      .then(() => { assertNotRetired(); return operation(); });
    // The caller owns the actual error. The ordering-only tail must settle
    // without a second rejected promise (otherwise a handled quota refusal
    // becomes an unhandled rejection carrying the raw database error).
    const settled = current.then(() => undefined, () => undefined).finally(() => {
      if (recordTails.get(key) === settled) recordTails.delete(key);
    });
    recordTails.set(key, settled);
    return current;
  }

  function runSchemaMutation<T>(operation: () => Promise<T>): Promise<T> {
    const current = schemaTail
      .catch(() => undefined)
      .then(() => Promise.allSettled([...recordTails.values()]))
      .then(() => { assertNotRetired(); return operation(); });
    schemaTail = current.catch(() => undefined);
    return current;
  }

  function buildRecordUpdateStatement(input: {
    recordId: RecordIdString;
    changed: Record<string, unknown>;
    baseValues: Record<string, unknown>;
    source: string;
  }): { sql: string; bindings: Record<string, unknown> } {
    const prepared = mapNullsToSurrealNone(prepareRecordPatch(input.changed, columns));
    const bindings: Record<string, unknown> = { record: parseRecordIdentity(input.recordId) ?? toRecordId(input.recordId) };
    const assignments: string[] = [];
    const columnByKey = new Map(columns.map((column) => [column.key, column]));
    Object.entries(prepared).forEach(([key, value], index) => {
      if (!SAFE_IDENTIFIER.test(key)) throw new Error(editorRuntime().unsafeIdentifier(key));
      if (value === undefined) {
        assignments.push(`${key} = NONE`);
      } else {
        bindings[`v${index}`] = value;
        assignments.push(`${key} = $v${index}`);
      }
    });
    // 冲突提示需要可读归因。updated_by_name 是写入时的展示名副本，避免成员后来改名/移除后无法读出当时提示。
    if (!omittedFields.has("updated_by")) {
      assignments.push("updated_by = fn::current_user()");
      assignments.push("updated_by_name = fn::current_user().display_name");
    }
    for (const value of Object.values(historySource(input.source))) {
      bindings.source = value;
      assignments.push("change_source = $source");
    }

    const guards: string[] = [];
    Object.keys(input.changed).forEach((key, index) => {
      const expected = input.baseValues[key];
      if (expected === null || expected === undefined) {
        guards.push(`(${key} = NONE OR ${key} = NULL)`);
        return;
      }
      const column = columnByKey.get(key);
      bindings[`e${index}`] = column ? wrapRecordField(expected, column) : expected;
      guards.push(`${key} = $e${index}`);
    });
    const where = guards.length ? ` WHERE ${guards.join(" AND ")}` : "";
    return {
      sql: `UPDATE ONLY $record SET ${assignments.join(", ")}${where} RETURN AFTER`,
      bindings,
    };
  }

  /** 附带字段不能挡住用户的更改：表里没有该字段时整条更新都未写入，去掉它重发是安全的。 */
  async function submitRecordUpdate(input: {
    recordId: RecordIdString;
    changed: Record<string, unknown>;
    baseValues: Record<string, unknown>;
    source: string;
  }): Promise<unknown> {
    for (;;) {
      assertNotRetired();
      const statement = buildRecordUpdateStatement(input);
      try {
        return await conn.query<Record<string, unknown>>(statement.sql, statement.bindings);
      } catch (cause) {
        const field = missingFieldRejection(cause)?.replace("updated_by_name", "updated_by");
        const attached = field === "updated_by" || field === "change_source";
        // 用户自己要改的列不存在时如实报错；同一附带字段最多去掉一次。
        if (!attached || !statement.sql.includes(`${field} = `) || field in input.changed) throw cause;
        omittedFields.add(field);
      }
    }
  }

  async function conflictAfterGuardMiss(input: {
    recordId: RecordIdString;
    changed: Record<string, unknown>;
    baseValues: Record<string, unknown>;
  }): Promise<RuntimeResult<GridRow>> {
    const result = (await conn.query<Record<string, unknown>>(
      "SELECT * FROM type::table($tb) WHERE id = $record LIMIT 1",
      { tb: meta.tableName, record: toRecordId(input.recordId) },
    )) as unknown;
    const rows = Array.isArray(result) ? result : result && typeof result === "object" ? [result] : [];
    const raw = rows[0] as Record<string, unknown> | undefined;
    if (!raw) {
      return { ok: false, error: runtimeError("not-found", editorRuntime().missingRecord(input.recordId), false) };
    }
    const current = recordToGrid(raw, columns);
    const fieldKey = Object.keys(input.changed).find((key) => !sameValue(current.values[key], input.baseValues[key]))
      ?? Object.keys(input.changed)[0];
    const actorName = typeof raw.updated_by_name === "string" && raw.updated_by_name.trim()
      ? raw.updated_by_name
      : null;
    const conflict = {
      recordId: input.recordId,
      fieldKey,
      baseValue: input.baseValues[fieldKey],
      attemptedValue: input.changed[fieldKey],
      currentValue: current.values[fieldKey],
      actorName,
    };
    return {
      ok: false,
      error: {
        ...runtimeError("conflict", editorRuntime().cellConflict(actorName ?? editorRuntime().unknownMember), false),
        conflict,
      },
    };
  }

  // RETURN AFTER must establish the persisted row and the values actually
  // accepted. Never combine a partial receipt with the user's proposed values
  // to manufacture evidence of a save.
  function confirmsUpdate(row: GridRow, id: RecordIdString, changed: Record<string, unknown>): boolean {
    if (!recordIdentityEquals(row.id, id)) return false;
    return Object.entries(changed).every(([key, expected]) => {
      const actual = row.values[key];
      if (expected == null || actual == null) return expected == null && actual == null;
      const column = columns.find(candidate => candidate.key === key);
      if (column?.fieldType === "date") {
        try {
          const asExactDate = (value: unknown): DateTime | undefined => value instanceof DateTime ? value
            : value instanceof Date ? new DateTime(value)
            : typeof value === "string" ? new DateTime(value) : undefined;
          const left = asExactDate(actual);
          const right = asExactDate(expected);
          if (!left || !right) return false;
          const [leftSeconds, leftNanos] = left.toCompact();
          const [rightSeconds, rightNanos] = right.toCompact();
          return leftSeconds === rightSeconds && leftNanos === rightNanos;
        } catch { return false; }
      }
      if (column?.fieldType === "reference") {
        const value = coerceGridFieldValue(actual, column);
        if (Array.isArray(value) || Array.isArray(expected)) {
          return Array.isArray(value) && Array.isArray(expected) && value.length === expected.length &&
            value.every((item, index) => recordIdentityEquals(item, expected[index]));
        }
        return recordIdentityEquals(value, expected);
      }
      return sameValue(coerceGridFieldValue(actual, column), expected);
    });
  }

  function unconfirmedUpdate(): RuntimeResult<GridRow> {
    return { ok: false, error: runtimeError("outcome-unknown", writeIssueText({ code: "unconfirmed" }, currentLocale.current), false) };
  }

  async function updateRecords(
    patches: RecordUpdatePatch[],
  ): Promise<RuntimeResult<GridRow[]>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<GridRow[]>;
    // 只合并本批本地回执的界面通知；条件写、行内顺序、LIVE、窗口刷新和只读核对各自照旧。
    let deferPublication = patches.length >= BULK_WRITE_MIN_ROWS;
    let hasChanges = false;
    const publishChange = () => {
      if (deferPublication) hasChanges = true;
      else if (!ensureOpen()) emit();
    };
    try {
      const results = await bulk(patches.length, () => Promise.all(patches.map((patch) => runRecordMutation(parseRecordIdentity(patch.id)?.toString() ?? patch.id, async () => {
        // The ordinary grid key finds a candidate cheaply; the SDK's typed
        // identity (not display text) is what actually confirms the record.
        const candidate = records.find((record) => record.id === patch.id);
        const previous = candidate && recordIdentityEquals(candidate.id, patch.id)
          ? candidate : records.find((record) => recordIdentityEquals(record.id, patch.id));
        if (!previous) {
          return { ok: false, error: runtimeError("not-found", editorRuntime().missingRecord(patch.id), false) } as RuntimeResult<GridRow>;
        }
        const unknownKeys = Object.keys(patch.values).filter((key) =>
          !columns.some((column) => column.key === key));
        if (unknownKeys.length) {
          return {
            ok: false,
            error: runtimeError(
              "validation",
              editorRuntime().unknownField(unknownKeys.join(", ")),
              false,
              Object.fromEntries(unknownKeys.map((key) => [key, [editorRuntime().fieldNotFound]])),
            ),
          } as RuntimeResult<GridRow>;
        }
        const requested = coercePatchValues(patch.values, columns);
        const changed = changedValues(previous.values, requested);
        if (!Object.keys(changed).length) return { ok: true, value: previous } as RuntimeResult<GridRow>;
        const validation = validateValues({ ...previous.values, ...changed }, columns);
        if (Object.keys(validation).length) {
          return {
            ok: false,
            error: runtimeError("validation", editorRuntime().invalidRecord, false, validation),
          } as RuntimeResult<GridRow>;
        }
        const baseValues = Object.fromEntries(Object.keys(changed).map((key) => [
          key,
          patch.baseValues && key in patch.baseValues ? patch.baseValues[key] : previous.values[key],
        ]));
        try {
          if (conn.status !== "connected" || isWorkspaceConnectionWriteLocked(conn)) {
            const issue: WriteIssue = { code: conn.status === "connected" ? "maintenance" : "preflight-connection" };
            return { ok: false, error: {
              ...runtimeError("unavailable", writeIssueText(issue, currentLocale.current), true), writeIssue: issue,
            } } as RuntimeResult<GridRow>;
          }
          const result = await submitRecordUpdate({
            recordId: patch.id, changed, baseValues, source: patches.length > 1 ? "bulk" : "sheet",
          });
          const raw = Array.isArray(result)
            ? result[0]
            : result && typeof result === "object"
              ? result as Record<string, unknown>
              : undefined;
          if (!raw) {
            return await conflictAfterGuardMiss({ recordId: patch.id, changed, baseValues });
          }
          const updated = recordToGrid(raw, columns);
          if (!confirmsUpdate(updated, patch.id, changed)) {
            // An incomplete or different receipt triggers only a bounded read
            // of the original row, never a replay of the attempted write.
            const checked = await checkWrite(patch.id);
            if (!checked?.value) return unconfirmedUpdate();
            const observed = recordToGrid(checked.value, columns);
            if (!confirmsUpdate(observed, patch.id, changed)) return unconfirmedUpdate();
            integrateReturnedRecord(observed, previous, publishChange);
            return { ok: true, value: observed, reconciled: true } as RuntimeResult<GridRow>;
          }
          integrateReturnedRecord(updated, previous, publishChange);
          return { ok: true, value: updated } as RuntimeResult<GridRow>;
        } catch (cause) {
          const checked = await readSubmittedRow(patch.id, cause);
          if (checked?.value) {
            const observed = recordToGrid(checked.value, columns);
            // Confirm the visible value, not authorship of the original COMMIT.
            if (confirmsUpdate(observed, patch.id, changed)) {
              integrateReturnedRecord(observed, previous, publishChange);
              return { ok: true, value: observed, reconciled: true } as RuntimeResult<GridRow>;
            }
          }
          return { ok: false, error: classifyRuntimeError(cause, true) } as RuntimeResult<GridRow>;
        }
      }))));
      const failure = results.find((result) => !result.ok && result.error.code === "outcome-unknown")
        ?? results.find((result) => !result.ok);
      if (failure && !failure.ok) {
        const savedRows = results.filter((result) => result.ok).length;
        if (!savedRows) return failure;
        const issue = { ...issueFromRuntime(failure.error), savedRows };
        return { ok: false, error: {
          ...failure.error, writeIssue: issue, message: failure.error.conflict || failure.error.fieldErrors
            ? failure.error.message : writeIssueText(issue, currentLocale.current),
        } };
      }
      return {
        ok: true, value: results.flatMap((result) => result.ok ? [result.value] : []),
        ...(results.some((result) => result.ok && result.reconciled) ? { reconciled: true } : {}),
      };
    } catch (cause) {
      return { ok: false, error: classifyRuntimeError(cause) };
    } finally {
      deferPublication = false;
      // 部分失败也要公布已核实的行；不把迟到的回执发给已关闭或正在切换的数据表。
      if (hasChanges && !ensureOpen()) emit();
    }
  }

  // Only the current table runtime retains an unresolved create identity;
  // the user's local draft remains in its existing draft bucket.
  const pendingCreates = input.pendingCreateIds ?? new Map<string, string>();

  async function promoteDraft(values: Record<string, unknown>, draftId = "form-create"): Promise<DraftPromotionResult> {
    const closed = ensureOpen();
    if (closed && !closed.ok) return { status: "failed", error: closed.error };
    const coerced = coerceValues(values, columns);
    const fieldErrors = validateValues(coerced, columns);
    if (Object.keys(fieldErrors).length) return { status: "incomplete", fieldErrors };
    const requested = Object.fromEntries(columns
      .filter(column => column.fieldType !== "formula" && column.key in values)
      .map(column => [column.key, coerced[column.key]]));
    const unknown = (): DraftPromotionResult => ({
      status: "failed",
      error: runtimeError("outcome-unknown", writeIssueText({ code: "unconfirmed" }, currentLocale.current), false),
    });
    return runRecordMutation<DraftPromotionResult>(`create:${draftId}`, async () => {
      const pending = pendingCreates.get(draftId);
      const verify = async (id: string): Promise<DraftPromotionResult> => {
        const checked = await checkWrite(id);
        if (!checked?.value) return unknown();
        const observed = recordToGrid(checked.value, columns);
        if (!confirmsUpdate(observed, id as RecordIdString, requested)) return unknown();
        pendingCreates.delete(draftId);
        integrateReturnedRecord(observed);
        return { status: "promoted", record: observed, reconciled: true };
      };
      // Subsequent edits of the same unresolved draft only check the original
      // identity. They cannot create another business row.
      if (pending) return verify(pending);
      if (conn.status !== "connected" || isWorkspaceConnectionWriteLocked(conn)) {
        const issue: WriteIssue = { code: conn.status === "connected" ? "maintenance" : "preflight-connection" };
        return { status: "failed", error: { ...runtimeError("unavailable", writeIssueText(issue, currentLocale.current), true), writeIssue: issue } };
      }
      const recordKey = `new_${crypto.randomUUID().replaceAll("-", "")}`;
      const id = `${meta.tableName}:${recordKey}`;
      const tracked = isDraftRowId(draftId) && !!input.persistDraftCreateIntent;
      if (tracked) {
        pendingCreates.set(draftId, id);
        input.persistDraftCreateIntent?.();
      }
      try {
        const raw = await conn.createRecord<Record<string, unknown>>(
          meta.tableName,
          { ...prepareRecordFields(coerced, columns), ...historySource("sheet") },
          recordKey,
        );
        if (raw && confirmsUpdate(recordToGrid(raw, columns), id as RecordIdString, requested)) {
          const created = recordToGrid(raw, columns);
          if (tracked) pendingCreates.delete(draftId);
          integrateReturnedRecord(created);
          return { status: "promoted", record: created };
        }
        pendingCreates.set(draftId, id);
        return await verify(id);
      } catch (cause) {
        const failure = classifyRuntimeError(cause, true);
        if (failure.code === "outcome-unknown" || isImportWriteUnconfirmed(cause)) {
          pendingCreates.set(draftId, id);
          return verify(id);
        }
        // A definite rejection is not an unresolved creation. The store
        // persists the retained row and map together after this outcome.
        if (tracked) pendingCreates.delete(draftId);
        return { status: "failed", error: failure };
      }
    }).catch(cause => ({ status: "failed", error: classifyRuntimeError(cause) }));
  }

  function importCsvRows(input: ImportCsvRowsInput): Promise<ImportCsvRowsResult> {
    return bulk(input.rows.length, () => writeCsvRows(input));
  }

  async function writeCsvRows(input: ImportCsvRowsInput): Promise<ImportCsvRowsResult> {
    const closed = ensureOpen();
    if (closed) {
      return {
        importedCount: 0,
        rejected: input.rows.map((sourceCells, index) => ({
          rowNumber: input.rowNumbers?.[index] ?? index + 2,
          field: editorRuntime().wholeRecord,
          reason: closed.ok ? editorRuntime().tableClosed : closed.error.message,
          sourceCells: [...sourceCells],
        })),
      };
    }

    const mappedKeys = new Set(input.mappings.flatMap((mapping) =>
      mapping.targetKey ? [mapping.targetKey] : []));
    const referenceMatches = new Map<string, Map<string, string[]>>();
    for (const column of columns) {
      if (column.fieldType !== "reference" || !mappedKeys.has(column.key)) continue;
      if (!column.referenceTable || !column.referenceDisplayKey) continue;
      const rows = await conn.query<Record<string, unknown>>(
        `SELECT id, ${column.referenceDisplayKey} FROM ${column.referenceTable}`,
      );
      const matches = new Map<string, string[]>();
      for (const row of rows) {
        const displayValue = row[column.referenceDisplayKey];
        if (displayValue == null) continue;
        const key = relaxedImportText(String(displayValue));
        matches.set(key, [...(matches.get(key) ?? []), String(row.id)]);
      }
      referenceMatches.set(column.key, matches);
    }

    const normalized = normalizeTemplateImportRows({
      rows: input.rows,
      rowNumbers: input.rowNumbers,
      mappings: input.mappings,
      targets: columns.filter((column) => column.fieldType !== "formula").map((column) => ({ column, tableName: meta.tableName })),
      referenceMatches,
    });
    const rejected = [...normalized.rejected];
    let importedCount = 0;
    let replayedCount = 0;
    let outcomeUnknownCount = 0;
    let writeIssue: WriteIssue | undefined;
    let haltIssue: WriteIssue | undefined;

    if (input.batch) {
      for (const failure of normalized.rejected) {
        if (retired) break;
        await persistImportReceipt(conn, input.batch, failure.rowNumber, {
          status: "rejected",
          field: failure.field,
          reason: failure.reason,
          sourceCells: failure.sourceCells,
        }).catch(() => undefined);
      }
    }

    // 断线只等待原连接恢复并读取回执，绝不重放未确认的事务。
    async function readReceipt(batch: NonNullable<ImportCsvRowsInput["batch"]>, rowNumber: number) {
      // 包括最长 60 秒中断和下一次退避。SDK 的调用失败可能早于 disconnected。
      const deadline = Date.now() + 135_000;
      let recovered = false;
      while (true) {
        assertNotRetired();
        try {
          const receipt = await loadImportReceipt(conn, batch, rowNumber);
          if (recovered) {
            const confirmation = Date.now() + 5_000;
            while (conn.status === "connected" && isWorkspaceConnectionWriteLocked(conn)
              && Date.now() < confirmation && !ensureOpen()) {
              await new Promise<void>((resolve) => setTimeout(resolve, 100));
            }
          }
          if (ensureOpen()) throw new Error(editorRuntime().tableClosed);
          return receipt;
        } catch (error) {
          if (!isImportWriteUnconfirmed(error) || conn.status === "disconnected" || ensureOpen()
            || Date.now() >= deadline) throw error;
          recovered = true;
          do {
            await new Promise<void>((resolve) => setTimeout(resolve, 250));
          } while (conn.status === "reconnecting" && Date.now() < deadline && !ensureOpen());
        }
      }
    }

    for (const record of normalized.records) {
      if (retired) {
        rejected.push({ rowNumber: record.rowNumber, field: editorRuntime().wholeRecord, reason: editorRuntime().tableClosed, sourceCells: record.sourceCells });
        continue;
      }
      const original = input.batch && JSON.stringify([input.batch.id, input.batch.sheetName, record.rowNumber]);
      if (input.batch) {
        let receipt: Awaited<ReturnType<typeof readReceipt>>;
        try {
          receipt = await readReceipt(input.batch, record.rowNumber);
        } catch {
          // The row may belong to an earlier attempt. Without its receipt we
          // cannot safely decide to write, nor discard confirmed earlier rows.
          outcomeUnknownCount += 1;
          writeIssue = { code: "unconfirmed" };
          haltIssue = { code: "not-submitted" };
          rejected.push({ rowNumber: record.rowNumber, field: editorRuntime().wholeRecord,
            reason: writeIssueText(writeIssue, currentLocale.current), sourceCells: record.sourceCells, writeIssue });
          continue;
        }
        if (retired) {
          rejected.push({ rowNumber: record.rowNumber, field: editorRuntime().wholeRecord, reason: editorRuntime().tableClosed, sourceCells: record.sourceCells });
          continue;
        }
        if (receipt?.status === "success" && parseRecordIdentity(receipt.target_record)?.table.name === meta.tableName) {
          if (original) unconfirmedImports.delete(original);
          importedCount += 1;
          replayedCount += 1;
          continue;
        }
        if (receipt?.status === "outcome_unknown" || receipt?.status === "success" || (original && unconfirmedImports.has(original))) {
          outcomeUnknownCount += 1;
          writeIssue = { code: "unconfirmed" };
          haltIssue = { code: "not-submitted" };
          rejected.push({
            rowNumber: record.rowNumber,
            field: editorRuntime().wholeRecord,
            reason: editorRuntime().pendingBatch,
            sourceCells: record.sourceCells,
            writeIssue,
          });
          continue;
        }
      }
      if (haltIssue) {
        const reason = writeIssueText(haltIssue, currentLocale.current);
        rejected.push({ rowNumber: record.rowNumber, field: editorRuntime().wholeRecord, reason, sourceCells: record.sourceCells, writeIssue: haltIssue });
        if (input.batch && !retired) await persistImportReceipt(conn, input.batch, record.rowNumber, {
          status: "rejected", field: editorRuntime().wholeRecord, reason, sourceCells: record.sourceCells,
        }).catch(() => undefined);
        continue;
      }
      try {
        const raw = await runRecordMutation(`import:${record.rowNumber}:${crypto.randomUUID()}`, async () => {
          if (!input.batch) {
            return conn.createRecord<Record<string, unknown>>(
              meta.tableName,
              { ...prepareRecordFields(record.values, columns), ...historySource("import") },
            );
          }
          return conn.transaction(async (tx) => {
            assertNotRetired();
            const targetRecord = toRecordId(
              `${meta.tableName}:${stableImportRecordKey(input.batch!.id, input.batch!.sheetName, record.rowNumber)}`,
            );
            const created = await tx.query<Record<string, unknown>>(
              "CREATE $targetRecord CONTENT $data RETURN AFTER",
              {
                targetRecord,
                data: {
                  ...prepareRecordFields(record.values, columns),
                  ...historySource(`import:${input.batch!.id.replace(/^import_batch:/u, "").replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 64)}`),
                },
              },
            );
            const row = created[0];
            if (created.length !== 1 || !row || !recordIdentityEquals(row.id, targetRecord)) throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
            assertNotRetired();
            await persistImportReceipt(tx, input.batch!, record.rowNumber, {
              status: "success",
              targetRecord,
              targetUpdatedAt: row.updated_at,
            });
            assertNotRetired();
            return row;
          }, { retryConflicts: true });
        });
        if (parseRecordIdentity(raw?.id)?.table.name !== meta.tableName) throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
        integrateReturnedRecord(recordToGrid(raw, columns));
        importedCount += 1;
      } catch (cause) {
        if (input.batch) {
          const verified = await readReceipt(input.batch, record.rowNumber).catch(() => null);
          if (verified?.status === "success" && parseRecordIdentity(verified.target_record)?.table.name === meta.tableName) {
            importedCount += 1;
            replayedCount += 1;
            continue;
          }
        }
        const runtimeFailure = classifyRuntimeError(cause, true);
        const currentIssue = issueFromRuntime(runtimeFailure);
        writeIssue ??= currentIssue;
        if (runtimeFailure.code === "outcome-unknown") {
          writeIssue = currentIssue;
          haltIssue = { code: "not-submitted" };
          if (original) unconfirmedImports.add(original);
          outcomeUnknownCount += 1;
          if (!retired && input.batch) await persistImportReceipt(conn, input.batch, record.rowNumber, {
            status: "outcome_unknown",
            reason: runtimeFailure.message,
            sourceCells: record.sourceCells,
          }).catch(() => undefined);
        } else if (!retired && input.batch) {
          await persistImportReceipt(conn, input.batch, record.rowNumber, {
            status: "rejected",
            field: editorRuntime().wholeRecord,
            reason: runtimeFailure.message,
            sourceCells: record.sourceCells,
          }).catch(() => undefined);
        }
        if (currentIssue.code === "workbook-archived") {
          writeIssue = currentIssue;
          haltIssue = { code: "not-submitted" };
        }
        rejected.push({
          rowNumber: record.rowNumber,
          field: editorRuntime().wholeRecord,
          reason: runtimeFailure.message,
          sourceCells: record.sourceCells,
          writeIssue: currentIssue,
        });
      }
    }
    // Keep actionable database failures ahead of local row-validation issues.
    return {
      importedCount, rejected,
      ...(input.batch ? { replayedCount } : {}),
      ...(input.batch || outcomeUnknownCount ? { outcomeUnknownCount } : {}),
      ...(writeIssue ? { writeIssue } : {}),
    };
  }

  async function deleteRecords(ids: Array<RecordIdString | string>): Promise<RuntimeResult<void>> {
    const closed = ensureOpen();
    if (closed) return closed;
    try {
      const results = await bulk(ids.length, () => Promise.all(ids.map((id) => runRecordMutation(String(id), async (): Promise<RuntimeResult<void>> => {
        try {
          await conn.deleteRecord(String(id));
        } catch (cause) {
          const checked = await readSubmittedRow(String(id), cause);
          if (checked && !checked.value) {
            // With row-level permissions, absence is visibility, not a deletion receipt.
            return { ok: false, error: classifyRuntimeError(new InvisibleAfterInterruptedDelete(), true) };
          }
          return { ok: false, error: classifyRuntimeError(cause, true) };
        }
        records = records.filter((record) => !recordIdentityEquals(record.id, id));
        legacyPresence?.committedRow(String(id), undefined, true);
        return { ok: true, value: undefined };
      }))));
      emit();
      scheduleRefresh();
      const failed = results.find(result => !result.ok && result.error.code === "outcome-unknown") ?? results.find(result => !result.ok);
      if (failed && !failed.ok) {
        const count = results.filter(result => result.ok).length;
        const issue = { ...issueFromRuntime(failed.error), ...(count ? { savedRows: count } : {}) };
        return { ok: false, error: { ...failed.error, writeIssue: issue, message: writeIssueText(issue, currentLocale.current) } };
      }
      return { ok: true, value: undefined };
    } catch (cause) {
      return { ok: false, error: classifyRuntimeError(cause) };
    }
  }

  async function performFieldUpdate(
    nextColumns: GridColumnDef[],
    confirmedRemovals: ReadonlyMap<string, number>,
  ): Promise<RuntimeResult<GridColumnDef[]>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<GridColumnDef[]>;
    return runSchemaMutation<RuntimeResult<GridColumnDef[]>>(async () => {
      if (!nextColumns.length) {
        return { ok: false, error: runtimeError("validation", editorRuntime().lastField, false) };
      }
      let normalized: GridColumnDef[];
      try {
        normalized = nextColumns.map(normalizeGridColumnDef);
      } catch (cause) {
        return { ok: false, error: runtimeError("validation", String(cause), false) };
      }
      const seen = new Set<string>();
      for (const column of normalized) {
        if (seen.has(column.key)) {
          return { ok: false, error: runtimeError("validation", editorRuntime().duplicateField(column.key), false) };
        }
        seen.add(column.key);
      }
      if (normalized.some((next) => {
        const previous = columns.find((column) => column.key === next.key);
        return previous && isCalendarFormatChange(previous, next);
      })) {
        return { ok: false, error: runtimeError("validation", editorRuntime().calendarFormatChanged, false) };
      }
      const oldKeys = new Set(columns.map((column) => column.key));
      const added = normalized.filter((column) => !oldKeys.has(column.key));
      const removed = columns.filter((column) => !seen.has(column.key));
      // 同一次普通编辑同时删旧 key / 加新 key，高概率是修改字段标识；强制走字段迁移。
      if (added.length && removed.length) {
        return {
          ok: false,
          error: runtimeError("conflict", editorRuntime().immutableId, false),
        };
      }
      const unconfirmedRemoval = removed.find((column) => !confirmedRemovals.has(column.key));
      if (unconfirmedRemoval) {
        return {
          ok: false,
          error: { ...runtimeError("conflict", editorRuntime().checkDeletion(unconfirmedRemoval.label), false), writeIssue: { code: "confirm-removal" } },
        };
      }

      let schemas: ReturnType<typeof buildSurrealFieldSchema>[];
      try {
        schemas = normalized.map((column) => buildSurrealFieldSchema(column, normalized));
      } catch (cause) {
        return { ok: false, error: runtimeError("validation", cause instanceof Error ? cause.message : String(cause), false) };
      }
      try {
        const apply = () => conn.transaction(async (tx) => {
          assertNotRetired();
          const allRows = await tx.query<Record<string, unknown>>(`SELECT * FROM ${meta.tableName}`);
          const changedRemoval = removed.find((column) =>
            allRows.filter((row) => row[column.key] !== undefined && row[column.key] !== null).length
              !== confirmedRemovals.get(column.key));
          if (changedRemoval) {
            throw new RuntimeConflictError(editorRuntime().changedField(changedRemoval.label));
          }
          const compatibility = validateExistingRows(allRows, columns, normalized);
          if (compatibility) throw new RuntimeConflictError(compatibility);
          if (removed.length) {
            const dashboards = await tx.query<Record<string, unknown>>(
              "SELECT id, title, widgets FROM dashboard_page",
            );
            const blocked = removed.find((column) => dashboards.some((dashboard) =>
              dashboardDependsOnField(dashboard, meta.tableName, column.key)));
            if (blocked) {
              throw new RuntimeConflictError(editorRuntime().dashboardDependency(blocked.label));
            }
          }

          for (const schema of schemas) {
            assertNotRetired();
            await tx.query(
              `DEFINE FIELD OVERWRITE ${schema.fieldName} ON TABLE ${meta.tableName} ${schema.definition}`,
            );
          }
          for (const column of removed) {
            assertNotRetired();
            if (column.fieldType !== "formula") await tx.query(`UPDATE ${meta.tableName} UNSET ${column.key}`);
            assertNotRetired();
            await tx.query(`REMOVE FIELD IF EXISTS ${column.key} ON TABLE ${meta.tableName}`);
          }
          assertNotRetired();
          await tx.updateRecord(meta.id, {
            column_defs: normalized.map(gridColumnToStoredDef),
          });
          assertNotRetired();
        }, { retryConflicts: true });
        // UPDATE UNSET 涉及整个物理表，不能按预览中非空单元格数估算通知数量。
        await (removed.some((column) => column.fieldType !== "formula") ? withBulkWrites(conn, apply) : apply());
        columns = normalized;
        records = records.map((record) => recordToGrid(
          { id: record.id, ...record.values },
          columns,
        ));
        query = pruneQuery(query, new Set(columns.map((column) => column.key)));
        emit();
        scheduleRefresh();
        return { ok: true, value: columns.map(cloneColumn) };
      } catch (cause) {
        if (cause instanceof RuntimeConflictError) {
          return { ok: false, error: runtimeError("conflict", cause.message, false) };
        }
        return { ok: false, error: classifyRuntimeError(cause) };
      }
    }).catch(cause => ({ ok: false, error: classifyRuntimeError(cause) }));
  }

  function updateFields(nextColumns: GridColumnDef[]): Promise<RuntimeResult<GridColumnDef[]>> {
    return performFieldUpdate(nextColumns, new Map());
  }

  function clearCalendarFormatPreview() {
    calendarFormatPlan = null;
  }

  async function planCalendarFormat(fieldKey: string, format: string): Promise<RuntimeResult<CalendarFormatPreview>> {
    calendarFormatPlan = null;
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<CalendarFormatPreview>;
    const column = columns.find((candidate) => candidate.key === fieldKey);
    if (!column || !SAFE_IDENTIFIER.test(fieldKey)) {
      return { ok: false, error: runtimeError("not-found", editorRuntime().missingField(fieldKey), false) };
    }
    try {
      const updated = normalizeGridColumnDef({ ...column, dateFormat: format });
      if (!onlyCalendarFormatChanged(column, updated) || !updated.dateFormat) {
        return { ok: false, error: runtimeError("validation", editorRuntime().calendarFormatOnly, false) };
      }
      const rows = await conn.query<Record<string, unknown>>(
        `SELECT id, ${fieldKey} FROM type::table($tb) ORDER BY id ASC`, { tb: meta.tableName });
      const schema = await conn.query<StoredDataTable>(
        "SELECT column_defs, table_name FROM sheet WHERE id = $dataTable AND workbook = $workbook",
        { dataTable: toRecordId(meta.id), workbook: toRecordId(input.workbookId) });
      const stored = schema[0]?.column_defs;
      if (!stored || schema[0]?.table_name !== meta.tableName
          || JSON.stringify(stored.map(storedColumnToDTO)) !== JSON.stringify(columns)) {
        return { ok: false, error: runtimeError("conflict", editorRuntime().calendarFormatChanged, false) };
      }
      const preview: CalendarFormatPreview = {
        token: crypto.randomUUID(), fieldKey, fieldLabel: column.label, dateFormat: updated.dateFormat,
        ...calendarFormatPreviewRows(rows, fieldKey, updated.dateFormat),
      };
      calendarFormatPlan = { preview, valuesKey: calendarFormatValuesKey(rows, fieldKey), schemaKey: JSON.stringify(stored) };
      return { ok: true, value: preview };
    } catch (cause) {
      return { ok: false, error: classifyRuntimeError(cause) };
    }
  }

  async function confirmCalendarFormat(token: string): Promise<RuntimeResult<GridColumnDef[]>> {
    const plan = calendarFormatPlan;
    calendarFormatPlan = null; // One explicit confirmation per preview, even on failure.
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<GridColumnDef[]>;
    if (!plan || plan.preview.token !== token) {
      return { ok: false, error: runtimeError("conflict", editorRuntime().calendarFormatChanged, false) };
    }
    return runSchemaMutation<RuntimeResult<GridColumnDef[]>>(async () => {
      const { fieldKey, dateFormat } = plan.preview;
      const column = columns.find((candidate) => candidate.key === fieldKey);
      if (!column || !isCalendarFormatChange(column, { ...column, dateFormat })) {
        return { ok: false, error: runtimeError("conflict", editorRuntime().calendarFormatChanged, false) };
      }
      try {
        let next: GridColumnDef[] = [];
        await conn.transaction(async (tx) => {
          assertNotRetired();
          const schema = await tx.query<StoredDataTable>(
            "SELECT column_defs, table_name FROM sheet WHERE id = $dataTable AND workbook = $workbook",
            { dataTable: toRecordId(meta.id), workbook: toRecordId(input.workbookId) });
          const stored = schema[0]?.column_defs;
          if (!stored || schema[0]?.table_name !== meta.tableName || JSON.stringify(stored) !== plan.schemaKey) {
            throw new RuntimeConflictError(editorRuntime().calendarFormatChanged);
          }
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT id, ${fieldKey} FROM type::table($tb) ORDER BY id ASC`, { tb: meta.tableName });
          if (calendarFormatValuesKey(rows, fieldKey) !== plan.valuesKey) {
            throw new RuntimeConflictError(editorRuntime().calendarFormatChanged);
          }
          // Format metadata only: no DEFINE/UPDATE of business records and no value conversion.
          const updated = stored.map((field) => field.key === fieldKey ? { ...field, date_format: dateFormat } : field);
          assertNotRetired();
          await tx.updateRecord(meta.id, { column_defs: updated });
          assertNotRetired();
          next = updated.map(storedColumnToDTO);
        }, { retryConflicts: true });
        columns = next;
        emit();
        scheduleRefresh();
        return { ok: true, value: columns.map(cloneColumn) };
      } catch (cause) {
        if (cause instanceof RuntimeConflictError) {
          return { ok: false, error: runtimeError("conflict", cause.message, false) };
        }
        return { ok: false, error: classifyRuntimeError(cause) };
      }
    }).catch(cause => ({ ok: false, error: classifyRuntimeError(cause) }));
  }

  async function planFieldRemoval(fieldKey: string): Promise<RuntimeResult<FieldRemovalPlan>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<FieldRemovalPlan>;
    const column = columns.find((candidate) => candidate.key === fieldKey);
    if (!column) return { ok: false, error: runtimeError("not-found", editorRuntime().missingField(fieldKey), false) };
    if (columns.length <= 1) {
      return { ok: false, error: runtimeError("validation", editorRuntime().lastField, false) };
    }
    try {
      const [allRows, dashboardRows] = await Promise.all([
        conn.query<Record<string, unknown>>(`SELECT * FROM ${meta.tableName}`),
        conn.query<Record<string, unknown>>("SELECT id, title, widgets FROM dashboard_page"),
      ]);
      const affected = allRows.filter((row) => row[fieldKey] !== undefined && row[fieldKey] !== null);
      const blockers = dashboardRows.flatMap((row) => dashboardDependsOnField(row, meta.tableName, fieldKey)
        ? [{
            kind: "dashboard-view" as const,
            id: String(row.id),
            label: typeof row.title === "string" ? row.title : String(row.id),
          }]
        : []);
      const transientDependencies: string[] = [];
      if ((query.filters ?? []).some((item) => item.key === fieldKey)) transientDependencies.push("filter");
      if ((query.sorts ?? []).some((item) => item.key === fieldKey)) transientDependencies.push("sort");
      if (query.groupBy === fieldKey) transientDependencies.push("group");
      const plan: FieldRemovalPlan & { schemaFingerprint: string } = {
        token: crypto.randomUUID(),
        fieldKey,
        fieldLabel: column.label,
        affectedRecordCount: affected.length,
        sampleValues: affected.slice(0, 3).map((row) => recordValueToString(row[fieldKey])),
        transientDependencies,
        blockers,
        schemaFingerprint: JSON.stringify(columns),
      };
      removalPlans.set(plan.token, plan);
      const { schemaFingerprint: _, ...publicPlan } = plan;
      return { ok: true, value: publicPlan };
    } catch (cause) {
      return { ok: false, error: classifyRuntimeError(cause) };
    }
  }

  async function confirmFieldRemoval(token: string): Promise<RuntimeResult<GridColumnDef[]>> {
    const closed = ensureOpen();
    if (closed) return closed as RuntimeResult<GridColumnDef[]>;
    const plan = removalPlans.get(token);
    removalPlans.delete(token);
    if (!plan || plan.schemaFingerprint !== JSON.stringify(columns)) {
      return { ok: false, error: runtimeError("conflict", editorRuntime().expiredCheck, false) };
    }
    if (plan.blockers.length) {
      return {
        ok: false,
        error: { ...runtimeError("conflict", editorRuntime().viewCount(plan.blockers.length), false), writeIssue: { code: "field-in-use" } },
      };
    }
    return performFieldUpdate(
      columns.filter((column) => column.key !== plan.fieldKey),
      new Map([[plan.fieldKey, plan.affectedRecordCount]]),
    );
  }

  async function setQuery(next: ViewParams): Promise<RuntimeResult<void>> {
    const closed = ensureOpen();
    if (closed) return closed;
    query = cloneView(next);
    // 改筛选/排序只改变窗口，不改变已有的全表历史值证据。
    await refresh(false);
    return error ? { ok: false, error } : { ok: true, value: undefined };
  }

  async function close(options?: { retirePending: true }): Promise<void> {
    if (options?.retirePending && !retired) {
      retired = true;
      cancelPendingWriteRetries(conn);
    }
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (status === "closed") return;
      status = "closing";
      legacyPresence?.close();
      writeReadback.abort();
      emit();
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      unsubscribeLive?.();
      unsubscribeLive = null;
      await Promise.allSettled([schemaTail, ...recordTails.values()]);
      status = "closed";
      emit();
    })();
    return closePromise;
  }

  // 先建立 LIVE 并缓冲，再查询快照，消除 load→subscribe 变更窗口。
  unsubscribeLive = await conn.liveTable(meta.tableName, onLive, {
    onPaused() {
      legacyPresence?.pause();
      liveRevision++;
      liveBuffer = [];
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
    },
    onSubscribed(resumed) {
      if (!resumed) return;
      legacyPresence?.resume();
      const revision = liveRevision;
      void Promise.resolve(refreshPromise).then(() => {
        if (revision === liveRevision) scheduleRefresh();
      });
    },
  });
  await refresh();
  const openedSnapshot = snapshot();
  if (openedSnapshot.status === "error") {
    unsubscribeLive?.();
    unsubscribeLive = null;
    status = "closed";
    throw new Error(openedSnapshot.error?.message ?? editorRuntime().tableOpenFailed);
  }

  return {
    get snapshot() { return snapshot(); },
    setQuery,
    refresh,
    bulk,
    updateRecords,
    promoteDraft,
    importCsvRows,
    scanAllRecords,
    watchLegacyCreditorPresence,
    planRecordFieldRepair,
    confirmRecordFieldRepair,
    deleteRecords,
    updateFields,
    planCalendarFormat,
    confirmCalendarFormat,
    clearCalendarFormatPreview,
    planFieldRemoval,
    confirmFieldRemoval,
    close,
  };
}

async function scanFingerprint(conn: Pick<SurrealConn, "query">, tableName: string): Promise<string> {
  const [countRows, latestRows] = await Promise.all([
    conn.query<{ total?: unknown }>("SELECT count() AS total FROM type::table($tb) GROUP ALL", { tb: tableName }),
    conn.query<{ updated_at?: unknown }>("SELECT updated_at FROM type::table($tb) ORDER BY updated_at DESC LIMIT 1", { tb: tableName }),
  ]);
  return `${String(countRows[0]?.total ?? 0)}:${String(latestRows[0]?.updated_at ?? "")}`;
}

async function loadImportReceipt(
  conn: Pick<SurrealConn, "query">,
  batch: NonNullable<ImportCsvRowsInput["batch"]>,
  rowNumber: number,
): Promise<StoredImportBatchRow | null> {
  const rows = await conn.query<StoredImportBatchRow>(
    "SELECT status, target_record FROM import_batch_row WHERE batch = $batch AND sheet_name = $sheetName AND source_row_number = $rowNumber LIMIT 1",
    { batch: toRecordId(batch.id), sheetName: batch.sheetName, rowNumber },
  );
  return rows[0] ?? null;
}

async function persistImportReceipt(
  writer: Pick<SurrealConn, "query"> | { query: SurrealTransactionWriter["query"] },
  batch: NonNullable<ImportCsvRowsInput["batch"]>,
  rowNumber: number,
  receipt: {
    status: "success" | "rejected" | "outcome_unknown";
    targetRecord?: unknown;
    targetUpdatedAt?: unknown;
    field?: string;
    reason?: string;
    sourceCells?: string[];
  },
): Promise<void> {
  // 网络失败后补记「未知」不能覆盖一个已经提交的成功回执；
  // 未知也不能降级成可重试失败，只有真实成功事务可以收口。
  const keep = '(status = "success" OR (status = "outcome_unknown" AND $status != "success"))';
  const persisted = await writer.query<StoredImportBatchRow>(
    `INSERT INTO import_batch_row {
      batch: $batch,
      sheet_name: $sheetName,
      source_row_number: $rowNumber,
      status: $status,
      target_record: $targetRecord,
      target_updated_at: $targetUpdatedAt,
      field: $field,
      reason: $reason,
      source_cells: $sourceCells
    } ON DUPLICATE KEY UPDATE
      target_record = IF ${keep} THEN target_record ELSE $targetRecord END,
      target_updated_at = IF ${keep} THEN target_updated_at ELSE $targetUpdatedAt END,
      field = IF ${keep} THEN field ELSE $field END,
      reason = IF ${keep} THEN reason ELSE $reason END,
      source_cells = IF ${keep} THEN source_cells ELSE $sourceCells END,
      updated_at = IF ${keep} THEN updated_at ELSE time::now() END,
      status = IF ${keep} THEN status ELSE $status END
    RETURN AFTER`,
    mapNullsToSurrealNone({
      batch: toRecordId(batch.id),
      sheetName: batch.sheetName,
      rowNumber,
      status: receipt.status,
      targetRecord: receipt.targetRecord ?? null,
      targetUpdatedAt: receipt.targetUpdatedAt ?? null,
      field: receipt.field ?? null,
      reason: receipt.reason ?? null,
      sourceCells: receipt.sourceCells ?? null,
    }),
  );
  if (receipt.status === "success" &&
    (!Array.isArray(persisted) || persisted.length !== 1 || persisted[0]?.status !== "success" ||
      !recordIdentityEquals(persisted[0]?.target_record, receipt.targetRecord))) {
    throw new Error(WORKBOOK_WRITE_UNCONFIRMED);
  }
}

export function stableImportRecordKey(batchId: string, sheetName: string, rowNumber: number): string {
  // hash 只对 batchId+sheetName 取（同批常量），rowNumber 零填充作后缀：
  // id 字典序 == CSV 行序（ORDER BY id ASC 的默认行序才正确）。
  // 历史格式把 rowNumber 混入 hash，行序实际上按随机 hash 排（CSV 行序病的根因）。
  const source = `${batchId}\u0000${sheetName}`;
  let left = 2166136261;
  let right = 2166136261 ^ 0x9e3779b9;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    left ^= code;
    left = Math.imul(left, 16777619);
    right ^= code + index;
    right = Math.imul(right, 2246822519);
  }
  const digest = [left, right]
    .map((hash) => (hash >>> 0).toString(16).padStart(8, "0"))
    .join("");
  return `import_${digest}_${String(rowNumber).padStart(10, "0")}`;
}

function relaxedImportText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/gu, "");
}

async function loadRuntimeMeta(
  conn: SurrealConn,
  workbookId: string,
  dataTableId: string,
): Promise<RuntimeMeta> {
  const rows = await conn.query<StoredDataTable>(
    "SELECT * FROM sheet WHERE id = $dataTable AND workbook = $workbook",
    { dataTable: toRecordId(dataTableId), workbook: toRecordId(workbookId) },
  );
  const row = rows[0];
  if (!row || typeof row.table_name !== "string" || !row.table_name) {
    throw new Error(editorRuntime().wrongWorkbook);
  }
  if (!SAFE_IDENTIFIER.test(row.table_name)) {
    throw new Error(editorRuntime().invalidTableId);
  }
  const columns = (row.column_defs ?? []).map(storedColumnToDTO);
  const seen = new Set<string>();
  for (const column of columns) {
    // 既校验 DDL 标识符，也校验 field type / reference target 等持久化 schema。
    buildSurrealFieldSchema(column, columns);
    if (seen.has(column.key)) throw new Error(editorRuntime().duplicateTableField(column.key));
    seen.add(column.key);
  }
  return {
    id: String(row.id) as RecordIdString,
    label: typeof row.label === "string" ? row.label : "",
    tableName: row.table_name,
    columns,
  };
}

function recordToGrid(record: Record<string, unknown>, columns: GridColumnDef[]): GridRow {
  const known = new Set(columns.map((column) => column.key));
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (SYSTEM_FIELDS.has(key) || !known.has(key)) continue;
    values[key] = recordValueToString(value);
  }
  return { id: String(record.id) as RecordIdString, values };
}

function validateValues(
  values: Record<string, unknown>,
  columns: GridColumnDef[],
): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  for (const column of columns) {
    const fieldErrors = validateGridFieldValue(values[column.key], column);
    if (fieldErrors.length) errors[column.key] = fieldErrors;
  }
  return errors;
}

function coerceValues(values: Record<string, unknown>, columns: GridColumnDef[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((column) => [
    column.key,
    coerceGridFieldValue(values[column.key], column),
  ]));
}

function coercePatchValues(
  values: Record<string, unknown>,
  columns: GridColumnDef[],
): Record<string, unknown> {
  const columnByKey = new Map(columns.map((column) => [column.key, column]));
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const column = columnByKey.get(key);
    return column?.fieldType === "formula" ? [] : [[key, coerceGridFieldValue(value, column)]];
  }));
}

/** UPDATE 必须保留 null，再在 SDK 边界映射为 NONE；create 才省略 nullish。 */
function prepareRecordPatch(
  values: Record<string, unknown>,
  columns: GridColumnDef[],
): Record<string, unknown> {
  const columnByKey = new Map(columns.map((column) => [column.key, column]));
  return Object.fromEntries(Object.entries(values).map(([key, value]) => {
    const column = columnByKey.get(key);
    return [key, column ? wrapRecordField(value, column) : value];
  }));
}

function changedValues(
  previous: Record<string, unknown>,
  requested: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(requested).filter(([key, value]) => !sameValue(previous[key], value)));
}

function validateExistingRows(
  rows: Record<string, unknown>[],
  previousColumns: GridColumnDef[],
  nextColumns: GridColumnDef[],
): string | null {
  const previousByKey = new Map(previousColumns.map((column) => [column.key, column]));
  for (const column of nextColumns) {
    const previous = previousByKey.get(column.key);
    for (const row of rows) {
      const raw = previous?.fieldType === "formula" ? undefined : recordValueToString(row[column.key]);
      if (raw == null && !column.required) continue;
      if (previous && storageFamily(previous) !== storageFamily(column) && !strictlyMatches(raw, column)) {
        return editorRuntime().incompatibleType(column.label);
      }
      const errors = validateGridFieldValue(raw, column);
      if (errors.length) return editorRuntime().incompatibleValue(column.label, errors[0]);
    }
  }
  return null;
}

function storageFamily(column: GridColumnDef): string {
  if (column.fieldType === "text" || column.fieldType === "single_select") return "string";
  if (column.fieldType === "number" || column.fieldType === "decimal") return "number";
  return column.fieldType;
}

function strictlyMatches(value: unknown, column: GridColumnDef): boolean {
  if (value == null) return !column.required;
  switch (storageFamily(column)) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "checkbox": return typeof value === "boolean";
    case "date": return value instanceof Date || !Number.isNaN(new Date(String(value)).getTime());
    case "reference": return typeof value === "string" && value.includes(":");
    default: return false;
  }
}

function filterDependencyKeys(view: ViewParams): Set<string> {
  return new Set((view.filters ?? []).map((filter) => filter.key));
}

function reconcileRecordOrder(previous: GridRow[], fetched: GridRow[]): GridRow[] {
  const existingIds = new Set(previous.map((row) => row.id));
  const byId = new Map(fetched.map((row) => [row.id, row]));
  const before = new Map<string, GridRow[]>();
  let newcomers: GridRow[] = [];
  for (const row of fetched) {
    if (existingIds.has(row.id)) {
      before.set(row.id, newcomers);
      newcomers = [];
    } else {
      newcomers.push(row);
    }
  }
  return previous.flatMap(({ id }) => {
    const row = byId.get(id);
    return row ? [...(before.get(id) ?? []), row] : [];
  }).concat(newcomers);
}

function pruneQuery(view: ViewParams, known: Set<string>): ViewParams {
  return {
    ...cloneView(view),
    filters: (view.filters ?? []).filter((filter) => known.has(filter.key)),
    sorts: (view.sorts ?? []).filter((sort) => known.has(sort.key)),
    hiddenFields: (view.hiddenFields ?? []).filter((key) => known.has(key)),
    groupBy: view.groupBy && known.has(view.groupBy) ? view.groupBy : null,
  };
}

function cloneView(view: ViewParams): ViewParams {
  return {
    ...view,
    filters: [...(view.filters ?? [])],
    sorts: [...(view.sorts ?? [])],
    hiddenFields: [...(view.hiddenFields ?? [])],
  };
}

function cloneColumn(column: GridColumnDef): GridColumnDef {
  return {
    ...column,
    options: column.options ? [...column.options] : undefined,
    constraints: column.constraints ? { ...column.constraints } : undefined,
  };
}

function cloneRow(row: GridRow): GridRow {
  return { id: row.id, values: { ...row.values } };
}

function cloneFieldErrors(errors?: Record<string, string[]>): Record<string, string[]> | undefined {
  return errors ? Object.fromEntries(Object.entries(errors).map(([key, value]) => [key, [...value]])) : undefined;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

/** 已知 dashboard widget spec 的保守依赖扫描；无法解析的结构不在此自动级联处理。 */
function dashboardDependsOnField(
  dashboard: Record<string, unknown>,
  tableName: string,
  fieldKey: string,
): boolean {
  const widgets = Array.isArray(dashboard.widgets) ? dashboard.widgets : [];
  return widgets.some((widget) => {
    if (!widget || typeof widget !== "object") return false;
    const spec = (widget as { spec?: unknown }).spec;
    if (!spec || typeof spec !== "object") return false;
    const sourceTables = (spec as { sourceTables?: unknown }).sourceTables;
    if (!Array.isArray(sourceTables) || !sourceTables.includes(tableName)) return false;
    return objectContainsExactValue(spec, fieldKey);
  });
}

function objectContainsExactValue(value: unknown, expected: string): boolean {
  if (value === expected) return true;
  if (Array.isArray(value)) return value.some((item) => objectContainsExactValue(item, expected));
  if (!value || typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).some((item) => objectContainsExactValue(item, expected));
}

function runtimeError(
  code: DataTableRuntimeErrorCode,
  message: string,
  retryable: boolean,
  fieldErrors?: Record<string, string[]>,
  quotaFailure?: QuotaFailure,
): DataTableRuntimeError {
  return {
    code,
    message,
    retryable,
    ...(fieldErrors ? { fieldErrors } : {}),
    ...(quotaFailure ? { quotaFailure } : {}),
  };
}

function quotaFailureMessage(failure: QuotaFailure): string {
  if (failure.kind === "exceeded") {
    return quotaExceededMessage(failure.violations);
  }
  if (failure.kind === "policy_changed") {
    return editorRuntime().quotaChanged;
  }
  if (failure.kind === "ledger_unavailable") {
    return editorRuntime().quotaRebuilding;
  }
  if (failure.kind === "generation_mismatch") {
    return editorRuntime().quotaRevision;
  }
  if (failure.kind === "policy_invalid" || failure.kind === "incompatible") {
    return editorRuntime().quotaUnavailable;
  }
  return failure.message ?? editorRuntime().quotaFailure;
}

function classifyError(
  cause: unknown,
  quotaViewer: QuotaFailureViewer,
): DataTableRuntimeError {
  if (cause instanceof RuntimeRetiredError) return runtimeError("closed", editorRuntime().tableClosed, false);
  if (extractNativeQuotaError(cause)) {
    const failure = mapQuotaFailure(cause, quotaViewer);
    const code =
      failure.kind === "exceeded"
        ? "quota-exceeded"
        : failure.kind === "policy_changed"
          ? "quota-policy-changed"
          : "quota-unavailable";
    return runtimeError(
      code,
      quotaFailureMessage(failure),
      failure.retryable,
      undefined,
      failure,
    );
  }
  if (cause instanceof InvisibleAfterInterruptedDelete) {
    return {
      ...runtimeError("outcome-unknown", writeIssueText({ code: "delete-unconfirmed" }, currentLocale.current), false),
      writeIssue: { code: "delete-unconfirmed" },
    };
  }
  const issue = issueFromWriteCause(cause);
  if (isImportWriteUnconfirmed(cause)) {
    return runtimeError("outcome-unknown", writeIssueText({ code: "unconfirmed" }, currentLocale.current), false);
  }
  // The display reason comes from a fixed catalog, never the database's message/ref.
  const code =
    issue.code === "write-denied" || issue.code === "session" ? "permission-denied" :
    issue.code === "schema" || issue.code === "field-missing" ? "validation" :
    issue.code === "stale" ? "conflict" :
    issue.code === "missing" ? "not-found" :
    issue.code === "network" || issue.code === "preflight-connection" || issue.code === "maintenance" ? "unavailable" :
    "unexpected";
  return {
    ...runtimeError(code, writeIssueText(issue, currentLocale.current), issue.code === "network"),
    // For generic denial, let the caller tell data-write and DDL apart.
    ...(issue.code === "write-denied" ? {} : { writeIssue: issue }),
  };
}

class RuntimeRetiredError extends Error {}
class RuntimeConflictError extends Error {}
class InvisibleAfterInterruptedDelete extends Error {}
