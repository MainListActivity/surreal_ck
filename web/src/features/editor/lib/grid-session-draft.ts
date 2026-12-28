/**
 * 表格单元格草稿捕获与恢复（P0 保全链）。
 *
 * 捕获（输入即写）：
 * - beforeeditstart 记下活动编辑的 rowId+columnKey+初始值；
 * - 编辑器内 input 事件（捕获相位）每次击键更新草稿；
 * - afteredit 只表示编辑器关闭，确认保存或 Escape 取消才清除。
 *
 * 恢复：
 * - 回填 = setCellEdit 重开编辑器（RevoGrid 公开 API），写入草稿文本；
 *   用户审阅后按 Enter 正常提交——不做隐式提交。
 * - 行被删/表不在时回填不可达，草稿内容仍在恢复中心可读可复制。
 */
import { currentDraftNamespace, currentRecordDraftRevision, loadDrafts, removeDraft, saveDraft, type DraftEntry } from "../../../lib/session-draft";
import { registerSessionPreserver } from "../../../lib/auth";

export interface GridActiveEditFreeze {
  rowId: string;
  columnKey: string;
  originalValue: unknown;
}

export interface GridDraftCaptureDeps {
  /** 当前 sheet（表）标识——草稿 key 的第一段。 */
  sheetId: () => string | null;
  /** 按可见行和列同时读取行标识和编辑前的值（draft 行也原样记，恢复定位不到就降级为可读文本）。 */
  cellAt: (rowIndex: number, key: string) => { rowId: string; value: unknown } | null;
  pagePath: () => string;
  /** 活动编辑器存在期间，调用方钉住当前 source 快照，避免 LIVE 行快照重绘覆盖输入框。 */
  onActiveChange?: (edit: GridActiveEditFreeze | null) => void;
  /** Since a new row may not yet have written the active field into its whole
   * row snapshot, explicitly report when the cell capture could not be saved. */
  onNewRecordPreservationFailure?: (failed: boolean) => void;
}

interface ActiveEdit {
  sheetId: string;
  rowId: string;
  columnKey: string;
  /** 进入编辑时的原始值——草稿与原始值相同即视为未修改，不留垃圾条目。 */
  originalText: string;
  /** 进入编辑时的类型化库值；提交时的数据库条件更新用它识别同格并发覆盖。 */
  originalValue: unknown;
  /** 进入编辑时刻钉住的命名空间——dot 口径：按捕获时身份与工作区固定。
   * 编辑中途切库/换号，本条草稿的写与清都仍落在捕获时的命名空间。 */
  namespace: string | null;
  recordSession: string | null;
}

function draftKey(sheetId: string, rowId: string, columnKey: string): string {
  return `${sheetId}/${rowId}/${columnKey}`;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : String(value);
}

/** 返回冲突时的当前文本。空串也可能是冲突，只有 null 表示可以直接回填。 */
export function gridDraftConflict(originalText: string | undefined, value: unknown): string | null {
  const current = asText(value);
  return originalText === current ? null : current;
}

type DraftGrid = HTMLElement & { setCellEdit?: (row: number, prop: string) => Promise<void> };

