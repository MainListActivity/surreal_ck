<script lang="ts">
  import { cellsReady } from "../../../lib/startup-rum";
  import { isCreditorSubjectType, professionalOptionLabel } from "../../../lib/professional-field-label";
  import { editorCatalog } from "../../../lib/i18n/editor";
  import { mount, onDestroy, onMount, unmount } from "svelte";
  import type { ColumnRegular, RevoGridCustomEvent } from "@revolist/svelte-datagrid";
  import { RevoGrid } from "@revolist/svelte-datagrid";
  import type { CellTemplateProp, RowHeaders } from "@revolist/revogrid";
  import { PASTE_ADD_ROWS_PLUGINS, pastedText } from "../paste-add-rows-plugin";
  import { ExternalLink, Copy, ArrowUp, ArrowDown, Link, Trash2, Settings, Eye } from "@lucide/svelte";
  import RecordPicker from "../components/DeferredRecordPicker.svelte";
  import ReferenceCell from "../components/ReferenceCell.svelte";
  import { editorStore } from "../../../lib/editor-store.svelte";
  import { getWorkspaceRecoveryNotice, getWorkspaceWriteStatus } from "../../../lib/workspace-store.svelte";
  import { editorUi } from "../lib/editor-ui.svelte";
  import { isInsideEditorPopupTarget } from "../lib/editor-ui";
  import { canWriteEntityData as canWriteEntityDataFn, canWriteSharedStructure as canWriteSharedStructureFn } from "../../../lib/permissions.svelte";
  import { getFieldTypeIconPaths, getFieldTypeMeta } from "../lib/field-type-meta";
  import { runEditorMutation } from "../lib/editor-structure.svelte";
  import { isBlankFieldValue } from "../lib/field-display";
  import type { GridColumnDef, RecordIdString } from "@surreal-ck/shared/dto";
  import { calendarDateGroupKey, CALENDAR_DATE_REVIEW, CALENDAR_DATE_EMPTY, formatDateValue, isCalendarDateFormat } from "@surreal-ck/shared/date-format";
  import { createCreditorSubjectEditor } from "../lib/creditor-subject-editor";
  import { CalendarDateEditor } from "../lib/calendar-date-editor";
  import { formatGridNumber } from "../lib/number-display";
  import { createGridDraftCapture, gridDraftConflict, parseGridCellDraft, type GridActiveEditFreeze, type GridCellDraftPayload } from "../lib/grid-session-draft";
  import { currentDraftNamespace, loadDrafts, removeDraft, type DraftEntry } from "../../../lib/session-draft";

  const copy = $derived($editorCatalog.messages);
  const tableName = $derived(editorStore.sheets.find((sheet) => sheet.id === editorStore.activeSheetId)?.tableName);

  // ── 范围裁定 ──────────────────────────────────────────────────
  //  - 引用单元格（07e）：ReferenceCell 徽章展示目标记录展示值 + RecordPicker 内联编辑器。
  //  - 纯日期单元格：统一日历日展示，沿用 TextEditor 的输入及保存链。

  /** RevoGrid 引用单元格编辑器：在单元格内挂载 RecordPicker 组件并自动展开。 */
  function createReferenceEditor(column: GridColumnDef) {
    return class ReferenceEditor {
      host: HTMLDivElement | null = null;
      app: ReturnType<typeof mount> | null = null;
      currentValue: RecordIdString | RecordIdString[] | null = null;
      editCell?: { val?: unknown };
      save: (value: unknown, preventFocus?: boolean) => void;
      close: (focusNext?: boolean) => void;

      constructor(
        _col: unknown,
        save: (value: unknown, preventFocus?: boolean) => void,
        close: (focusNext?: boolean) => void,
      ) {
        this.save = save;
        this.close = close;
      }

      coerceValue(input: unknown): RecordIdString | RecordIdString[] | null {
        if (input == null || input === "") return null;
        if (Array.isArray(input)) {
          const ids = input.filter((v): v is string => typeof v === "string" && v.length > 0) as RecordIdString[];
          return column.referenceMultiple ? (ids.length ? ids : null) : (ids[0] ?? null);
        }
        if (typeof input === "string") return column.referenceMultiple ? [input as RecordIdString] : (input as RecordIdString);
        return null;
      }

      componentDidRender() {
        if (!this.host || this.app) return;
        if (!column.referenceTable) {
          this.close(true);
          return;
        }
        this.app = mount(RecordPicker, {
          target: this.host,
          props: {
            value: this.currentValue,
            table: column.referenceTable,
            displayKey: column.referenceDisplayKey,
            multiple: Boolean(column.referenceMultiple),
            openOnMount: true,
            fullWidth: true,
            ariaLabel: column.label,
            onChange: (next: RecordIdString | RecordIdString[] | null) => {
              this.currentValue = next;
              this.save(next, true);
            },
            onClose: () => {
              this.close(true);
            },
          },
        });
      }

      beforeDisconnect() {
        if (this.app) {
          unmount(this.app);
          this.app = null;
        }
      }

      render(h: (tag: string, props?: Record<string, unknown>) => unknown, extra: { model?: Record<string, unknown> } = {}) {
        const initial = this.editCell?.val ?? extra?.model?.[column.key];
        this.currentValue = this.coerceValue(initial);
        return h("div", {
          class: "grid-reference-editor-host",
          ref: (el: HTMLDivElement | null) => { this.host = el; },
        });
      }
    };
  }

  /**
   * 在单元格 DOM 内挂载 ReferenceCell 组件。RevoGrid 的 cellTemplate 支持函数式 vnode + ref 回调。
   * displayKey 传列定义的 referenceDisplayKey——否则引用徽章只能显示内部记录 id（JJI-010）。
   */
  function mountReferenceCellInto(host: HTMLElement, ids: RecordIdString[], displayKey?: string): () => void {
    const app = mount(ReferenceCell, { target: host, props: { ids, ...(displayKey ? { displayKey } : {}) } });
    return () => unmount(app);
  }

  type RowMenuState = {
    open: boolean;
    rowId: RecordIdString | null;
    x: number;
    y: number;
    insertAboveCount: number;
    insertBelowCount: number;
  };

  let rowMenu = $state<RowMenuState>({
    open: false,
    rowId: null,
    x: 0,
    y: 0,
    insertAboveCount: 1,
    insertBelowCount: 1,
  });

  const tableView = $derived(editorStore.tableViewAdapter);
  const groupKey = $derived(editorStore.viewParams.groupBy ?? null);
  const canWriteEntityData = $derived(canWriteEntityDataFn());
  const blockedColumnHint = $derived(getWorkspaceWriteStatus() === "lapsed" ? copy.expiredAddField : copy.onlyAdminCanAddFields);
  const canWriteSharedStructure = $derived(canWriteSharedStructureFn());

  type GridSourceRow = Record<string, unknown> & {
    _id: string;
    _isGroup?: boolean;
    _rowNumber?: number | null;
  };

  // Each RevoGrid viewport numbers its own columns from zero.
  function visibleColumn(cell: HTMLElement) {
    const viewport = cell.closest("revogr-viewport-scroll");
    if (!viewport?.matches(".rgCol, .colPinStart")) return;
    const index = Number(cell.getAttribute("data-rgcol"));
    return tableView.visibleColumns[index + (pinned && viewport.classList.contains("rgCol") ? 1 : 0)];
  }

  function editableCell(cell: HTMLElement) {
    const row = gridSource[Number(cell.getAttribute("data-rgrow"))];
    const column = visibleColumn(cell);
    return canWriteEntityData && isGridRecordRow(row) && !!column && column.fieldType !== "formula";
  }

  function isGridRecordRow(row: GridSourceRow | undefined): boolean {
    return !!row && !row._isGroup;
  }

  /** 在右侧详情面板展开某行记录（行首展开图标 + 行菜单「展开记录」共用）。 */
  function openRecordDetail(rowId: RecordIdString) {
    editorUi.selectRow(rowId);
    editorUi.panelOpen = true;
  }

  const rowHeaderColumn = $derived<RowHeaders>({
    prop: "__row_header__",
    size: 56,
    readonly: true,
    sortable: false,
    resizable: false,
    columnTemplate: () => "",
    cellTemplate: (h, props: CellTemplateProp) => {
      const row = props.model as GridSourceRow;
      if (row?._isGroup) return "";

      const label = String(row?._rowNumber ?? props.rowIndex + 1);
      const rowId = typeof row?._id === "string" ? row._id : null;

      // 行首悬停态：默认显示行号，鼠标悬停行首单元格时行号淡出、展开图标淡入。
      return h("div", { class: { "grid-row-head": true } }, [
        h("span", { class: { "grid-row-head__num": true } }, label),
        rowId
          ? h(
              "button",
              {
                class: { "grid-row-head__expand": true },
                type: "button",
                title: copy.expandDetails,
                "aria-label": copy.expandDetails,
                onClick: (event: MouseEvent) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openRecordDetail(rowId as RecordIdString);
                },
              },
              h(
                "svg",
                {
                  width: 15,
                  height: 15,
                  viewBox: "0 0 24 24",
                  fill: "none",
                  stroke: "currentColor",
                  "stroke-width": 2,
                  "stroke-linecap": "round",
                  "stroke-linejoin": "round",
                  "aria-hidden": "true",
                },
                [
                  h("path", { d: "M15 3h6v6" }),
                  h("path", { d: "M10 14 21 3" }),
                  h("path", { d: "M9 21H3v-6" }),
                  h("path", { d: "M3 21l7-7" }),
                ],
              ),
            )
          : null,
      ]);
    },
  });

  let activeGridEdit = $state<GridActiveEditFreeze | null>(null);
  let frozenGridSourceWhileEdit: GridSourceRow[] | null = null;

  /** 分组开启时按分组键插入分组分隔行，方便用户在表格内直接看见分组归属。 */
  const gridSource = $derived<GridSourceRow[]>(
    (() => {
      // 编辑器打开期间不能把新 source 数组交给 RevoGrid：source 重设会重建编辑 overlay，
      // 把用户尚未提交的输入重置成库值。编辑结束后下一个派生周期自然补齐 LIVE 差异。
      if (activeGridEdit && frozenGridSourceWhileEdit) return frozenGridSourceWhileEdit;
      const rows = tableView.visibleRows.map((row) => ({ _id: row.id, ...row.values })) as GridSourceRow[];
      const out: GridSourceRow[] = [];
      let rowNumber = 0;

      if (!groupKey) {
        for (const row of rows) {
          rowNumber += 1;
          out.push({ ...row, _rowNumber: rowNumber });
        }
      } else {
        const groupColumn = tableView.getColumn(groupKey);
        const groupIsCalendarDate = groupColumn?.fieldType === "date" && isCalendarDateFormat(groupColumn.dateFormat);
        const dateKeyOf = (row: GridSourceRow) => calendarDateGroupKey(row[groupKey]);
        const sortKeyOf = (row: GridSourceRow) => groupIsCalendarDate ? dateKeyOf(row) : String(row[groupKey] ?? "");
        const sorted = rows.slice().sort((a, b) => {
          const x = sortKeyOf(a), y = sortKeyOf(b);
          return groupIsCalendarDate ? (x < y ? -1 : x > y ? 1 : 0) : x.localeCompare(y);
        });

        let lastGroup: string | undefined;
        for (const row of sorted) {
          const g = groupIsCalendarDate ? dateKeyOf(row) : String(row[groupKey] ?? copy.ungrouped);
          if (g !== lastGroup) {
            const label = groupIsCalendarDate
              ? g === CALENDAR_DATE_REVIEW ? copy.calendarDateReview
                : g === CALENDAR_DATE_EMPTY ? copy.ungrouped : formatDateValue(g, groupColumn?.dateFormat) : professionalOptionLabel(tableName, groupKey, g, $editorCatalog.language);
            out.push({ _id: `__group:${g}`, _isGroup: true, _rowNumber: null, [groupKey]: `▸ ${label}` });
            lastGroup = g;
          }
          rowNumber += 1;
          out.push({ ...row, _rowNumber: rowNumber });
        }
      }

      return out;
    })(),
  );

  const GRID_COLUMN_WIDTH = 160;
  const GRID_ROW_HEADER_WIDTH = 56;
  const GRID_HEADER_HEIGHT = 45;
  let viewportWidth = $state(1440);
  let hostContent = $state<DOMRectReadOnly>();
  let freezeFirst = $state(false);
  const canFreeze = $derived(viewportWidth <= 960 && tableView.visibleColumns.length > 1);
  const pinned = $derived(canFreeze && freezeFirst);
  function trackFirstColumn(event: Event & { currentTarget: HTMLDivElement }) {
    const wrap = event.currentTarget;
    // The outer sheet scrolls. Collapse the row gutter before pinning the first field.
    const inset = GRID_ROW_HEADER_WIDTH + 8 + 1; // mobile padding and card border
    wrap.style.setProperty("--pin-x", Math.max(0, wrap.scrollLeft - inset) + "px");
  }
  const gridRowHeight = $derived(viewportWidth <= 960 ? 40 : 36);
  const addFieldWidth = $derived(viewportWidth <= 960 ? 72 : 56);
  const ADD_ROW_HEIGHT = 52;

  let columnWidths = $state<Record<string, number>>({});

  function addField(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (!canWriteSharedStructure) {
      editorStore.blockAddField();
      return;
    }
    editorUi.openNewFieldEditor();
  }

  const addFieldColumn = $derived<ColumnRegular>({
    prop: "__add_field__",
    name: "",
    size: addFieldWidth,
    minSize: addFieldWidth,
    maxSize: addFieldWidth,
    pin: "colPinEnd",
    readonly: true,
    sortable: false,
    filter: false,
    cellTemplate: () => "",
    columnTemplate: (h) =>
      h(
        "button",
        {
          class: {
            "grid-add-field-header": true,
          },
          type: "button",
          title: canWriteSharedStructure ? copy.addColumn : blockedColumnHint,
          "aria-label": canWriteSharedStructure ? copy.addColumn : blockedColumnHint,
          disabled: editorStore.saving,
          onClick: addField,
        },
        h("span", { class: { "grid-add-field-header__icon": true }, "aria-hidden": "true" }, "+"),
      ),
  });

  // When frozen the add-field action moves above the grid, leaving room for the last field.
  const pinnedLimit = $derived(Math.max(80, Math.min(GRID_COLUMN_WIDTH, (hostContent?.width ?? 300) - GRID_COLUMN_WIDTH - 4)));
  function columnSize(key: string, index: number) {
    const size = columnWidths[key] ?? GRID_COLUMN_WIDTH;
    return pinned && index === 0 ? Math.min(size, pinnedLimit) : size;
  }

  const gridColumns = $derived<ColumnRegular[]>(
    [
      ...tableView.visibleColumns.map((col, index) => {
        const meta = getFieldTypeMeta(col.fieldType, copy);
        const iconPaths = getFieldTypeIconPaths(col.fieldType);
        const optionTable = tableName;
        const optionLocale = $editorCatalog.language;
        const base: ColumnRegular = {
          prop: col.key,
          name: col.label,
          readonly: col.fieldType === "formula",
          size: columnSize(col.key, index),
          ...(pinned && index === 0 ? { pin: "colPinStart" as const, maxSize: pinnedLimit } : {}),
          columnTemplate: (h) =>
            h(
              "span",
              { class: { "grid-header-cell": true }, title: `${col.label}（${meta.label}）` },
              [
                h(
                  "svg",
                  {
                    class: { "grid-header-cell__icon": true },
                    width: 14,
                    height: 14,
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": 1.8,
                    "stroke-linecap": "round",
                    "stroke-linejoin": "round",
                    "aria-hidden": "true",
                  },
                  iconPaths.map((d) => h("path", { d })),
                ),
                h("span", { class: { "grid-header-cell__label": true } }, col.label),
              ],
            ),
        };
        if (col.fieldType !== "date" && col.fieldType !== "reference") {
          // 未填写（null / undefined / 空串）与真实数值 0 分开显示：未填写显示「—」，
          // 与看板 / 画廊卡片同一口径（JJI-024）。真实 0 仍显示 0。
          base.cellTemplate = (h, props: CellTemplateProp) => {
            const raw = props.model?.[col.key];
            if (isBlankFieldValue(raw)) {
              return h("span", { class: { "grid-empty-cell": true }, title: copy.unfilled }, "—");
            }
            if (col.fieldType === "single_select" && typeof raw === "string") {
              // 选项按定义顺序取一组固定色调，同一选项在各行颜色一致，便于扫读状态。
              const index = col.options?.indexOf(raw) ?? -1;
              const tone = index < 0 ? "none" : String(index % 5);
              return h("span", { class: { "grid-option-pill": true, [`tone-${tone}`]: true } }, professionalOptionLabel(optionTable, col.key, raw, optionLocale));
            }
            if (col.fieldType === "number" || col.fieldType === "decimal" || col.fieldType === "formula") {
              return h("span", { class: { "grid-number-cell": true } }, formatGridNumber(raw));
            }
            return String(raw);
          };
        }
        if (col.fieldType === "single_select" && isCreditorSubjectType(optionTable, col.key)) base.editor = createCreditorSubjectEditor(optionLocale, col.label);
        if (col.fieldType === "date") {
          base.cellTemplate = (h, props: CellTemplateProp) => {
            const text = props.model?._isGroup ? String(props.model[col.key] ?? "")
              : formatDateValue(props.model?.[col.key], col.dateFormat, copy.calendarDateReview);
            return h("span", { title: text }, text);
          };
          if (isCalendarDateFormat(col.dateFormat)) base.editor = CalendarDateEditor;
        }
        if (col.fieldType === "reference") {
          base.cellTemplate = (h, props: CellTemplateProp) => {
            const raw = props.model?.[col.key];
            const ids: RecordIdString[] = Array.isArray(raw)
              ? raw.filter((v): v is string => typeof v === "string")
              : typeof raw === "string" && raw
                ? [raw]
                : [];
            if (!ids.length) return "";
            // 通过 ref 在挂载后把 ReferenceCell（展示目标记录展示值）挂进 host 元素。
            let release: (() => void) | undefined;
            return h("div", {
              class: { "grid-reference-cell-host": true },
              ref: (el: HTMLElement | null) => {
                if (!el) { release?.(); return; }
                const host = el as HTMLElement & { __refDispose?: () => void };
                host.__refDispose?.();
                const unmountCell = mountReferenceCellInto(host, ids, col.referenceDisplayKey);
                // 复用或移出视口都要卸载；旧 vnode 的迟到回调不能卸载新记录的组件。
                release = () => {
                  if (host.__refDispose !== release) return;
                  delete host.__refDispose;
                  unmountCell();
                };
                host.__refDispose = release;
              },
            });
          };
          base.editor = createReferenceEditor(col) as unknown as ColumnRegular["editor"];
        }
        return base;
      }),
      ...(pinned ? [] : [addFieldColumn]),
    ] satisfies ColumnRegular[],
  );

  const visibleGridRows = $derived(Math.max(gridSource.length, 8));
  const gridViewportWidth = $derived(
    GRID_ROW_HEADER_WIDTH +
      tableView.visibleColumns.reduce((sum, col, index) => sum + columnSize(col.key, index), 0) +
      (pinned ? 0 : addFieldWidth) +
      1,
  );
  // 保留全部已授权行及其下标，用于选择、分组、写入和 LIVE。大表只渲染视口附近的行。
  const windowRows = $derived(gridSource.length > 64);
  const sheetHeight = $derived(GRID_HEADER_HEIGHT + visibleGridRows * gridRowHeight + 1);
  const gridViewportHeight = $derived(windowRows
    ? Math.min(sheetHeight, Math.max(GRID_HEADER_HEIGHT + 3 * gridRowHeight, (hostContent?.height ?? 480) - ADD_ROW_HEIGHT))
    : sheetHeight);
  const tableStyle = $derived(`--grid-width:${gridViewportWidth}px; --grid-height:${gridViewportHeight}px; --add-row-height:${ADD_ROW_HEIGHT}px;`);

  let gridRef = $state<{
    getWebComponent: () => HTMLElement & {
      getFocused?: () => Promise<{ y?: number } | undefined>;
      getSource?: () => Promise<Array<Record<string, unknown>>>;
      refresh?: () => Promise<void> | void;
      rowHeaders?: RowHeaders | boolean;
    };
  } | null>(null);

  let cleanup: (() => void) | undefined;

  function syncRowHeaders() {
    const grid = gridRef?.getWebComponent();
    if (!grid) return;

    grid.rowHeaders = rowHeaderColumn;
    void grid.refresh?.();
  }

  // 回签恢复：挂载时快照本 sheet 的未保存草稿（live 捕获的草稿不在此列——
  // 恢复卡只呈现「上一次会话留下的」；回填重开编辑器后由捕获链继续追踪）。
  interface SheetDraftItem {
    entry: DraftEntry;
    payload: GridCellDraftPayload;
  }
  let sheetDrafts = $state<SheetDraftItem[]>([]);

  // 并行编辑冲突（老板裁决 2026-12-11）：「后到覆盖先到」不得静默——
  // 回填前库值 ≠ 草稿锚点（进入编辑时的库值），说明离开期间这格被别人改过，
  // 必须提示并让用户选：覆盖填入 / 保留库值丢弃草稿 / 取消。
  let draftConflict = $state<{ item: SheetDraftItem; currentText: string } | null>(null);

  let draftCapture: ReturnType<typeof createGridDraftCapture> | undefined;
  let newRecordCaptureUnsafe = $state(false);

  function conflictValueText(value: unknown): string {
    if (value === null || value === undefined || value === "") return copy.unfilled;
    if (Array.isArray(value)) return value.length ? value.map((item) => conflictValueText(item)).join(", ") : copy.unfilled;
    if (value instanceof Date) return formatDateValue(value, undefined);
    if (typeof value === "object") {
      try { return JSON.stringify(value); } catch { return String(value); }
    }
    return String(value);
  }

  async function doRefill(item: SheetDraftItem): Promise<void> {
    const rowIndex = gridSource.findIndex(
      (row) => isGridRecordRow(row) && typeof row._id === "string" && row._id === item.payload.rowId,
    );
    const reopened = await draftCapture?.refill(rowIndex, item.payload);
    if (reopened) {
      // 回填成功即移除恢复条目——编辑器里的内容已由 live 捕获接管。
      sheetDrafts = sheetDrafts.filter((x) => x !== item);
    }
  }

  async function refillDraft(item: SheetDraftItem): Promise<void> {
    const rowIndex = gridSource.findIndex(
      (row) => isGridRecordRow(row) && typeof row._id === "string" && row._id === item.payload.rowId,
    );
    const row = gridSource[rowIndex];
    if (rowIndex >= 0 && isGridRecordRow(row)) {
      const currentText = gridDraftConflict(item.payload.originalText, row[item.payload.columnKey]);
      // 锚点缺失（旧草稿）或库值已变——都要提示，不得静默覆盖。
      if (currentText !== null) {
        draftConflict = { item, currentText };
        return;
      }
    }
    await doRefill(item);
  }

  // 冲突选择：覆盖填入草稿
  async function conflictOverwrite(): Promise<void> {
    const pending = draftConflict;
    draftConflict = null;
    if (pending) await doRefill(pending.item);
  }

  // 冲突选择：保留库值，丢弃草稿
  function conflictKeepCurrent(): void {
    const pending = draftConflict;
    draftConflict = null;
    if (pending) discardDraft(pending.item);
  }

  // 冲突选择：取消（草稿保留，恢复条目不消失）
  function conflictCancel(): void {
    draftConflict = null;
  }

  function discardDraft(item: SheetDraftItem): void {
    removeDraft(item.entry.kind, item.entry.key);
    sheetDrafts = sheetDrafts.filter((x) => x !== item);
  }

  function loadSheetDrafts() {
    const sheetId = editorStore.activeSheetId;
    draftConflict = null;
    sheetDrafts = sheetId ? loadDrafts("grid-cell")
        .map((entry) => ({ entry, payload: parseGridCellDraft(entry) }))
        .filter((x): x is SheetDraftItem => x.payload !== null && x.payload.sheetId === sheetId) : [];
  }
  $effect(loadSheetDrafts);
  // 已有行粘贴绕过单格编辑器的草稿捕获。临时保留原始输入而非整表；
  // 成功行可能已经提交，只有手工核对，不能提供「整批重试」。
  let failedPaste = $state<{ sheet: string; text: string } | null>(null);
  $effect(() => {
    if (failedPaste && failedPaste.sheet !== editorStore.activeSheetId) failedPaste = null;
  });

  onMount(() => {
    const grid = gridRef?.getWebComponent();
    if (!grid) return;
    syncRowHeaders();

    let pasted: { sheet: string; namespace: string | null; text: string } | undefined;
    const beforePaste = (event: Event) => {
      const detail = (event as CustomEvent<{ parsed?: unknown[][] }>).detail;
      const parsed = detail?.parsed;
      const sheet = editorStore.activeSheetId;
      pasted = parsed?.length && sheet ? { sheet, namespace: currentDraftNamespace(), text: pastedText(parsed) } : undefined;
      if (parsed?.length) {
        editorUi.clipboardStatus = { code: "pasteDetected", rows: parsed.length, columns: parsed[0]?.length ?? 0 };
      }
    };

    const afterPaste = async () => {
      const input = pasted;
      pasted = undefined;
      if (!canWriteEntityData) {
        editorUi.clipboardStatus = { code: "pasteReadOnly" };
        return;
      }
      editorUi.clipboardStatus = { code: "pasteSaving" };
      const next = await grid.getSource?.();
      if (next?.length) {
        // 粘贴溢出行：插件在内部 store 补的裸行没有 _id。此时 getSource 已捕获粘贴值，
        // 再在 store 末尾补建同数草稿并把 id 回填给溢出行（顺序一一对应），
        // diff 即可认领为新草稿，走既有校验/晋升通道。两阶段无竞态。
        const overflowRows = next.filter((r) => r && r._id == null && !r._isGroup);
        if (overflowRows.length) {
          const ids = tableView.actions.insertBlankRows(null, overflowRows.length, "end");
          overflowRows.forEach((row, index) => {
            if (ids[index]) row._id = ids[index];
          });
        }
        const ok = await runEditorMutation(() => tableView.actions.saveFromSource(next.filter((r) => !r._isGroup)));
        if (!ok && input && input.sheet === editorStore.activeSheetId && input.namespace === currentDraftNamespace()) {
          failedPaste = { sheet: input.sheet, text: input.text };
        }
        editorUi.clipboardStatus = ok ? { code: "saved" } : { code: "pasteSaveFailed", detail: editorStore.saveError };
      }
    };

    const onCellMouseDown = (event: Event) => {
      const mouseEvent = event as MouseEvent;
      if (mouseEvent.button !== 0) return; // 仅左键单击
      const path = typeof mouseEvent.composedPath === "function" ? mouseEvent.composedPath() : [];
      const dataCell = path.find((node) => node instanceof HTMLElement && node.classList.contains("rgCell"));
      if (!(dataCell instanceof HTMLElement)) return;
      const rawRow = dataCell.getAttribute("data-rgRow");
      const rowIndex = rawRow ? Number(rawRow) : Number.NaN;
      if (!Number.isInteger(rowIndex)) return;
      const sourceRow = gridSource[rowIndex];
      if (!isGridRecordRow(sourceRow)) return;
      const rowId = typeof sourceRow._id === "string" ? sourceRow._id : null;
      if (!rowId) return;
      tableView.actions.selectRow(rowId as RecordIdString);
    };

    const onContextMenu = (event: Event) => {
      const mouseEvent = event as MouseEvent;
      const path = typeof mouseEvent.composedPath === "function" ? mouseEvent.composedPath() : [];

      const headerCell = path.find((node) => node instanceof HTMLElement && node.classList.contains("rgHeaderCell"));
      if (headerCell instanceof HTMLElement) {
        const isResizeHandle = path.some((node) => node instanceof HTMLElement && node.classList.contains("resizable"));
        if (isResizeHandle) return;
        const rawIndex = headerCell.getAttribute("data-rgCol");
        const index = rawIndex ? Number(rawIndex) : Number.NaN;
        if (!Number.isInteger(index)) return;
        const column = visibleColumn(headerCell);
        if (!column) return;
        mouseEvent.preventDefault();
        mouseEvent.stopPropagation();
        editorUi.openFieldMenu(column.key, mouseEvent.clientX, mouseEvent.clientY);
        return;
      }

      const dataCell = path.find((node) => node instanceof HTMLElement && node.classList.contains("rgCell"));
      if (dataCell instanceof HTMLElement) {
        const rawRow = dataCell.getAttribute("data-rgRow");
        const rowIndex = rawRow ? Number(rawRow) : Number.NaN;
        if (!Number.isInteger(rowIndex)) return;
        const sourceRow = gridSource[rowIndex];
        if (!isGridRecordRow(sourceRow)) return;
        const rowId = typeof sourceRow._id === "string" ? sourceRow._id : null;
        if (!rowId) return;
        mouseEvent.preventDefault();
        mouseEvent.stopPropagation();
        openRowMenu(rowId as RecordIdString, mouseEvent.clientX, mouseEvent.clientY);
      }
    };

    let hoveredRowHead: HTMLElement | null = null;
    const setHoveredRowHead = (next: HTMLElement | null) => {
      if (hoveredRowHead === next) return;
      hoveredRowHead?.classList.remove("is-hovered");
      hoveredRowHead = next;
      hoveredRowHead?.classList.add("is-hovered");
    };

    const onRowHeadOver = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      setHoveredRowHead(target.closest(".grid-row-head"));
    };

    const onRowHeadOut = (event: Event) => {
      const related = (event as MouseEvent).relatedTarget;
      if (related instanceof HTMLElement && hoveredRowHead?.contains(related)) return;
      setHoveredRowHead(null);
    };

    draftCapture = createGridDraftCapture(grid, {
      sheetId: () => editorStore.activeSheetId,
      onNewRecordPreservationFailure: failed => { newRecordCaptureUnsafe = failed; },
      onActiveChange: (edit) => {
        if (edit) {
          frozenGridSourceWhileEdit = gridSource;
          activeGridEdit = edit;
        } else {
          activeGridEdit = null;
          frozenGridSourceWhileEdit = null;
        }
      },
      cellAt: (rowIndex, key) => {
        const sourceRow = gridSource[rowIndex];
        if (!isGridRecordRow(sourceRow)) return null;
        return typeof sourceRow._id === "string" ? { rowId: sourceRow._id, value: sourceRow[key] } : null;
      },
      pagePath: () => window.location.pathname + window.location.search,
    });

    grid.addEventListener("beforepasteapply", beforePaste);
    grid.addEventListener("afterpasteapply", afterPaste);
    grid.addEventListener("contextmenu", onContextMenu, true);
    grid.addEventListener("mousedown", onCellMouseDown, true);
    grid.addEventListener("mouseover", onRowHeadOver, true);
    grid.addEventListener("mouseout", onRowHeadOut, true);
    document.addEventListener("mousedown", onRowMenuBackdrop, true);

    cleanup = () => {
      draftCapture?.stop();
      draftCapture = undefined;
      newRecordCaptureUnsafe = false;
      grid.removeEventListener("beforepasteapply", beforePaste);
      grid.removeEventListener("afterpasteapply", afterPaste);
      grid.removeEventListener("contextmenu", onContextMenu, true);
      grid.removeEventListener("mousedown", onCellMouseDown, true);
      grid.removeEventListener("mouseover", onRowHeadOver, true);
      grid.removeEventListener("mouseout", onRowHeadOut, true);
      document.removeEventListener("mousedown", onRowMenuBackdrop, true);
      setHoveredRowHead(null);
    };
  });

  onDestroy(() => cleanup?.());

  function sourceWithEditBase(
    source: Array<Record<string, unknown>>,
    event: RevoGridCustomEvent<unknown>,
  ): Array<Record<string, unknown>> {
    const detail = event.detail as { prop?: string | number; model?: Record<string, unknown> } | undefined;
    const prop = typeof detail?.prop === "string" || typeof detail?.prop === "number" ? String(detail.prop) : null;
    const rowId = typeof detail?.model?._id === "string" ? detail.model._id : null;
    if (!prop || !rowId) return source;
    const base = draftCapture?.baseFor(rowId, prop);
    if (!base) return source;
    return source.map((row) => {
      if (row._id !== rowId) return row;
      const existing = row.__baseValues && typeof row.__baseValues === "object" && !Array.isArray(row.__baseValues)
        ? row.__baseValues as Record<string, unknown>
        : {};
      return { ...row, __baseValues: { ...existing, [prop]: base.value } };
    });
  }

  async function handleAfterEdit(event: RevoGridCustomEvent<unknown>) {
    const pending = draftCapture?.pendingDraft();
    let saved = false;
    try {
      if (!canWriteEntityData) return;
      const next = await gridRef?.getWebComponent()?.getSource?.();
      if (!next?.length) return;
      const rows = sourceWithEditBase(next.filter((r) => !r._isGroup), event);
      saved = await runEditorMutation(() => tableView.actions.saveFromSource(rows));
      if (!saved && editorStore.saveError) {
        editorUi.clipboardStatus = { code: "pasteSaveFailed", detail: editorStore.saveError };
      }
    } finally {
      if (saved) newRecordCaptureUnsafe = false;
      if (pending) {
        if (saved) pending.confirm();
        else loadSheetDrafts();
      }
    }
  }

  async function handleFocus() {
    const grid = gridRef?.getWebComponent();
    const focused = await grid?.getFocused?.();
    const rowIndex = focused?.y;
    const sourceRow = typeof rowIndex === "number" ? gridSource[rowIndex] : undefined;
    if (isGridRecordRow(sourceRow)) {
      tableView.actions.selectRow(sourceRow!._id as RecordIdString);
    }
  }

  function openFieldEditor() {
    if (!editorUi.fieldMenu.fieldKey) return;
    // 菜单项随弹窗打开即销毁，关闭后回到原表格。
    gridRef?.getWebComponent()?.focus({ preventScroll: true });
    editorUi.openFieldEditor(editorUi.fieldMenu.fieldKey);
  }

  function hideField() {
    const fieldKey = editorUi.fieldMenu.fieldKey;
    if (!fieldKey) return;
    const hidden = new Set(editorStore.viewParams.hiddenFields ?? []);
    hidden.add(fieldKey);
    editorStore.setHiddenFields(Array.from(hidden));
    editorUi.closeFieldMenu();
  }

  function openRowMenu(rowId: RecordIdString, x: number, y: number) {
    tableView.actions.selectRow(rowId);
    rowMenu = {
      open: true,
      rowId,
      x,
      y,
      insertAboveCount: 1,
      insertBelowCount: 1,
    };
  }

  function closeRowMenu() {
    rowMenu = { ...rowMenu, open: false, rowId: null };
  }

  function onRowMenuBackdrop(event: MouseEvent) {
    const target = event.target;
    if (isInsideEditorPopupTarget(target, ".row-menu")) return;
    if (rowMenu.open) closeRowMenu();
  }

  function expandRecord() {
    if (!rowMenu.rowId) return;
    openRecordDetail(rowMenu.rowId);
    closeRowMenu();
  }

  function duplicateRecord() {
    if (!canWriteEntityData || !rowMenu.rowId) return;
    const targetId = rowMenu.rowId;
    closeRowMenu();
    tableView.actions.duplicateRowAsDraft(targetId);
  }

  function insertRows(direction: "above" | "below") {
    if (!canWriteEntityData || !rowMenu.rowId) return;
    const count = direction === "above" ? rowMenu.insertAboveCount : rowMenu.insertBelowCount;
    const targetId = rowMenu.rowId;
    closeRowMenu();
    tableView.actions.insertBlankRows(targetId, count, direction);
  }

  async function deleteRecord() {
    if (!canWriteEntityData || !rowMenu.rowId) return;
    const targetId = rowMenu.rowId;
    closeRowMenu();
    await tableView.actions.deleteRows([targetId]);
  }

  function appendRowAtEnd() {
    if (!canWriteEntityData || !editorStore.activeSheetId) return;
    tableView.actions.insertBlankRows(null, 1, "end");
  }

  function handleAfterColumnResize(event: RevoGridCustomEvent<{ [index: number]: ColumnRegular }>) {
    const resizedColumns = Object.values(event.detail ?? {});
    if (!resizedColumns.length) return;

    const next = { ...columnWidths };
    let changed = false;

    for (const column of resizedColumns) {
      if (typeof column.prop !== "string" || column.prop === addFieldColumn.prop) continue;
      if (typeof column.size !== "number") continue;
      if (next[column.prop] === column.size) continue;
      next[column.prop] = column.size;
      changed = true;
    }

    if (changed) {
      columnWidths = next;
    }
  }