export function createGridDraftCapture(grid: DraftGrid, deps: GridDraftCaptureDeps) {
  let disposed = false;
  let active: ActiveEdit | null = null;
  let lastSubmitted: ActiveEdit | null = null;

  const persistActive = (text: string) => {
    const sheetId = active?.sheetId;
    if (!active || !sheetId) return;
    if (text === active.originalText) {
      const removed = removeDraft("grid-cell", draftKey(sheetId, active.rowId, active.columnKey), active.namespace);
      if (active.rowId.startsWith("__draft:")) deps.onNewRecordPreservationFailure?.(!removed);
      return;
    }
    const saved = saveDraft({
      kind: "grid-cell",
      key: draftKey(sheetId, active.rowId, active.columnKey),
      label: `grid-${sheetId}-${active.rowId}-${active.columnKey}`,
      value: {
        sheetId,
        rowId: active.rowId,
        columnKey: active.columnKey,
        text,
        // 进入编辑时的库值——回填冲突检测锚点：恢复时库值 ≠ originalText
        // 即「别人在我离开期间改过这格」，必须提示让用户选，不得静默覆盖。
        originalText: active.originalText,
      },
      pagePath: active.rowId.startsWith("__draft:") ? deps.pagePath().split("?")[0]! : deps.pagePath(),
      ...(active.rowId.startsWith("__draft:") ? { recordSession: active.recordSession } : {}),
    }, active.namespace);
    if (active.rowId.startsWith("__draft:")) deps.onNewRecordPreservationFailure?.(!saved);
  };

  const notifyActive = () => {
    deps.onActiveChange?.(active
      ? { rowId: active.rowId, columnKey: active.columnKey, originalValue: active.originalValue }
      : null);
  };

  const clearActive = (submitted = false) => {
    const sheetId = active?.sheetId;
    if (!submitted && active && sheetId) {
      const removed = removeDraft("grid-cell", draftKey(sheetId, active.rowId, active.columnKey), active.namespace);
      if (active.rowId.startsWith("__draft:")) deps.onNewRecordPreservationFailure?.(!removed);
    }
    lastSubmitted = submitted ? active : null;
    active = null;
    notifyActive();
  };

  function captureCell(rowIndex: number, prop: string): ActiveEdit | null {
    const sheetId = deps.sheetId();
    const cell = deps.cellAt(rowIndex, prop);
    if (!cell || !sheetId) return null;
    return {
      sheetId,
      rowId: cell.rowId,
      columnKey: prop,
      originalText: asText(cell.value),
      originalValue: cell.value,
      namespace: currentDraftNamespace(),
      recordSession: currentRecordDraftRevision(),
    };
  }

  const onBeforeEditStart = (event: Event) => {
    active = null;
    lastSubmitted = null;
    const detail = (event as CustomEvent<{ prop?: string | number; rowIndex?: number }>).detail;
    const rowIndex = typeof detail?.rowIndex === "number" ? detail.rowIndex : null;
    const prop = typeof detail?.prop === "string" || typeof detail?.prop === "number" ? String(detail.prop) : null;
    if (rowIndex === null || prop === null) {
      notifyActive();
      return;
    }
    active = captureCell(rowIndex, prop);
    notifyActive();
  };

  async function refill(rowIndex: number, payload: GridCellDraftPayload): Promise<boolean> {
    if (disposed || rowIndex < 0) return false;
    const edit = captureCell(rowIndex, payload.columnKey);
    if (!edit || edit.sheetId !== payload.sheetId || edit.rowId !== payload.rowId) return false;
    // setCellEdit 不触发 beforeeditstart。编辑器挂载成功后、首个 input 前接管。
    return reopenCellEditorWithDraft(grid, rowIndex, payload, () => {
      if (disposed || edit.namespace !== currentDraftNamespace() || deps.sheetId() !== edit.sheetId
        || deps.cellAt(rowIndex, edit.columnKey)?.rowId !== edit.rowId) return false;
      active = edit;
      notifyActive();
      return true;
    });
  }

  // 编辑器输入在捕获相位监听——RevoGrid 编辑器是 overlay input/textarea，
  // 每次击键即持久化，跳转快照最晚只落后一个按键。
  const onInput = (event: Event) => {
    if (!active) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) return;
    persistActive(target.value);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Safari 确认候选词时可能已结束 composition，但仍发送 229。
    const composing = event.isComposing || event.keyCode === 229;
    if (composing && event.target instanceof HTMLElement && event.target.closest("revogr-edit")) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && !composing && active) {
      // Escape = 放弃编辑——用户意图是丢弃，草稿不留（applyOnClose 的边界情况按提交处理）。
      clearActive();
    }
  };

  // afteredit 也可能由断线转只读触发。回执只能清掉提交当时的版本。
  function pendingDraft() {
    const edit = active ?? lastSubmitted;
    if (!edit?.namespace) return;
    const key = draftKey(edit.sheetId, edit.rowId, edit.columnKey);
    const read = () => loadDrafts("grid-cell", edit.namespace).find((item) => item.key === key);
    const entry = read();
    if (!entry) return;
    return {
      confirm() {
        const latest = read();
        if (latest?.updatedAt === entry.updatedAt && JSON.stringify(latest.value) === JSON.stringify(entry.value)) {
          removeDraft("grid-cell", key, edit.namespace);
        }
      },
    };
  }

  const onAfterEdit = () => {
    clearActive(true);
  };

  /** 提交事件读取进入编辑时的类型化值；active/lastSubmitted 双保险兼容监听注册顺序。 */
  const baseFor = (rowId: string, columnKey: string): { value: unknown } | null => {
    const candidate = active ?? lastSubmitted;
    return candidate?.rowId === rowId && candidate.columnKey === columnKey
      ? { value: candidate.originalValue }
      : null;
  };

  grid.addEventListener("beforeeditstart", onBeforeEditStart);
  grid.addEventListener("input", onInput, true);
  grid.addEventListener("keydown", onKeyDown, true);
  grid.addEventListener("afteredit", onAfterEdit);

  // 跳转移交保险：auth.refresh() 失败路径在跳转前同步跑 preserver——
  // 此刻再读一次编辑器 DOM 实况写草稿。连续捕获已覆盖击键级，本保险
  // 兜住「input 事件尚未派发就跳转」的最后窗口。
  const unregisterPreserver = registerSessionPreserver(() => {
    if (!active) return;
    const editor = grid.querySelector("revogr-edit input, revogr-edit textarea, .edit-frame input, .edit-frame textarea");
    if (editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) {
      persistActive(editor.value);
    }
  });

  function stop() {
    disposed = true;
    active = null;
    lastSubmitted = null;
    notifyActive();
    unregisterPreserver();
    grid.removeEventListener("beforeeditstart", onBeforeEditStart);
    grid.removeEventListener("input", onInput, true);
    grid.removeEventListener("keydown", onKeyDown, true);
    grid.removeEventListener("afteredit", onAfterEdit);
  }
  return { refill, baseFor, pendingDraft, stop };
}

export interface GridCellDraftPayload {
  sheetId: string;
  rowId: string;
  columnKey: string;
  text: string;
  /** 进入编辑时的库值（冲突检测锚点）；旧草稿可能缺失——缺失时按未知处理，同样要提示。 */
  originalText?: string;
}

export function parseGridCellDraft(entry: DraftEntry): GridCellDraftPayload | null {
  if (entry.kind !== "grid-cell" || !entry.value || typeof entry.value !== "object") return null;
  const value = entry.value as Record<string, unknown>;
  if (
    typeof value.sheetId !== "string" ||
    typeof value.rowId !== "string" ||
    typeof value.columnKey !== "string" ||
    typeof value.text !== "string"
  ) {
    return null;
  }
  return {
    sheetId: value.sheetId,
    rowId: value.rowId,
    columnKey: value.columnKey,
    text: value.text,
    ...(typeof value.originalText === "string" ? { originalText: value.originalText } : {}),
  };
}

/**
 * 回填：在网格里定位 rowId 对应行，重开编辑器并写入草稿文本。
 * 返回是否定位成功——行被删除或不可见时调用方降级为「内容可复制」。
 */
async function reopenCellEditorWithDraft(
  grid: DraftGrid,
  rowIndex: number,
  payload: GridCellDraftPayload,
  begin: () => boolean,
): Promise<boolean> {
  if (rowIndex < 0 || typeof grid.setCellEdit !== "function") return false;
  await grid.setCellEdit(rowIndex, payload.columnKey);
  // 编辑器 overlay 挂载是异步的——轮询短暂窗口。
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const input = grid.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      "revogr-edit input, revogr-edit textarea, .edit-frame input, .edit-frame textarea, revogr-data input, revogr-data textarea",
    );
    if (input) {
      if (!begin()) return false;
      input.value = payload.text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      return true;
    }
  }
  return false;
}