</script>

<svelte:window bind:innerWidth={viewportWidth} />
{#if canFreeze}
  <div class="freeze-bar">
    <button type="button" aria-pressed={pinned} disabled={!!activeGridEdit}
      onclick={() => { freezeFirst = !freezeFirst; }}>{pinned ? copy.unfreezeFirst : copy.freezeFirst}</button>
    {#if pinned}
      <button type="button" disabled={editorStore.saving} onclick={addField}
        title={canWriteSharedStructure ? copy.addColumn : blockedColumnHint}>+ {copy.addColumn}</button>
    {/if}
  </div>
{/if}
<div class="grid-wrap" class:pinned onscroll={trackFirstColumn} class:windowed={windowRows} bind:contentRect={hostContent} data-refresh-unsafe={newRecordCaptureUnsafe ? "true" : undefined}>
  {#if newRecordCaptureUnsafe}
    <p role="alert">{copy.draftPreservationFailed}</p>
  {/if}
  <section class="grid-shell" aria-label={copy.gridView}>
    <div class="grid-table" style={tableStyle}>
      <div class="grid-card" use:cellsReady={editableCell}>
        {#if gridSource.length === 0}
          <p class="grid-empty" role="status">
            {copy.gridEmptyHint}
          </p>
        {/if}
        <RevoGrid
          bind:this={gridRef}
          source={gridSource}
          columns={gridColumns}
          theme="compact"
          rowHeaders={true}
          range={true}
          resize={true}
          useClipboard={true}
          canFocus={true}
          rowSize={gridRowHeight}
          frameSize={windowRows ? 4 : 35}
          stretch="none"
          disableVirtualX={true}
          disableVirtualY={!windowRows}
          hideAttribution={true}
          applyOnClose={true}
          readonly={!canWriteEntityData && !(activeGridEdit && getWorkspaceRecoveryNotice() !== "none")}
          style="height: 100%; width: 100%;"
          plugins={PASTE_ADD_ROWS_PLUGINS}
          on:afterfocus={handleFocus}
          on:afteredit={handleAfterEdit}
          on:aftercolumnresize={handleAfterColumnResize}
        />
      </div>
      <button
        type="button"
        class="grid-footer"
        aria-label={copy.addNewRecord}
        title={copy.addNewRecord}
        onclick={appendRowAtEnd}
        disabled={!canWriteEntityData || !editorStore.activeSheetId}
      >
        <span class="footer-add-action">
          <span class="footer-add-icon">+</span>
          <span class="footer-add-label">{copy.addNewRecord}</span>
        </span>
      </button>
    </div>
    {#if editorStore.saveConflict}
      <div class="save-conflict" role="alertdialog" aria-label={copy.saveConflictTitle(editorStore.saveConflict.actorName ?? copy.saveConflictUnknownMember)}>
        <p class="draft-conflict-title" data-testid="save-conflict-title">
          {copy.saveConflictTitle(editorStore.saveConflict.actorName ?? copy.saveConflictUnknownMember)}
        </p>
        <p class="save-conflict-field">{editorStore.saveConflict.fieldLabel}</p>
        <div class="draft-conflict-row">
          <span class="draft-conflict-label">{copy.saveConflictCurrent}</span>
          <span class="draft-text" data-testid="save-conflict-current">{conflictValueText(editorStore.saveConflict.currentValue)}</span>
        </div>
        <div class="draft-conflict-row">
          <span class="draft-conflict-label">{copy.saveConflictYours}</span>
          <span class="draft-text" data-testid="save-conflict-yours">{conflictValueText(editorStore.saveConflict.attemptedValue)}</span>
        </div>
        <div class="draft-conflict-actions">
          <button type="button" class="draft-refill" data-testid="save-conflict-overwrite" disabled={editorStore.saving} onclick={() => void editorStore.overwriteSaveConflict()}>{copy.saveConflictOverwrite}</button>
          <button type="button" class="draft-discard" data-testid="save-conflict-keep" disabled={editorStore.saving} onclick={() => void editorStore.keepSaveConflict()}>{copy.saveConflictKeep}</button>
        </div>
      </div>
    {/if}
    {#if failedPaste && failedPaste.sheet === editorStore.activeSheetId}
      <details class="draft-restore">
        <summary>{copy.reviewPaste}</summary>
        <textarea readonly aria-label={copy.reviewPaste} rows="4" value={failedPaste.text}></textarea>
        <button type="button" class="draft-discard" onclick={() => failedPaste = null}>{copy.draftRestoreDiscard}</button>
      </details>
    {/if}
    {#if sheetDrafts.length > 0}
      <aside class="draft-restore" role="status" aria-label={copy.draftRestoreTitle}>
        <p class="draft-restore-title">{copy.draftRestoreTitle}（{sheetDrafts.length}）</p>
        {#if draftConflict}
          <div class="draft-conflict" role="alertdialog" aria-label={copy.draftConflictTitle}>
            <p class="draft-conflict-title">{copy.draftConflictTitle}</p>
            <div class="draft-conflict-row">
              <span class="draft-conflict-label">{copy.draftConflictCurrent}</span>
              <span class="draft-text">{draftConflict.currentText}</span>
            </div>
            <div class="draft-conflict-row">
              <span class="draft-conflict-label">{copy.draftConflictYours}</span>
              <span class="draft-text">{draftConflict.item.payload.text}</span>
            </div>
            <div class="draft-conflict-actions">
              <button type="button" class="draft-refill" data-testid="draft-conflict-overwrite" onclick={() => void conflictOverwrite()}>{copy.draftConflictOverwrite}</button>
              <button type="button" class="draft-discard" data-testid="draft-conflict-keep" onclick={conflictKeepCurrent}>{copy.draftConflictKeep}</button>
              <button type="button" class="draft-discard" data-testid="draft-conflict-cancel" onclick={conflictCancel}>{copy.draftConflictCancel}</button>
            </div>
          </div>
        {/if}
        <ul>
          {#each sheetDrafts as item (item.entry.key)}
            <li class="draft-restore-item">
              <span class="draft-text">{item.payload.text}</span>
              {#if !gridSource.some((row) => isGridRecordRow(row) && row._id === item.payload.rowId)}
                <span class="draft-missing">{copy.draftRestoreRowMissing}</span>
              {/if}
              <button type="button" class="draft-refill" disabled={!canWriteEntityData} onclick={() => void refillDraft(item)}>{copy.draftRestoreRefill}</button>
              <button type="button" class="draft-discard" onclick={() => discardDraft(item)}>{copy.draftRestoreDiscard}</button>
            </li>
          {/each}
        </ul>
      </aside>
    {/if}
  </section>
  </div>

{#if rowMenu.open && rowMenu.rowId}
  <div
    class="row-menu"
    role="menu"
    aria-label={copy.recordActions}
    tabindex="-1"
    style={`left:${rowMenu.x}px; top:${rowMenu.y}px;`}
    onmousedown={(event) => event.stopPropagation()}
  >
    <button class="menu-item" role="menuitem" onclick={expandRecord}>
      <ExternalLink size={13} />
      <span>{copy.expandRecord}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" role="menuitem" onclick={duplicateRecord} disabled={!canWriteEntityData}>
      <Copy size={13} />
      <span>{copy.duplicateRecord}</span>
    </button>
    <button
      type="button"
      class="menu-row"
      role="menuitem"
      onclick={() => insertRows("above")}
      disabled={!canWriteEntityData}
    >
      <ArrowUp size={13} />
      <span>{copy.insertAbove}</span>
      <input
        type="number"
        min="1"
        max="200"
        bind:value={rowMenu.insertAboveCount}
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => e.stopPropagation()}
        onmousedown={(e) => e.stopPropagation()}
        disabled={!canWriteEntityData}
      />
      <span class="muted">{copy.rowSuffix}</span>
    </button>
    <button
      type="button"
      class="menu-row"
      role="menuitem"
      onclick={() => insertRows("below")}
      disabled={!canWriteEntityData}
    >
      <ArrowDown size={13} />
      <span>{copy.insertBelow}</span>
      <input
        type="number"
        min="1"
        max="200"
        bind:value={rowMenu.insertBelowCount}
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => e.stopPropagation()}
        onmousedown={(e) => e.stopPropagation()}
        disabled={!canWriteEntityData}
      />
      <span class="muted">{copy.rowSuffix}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" role="menuitem" disabled>
      <Link size={13} />
      <span>{copy.getShareLink}</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item danger" role="menuitem" onclick={deleteRecord} disabled={!canWriteEntityData}>
      <Trash2 size={13} />
      <span>{copy.deleteRecord}</span>
    </button>
  </div>
{/if}

{#if editorUi.fieldMenu.open && editorUi.fieldMenu.fieldKey}
  <div
    class="field-menu"
    role="menu"
    aria-label={copy.fieldMenu}
    tabindex="-1"
    style={`left:${editorUi.fieldMenu.x}px; top:${editorUi.fieldMenu.y}px;`}
    onmousedown={(event) => event.stopPropagation()}
  >
    <div class="field-menu-head">
      <strong>{tableView.getColumn(editorUi.fieldMenu.fieldKey)?.label ?? copy.field}</strong>
      <span>{editorUi.fieldMenu.fieldKey}</span>
    </div>
    <button class="menu-item" role="menuitem" onclick={openFieldEditor}>
      <span>{copy.fieldSettings}</span>
      <Settings size={13} />
    </button>
    <button class="menu-item" role="menuitem" onclick={hideField}>
      <span>{copy.hideField}</span>
      <Eye size={13} />
    </button>
  </div>
{/if}

<style>
  .save-conflict {
    margin: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--warning-300, #fcd34d);
    border-radius: 8px;
    background: var(--warning-50, #fffbeb);
    font-size: 13px;
  }
  .save-conflict-field {
    margin: 0 0 6px;
    color: var(--text-3, #64748b);
    font-size: 12px;
  }

  .draft-restore {
    margin: 8px 12px;
    padding: 10px 12px;
    border: 1px solid var(--accent-300, #c7d2fe);
    border-radius: 8px;
    background: var(--accent-50, #eef2ff);
    font-size: 13px;
  }
  .draft-restore textarea {
    display: block;
    width: 100%;
    margin: 6px 0;
  }
  .draft-restore-title {
    margin: 0 0 6px;
    font-weight: 600;
  }
  .draft-restore ul {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .draft-restore-item {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .draft-text {
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: var(--surface-1, #fff);
    border: 1px solid var(--border-200, #e2e8f0);
    border-radius: 4px;
    padding: 2px 6px;
  }
  .draft-missing {
    color: var(--text-3, #64748b);
    font-size: 12px;
  }
  .draft-refill,
  .draft-discard {
    border: 1px solid var(--border-200, #e2e8f0);
    border-radius: 4px;
    background: var(--surface-1, #fff);
    padding: 2px 10px;
    cursor: pointer;
    font-size: 12px;
  }
  .draft-refill:hover,
  .draft-discard:hover {
    background: var(--surface-2, #f1f5f9);
  }
  .draft-conflict {
    margin-bottom: 8px;
    padding: 8px 10px;
    border: 1px solid var(--warning-300, #fcd34d);
    border-radius: 6px;
    background: var(--warning-50, #fffbeb);
  }
  .draft-conflict-title {
    margin: 0 0 6px;
    font-weight: 600;
  }
  .draft-conflict-row {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-bottom: 4px;
  }
  .draft-conflict-label {
    font-size: 12px;
    color: var(--text-3, #64748b);
    min-width: 72px;
  }
  .draft-conflict-actions {
    display: flex;
    gap: 8px;
    margin-top: 6px;
    flex-wrap: wrap;
  }

  .grid-empty {
    margin: 0;
    padding: 12px 16px;
    color: var(--text-3);
    font-size: 13px;
    line-height: 1.6;
  }

  .grid-wrap {
    position: relative;
    display: flex;
    align-items: stretch;
    justify-content: flex-start;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    overflow: auto;
    padding: 18px 22px;
    background: var(--bg);
  }

  .grid-shell {
    display: block;
    min-width: 0;
    width: max-content;
    min-height: max-content;
  }

  .grid-table {
    display: grid;
    width: var(--grid-width);
    min-width: var(--grid-width);
    grid-template-columns: var(--grid-width);
    grid-template-rows: var(--grid-height) var(--add-row-height);
    align-items: start;
  }

  .grid-card {
    display: flex;
    width: var(--grid-width);
    height: var(--grid-height);
    min-height: 0;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 8px 8px 0 0;
    background: var(--surface);
    box-shadow: 0 1px 2px rgba(34, 30, 23, .04);
  }

  .grid-footer {
    display: flex;
    width: var(--grid-width);
    height: var(--add-row-height);
    align-items: center;
    justify-content: flex-start;
    gap: 11px;
    padding: 0 30px;
    border: 1px solid var(--border);
    border-top: 0;
    border-radius: 0 0 8px 8px;
    background: var(--surface);
    color: var(--text-3);
    cursor: pointer;
    font-size: 13px;
    font-weight: 500;
    box-shadow: 0 1px 2px rgba(34, 30, 23, .03);
    transition: background .16s ease, color .16s ease, box-shadow .16s ease;
  }

  .grid-footer:hover:not(:disabled) {
    background: var(--soft);
    color: var(--primary);
    box-shadow: inset 0 0 0 1px rgba(47, 122, 76, .08);
  }

  .grid-footer:disabled {
    opacity: .5;
    cursor: not-allowed;
  }

  .footer-add-action {
    display: inline-flex;
    align-items: center;
    gap: inherit;
  }

  .footer-add-icon {
    display: inline-flex;
    width: 17px;
    height: 17px;
    align-items: center;
    justify-content: center;
    color: currentColor;
    font-size: 20px;
    font-weight: 400;
    line-height: 1;
  }

  .footer-add-label {
    line-height: 1;
  }

  :global(.grid-card revo-grid) {
    min-height: 0;
    overflow: hidden;
  }

  .grid-wrap:not(.windowed) :global(.grid-card revo-grid revogr-scroll-virtual.vertical),
  :global(.grid-card revo-grid revogr-scroll-virtual.horizontal) {
    display: none !important;
    width: 0 !important;
    height: 0 !important;
    min-width: 0 !important;
    min-height: 0 !important;
  }

  /* 用 .grid-card 提升特异性：RevoGrid 自带样式表在 `revo-grid {}` 里硬声明
     --revo-grid-background:var(--surface-2) 等默认值，同特异性靠后会盖掉我们的覆盖。
     加一层祖先选择器（0,1,1 > 0,0,1）确保纸色 token 稳赢。 */
  :global(.grid-card revo-grid) {
    /* revogrid@4.21 不存在 --revo-grid-font-family 变量，主题在 `revo-grid {}` 硬声明
       Nunito 系字体栈；直接覆盖 font-family 才能让单元格吃到 --font-sans（D49 系统栈） */
    font-family: var(--font-sans);
    --revo-grid-primary: var(--primary);
    /* 单元格 / 行首号码格 / 表头底色全部锚到纸色 token，避免冷白叠暖米色产生色差 */
    --revo-grid-background: var(--surface);
    --revo-grid-foreground: var(--text-2);
    --revo-grid-cell-disabled-bg: var(--surface);
    --revo-grid-border: var(--border);
    --revo-grid-cell-border: var(--border);
    --revo-grid-divider: var(--border);
    --revo-grid-header-border: var(--border);
    --revo-grid-header-bg: var(--soft);
    --revo-grid-header-color: var(--text-2);
    --revo-grid-row-hover: var(--soft);
    --revo-grid-focused-bg: var(--primary-light);
    --revo-grid-text: var(--text-2);
    border: 0;
  }

  :global(revo-grid .rgCell),
  :global(revo-grid .rgHeaderCell) {
    font-size: 12px;
  }

  :global(revo-grid .grid-header-cell) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
    overflow: hidden;
  }

  :global(revo-grid .grid-header-cell__icon) {
    flex: 0 0 auto;
    color: var(--text-3);
  }

  :global(revo-grid .grid-header-cell__label) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-2);
  }

  :global(revo-grid .grid-option-pill) {
    display: inline-block;
    max-width: 100%;
    padding: 1px 8px;
    border-radius: var(--radius-pill);
    background: var(--soft);
    color: var(--text-1);
    font-size: var(--fs-sm);
    line-height: 20px;
    overflow: hidden;
    text-overflow: ellipsis;
    vertical-align: middle;
  }
  :global(revo-grid .grid-option-pill.tone-0) { background: var(--soft); color: var(--text-1); }
  :global(revo-grid .grid-option-pill.tone-1) { background: var(--info-bg); color: var(--info); }
  :global(revo-grid .grid-option-pill.tone-2) { background: var(--success-bg); color: var(--success); }
  :global(revo-grid .grid-option-pill.tone-3) { background: var(--warning-bg); color: var(--warning); }
  :global(revo-grid .grid-option-pill.tone-4) { background: var(--error-bg); color: var(--error); }

  :global(revo-grid .grid-number-cell) {
    display: block;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  :global(revo-grid .grid-empty-cell) {
    color: var(--text-3);
  }

  :global(revo-grid .grid-reference-editor-host) {
    position: relative;
    display: flex;
    align-items: center;
    width: 100%;
    height: 100%;
    padding: 0 4px;
    background: var(--surface);
    box-shadow: inset 0 0 0 2px var(--primary);
  }

  :global(revo-grid .grid-reference-cell-host) {
    display: flex;
    align-items: center;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }

  :global(revo-grid .grid-add-field-header) {
    display: inline-flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    border: 0;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
    transition: background .16s ease, color .16s ease;
  }

  :global(revo-grid .grid-add-field-header:hover:not(:disabled)) {
    background: var(--primary-light);
    color: var(--primary);
  }

  :global(revo-grid .grid-add-field-header:disabled) {
    opacity: .5;
    cursor: not-allowed;
  }

  :global(revo-grid .grid-add-field-header__icon) {
    display: inline-flex;
    width: 24px;
    height: 24px;
    align-items: center;
    justify-content: center;
    font-size: 24px;
    line-height: 1;
    font-weight: 300;
  }

  /* 行首单元格：默认显示行号，悬停行首时行号淡出、展开图标淡入并可点击。 */
  :global(revo-grid .grid-row-head) {
    position: relative;
    display: flex;
    width: calc(100% + 24px);
    height: 100%;
    margin: 0 -12px;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
  }

  :global(revo-grid .grid-row-head__num) {
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
    transition: opacity .14s ease;
  }

  :global(revo-grid .grid-row-head__expand) {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
    border: 0;
    padding: 0;
    background: transparent;
    color: var(--text-3);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity .14s ease, color .14s ease, background .14s ease;
  }

  :global(revo-grid .grid-row-head:hover .grid-row-head__num),
  :global(revo-grid .grid-row-head.is-hovered .grid-row-head__num),
  :global(revo-grid .grid-row-head:focus-within .grid-row-head__num) {
    opacity: 0;
  }

  :global(revo-grid .grid-row-head:hover .grid-row-head__expand),
  :global(revo-grid .grid-row-head.is-hovered .grid-row-head__expand),
  :global(revo-grid .grid-row-head:focus-within .grid-row-head__expand) {
    opacity: 1;
    pointer-events: auto;
  }

  :global(revo-grid .grid-row-head__expand:hover) {
    background: var(--primary-light);
    color: var(--primary);
  }

  .field-menu {
    position: fixed;
    z-index: 60;
    display: grid;
    min-width: 188px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    box-shadow: 0 18px 42px rgba(34, 30, 23, .16);
    backdrop-filter: blur(12px);
  }

  .field-menu-head {
    display: grid;
    gap: 3px;
    padding: 4px 6px 8px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }

  .field-menu-head strong {
    color: var(--text-1);
    font-size: 13px;
    line-height: 1.3;
  }

  .field-menu-head span {
    color: var(--text-3);
    font-size: 11px;
  }

  .menu-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 34px;
    padding: 0 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
    text-align: left;
  }

  .menu-item:hover {
    background: var(--primary-light);
    color: var(--primary);
  }

  .row-menu {
    position: fixed;
    z-index: 60;
    display: grid;
    min-width: 220px;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    box-shadow: 0 18px 42px rgba(34, 30, 23, .16);
    backdrop-filter: blur(12px);
  }

  .row-menu .menu-item {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .row-menu .menu-item:hover:not(:disabled) {
    background: var(--primary-light);
    color: var(--primary);
  }

  .row-menu .menu-item:disabled {
    opacity: .55;
    cursor: not-allowed;
  }

  .row-menu .menu-item.danger {
    color: var(--error);
  }

  .row-menu .menu-item.danger:hover:not(:disabled) {
    background: var(--error-bg);
    color: var(--error);
  }

  .row-menu .menu-sep {
    height: 1px;
    margin: 4px 6px;
    background: var(--border);
  }

  .row-menu .menu-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    height: 32px;
    padding: 0 10px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text-2);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .row-menu .menu-row:hover:not(:disabled) {
    background: var(--primary-light);
  }

  .row-menu .menu-row > span {
    flex-shrink: 0;
  }

  .row-menu .menu-row .muted {
    color: var(--text-3);
  }

  .row-menu .menu-row input {
    width: 56px;
    height: 22px;
    padding: 0 6px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    color: var(--text-1);
    font-size: 12px;
    text-align: center;
    margin-left: auto;
    cursor: text;
  }

  .row-menu .menu-row:disabled,
  .row-menu .menu-row input:disabled {
    opacity: .55;
    cursor: not-allowed;
  }

  .freeze-bar { display: flex; justify-content: space-between; padding: 0 8px; background: var(--bg); }
  .freeze-bar button { min-height: 44px; cursor: pointer; padding: 0 12px; font-size: 13px; color: var(--text-2); }
  .freeze-bar button[aria-pressed=true] { color: var(--primary); font-weight: 600; }
  .pinned :global(revogr-viewport-scroll.colPinStart) {
    transform: translateX(var(--pin-x, 0px));
    background: var(--surface);
    z-index: 3;
    box-shadow: 2px 0 4px rgb(0 0 0 / 12%);
  }

  @media (max-width: 960px) {
    .grid-wrap { padding: 8px; }
    .footer-add-action { position: sticky; left: 16px; }
    /* The complete sheet already scrolls in grid-wrap. A one-pixel inner scroll range can consume the first swipe. */
    .grid-wrap :global(revogr-viewport-scroll) { overflow-x: hidden; }
  }
</style>
