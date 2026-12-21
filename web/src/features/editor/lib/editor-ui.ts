import type { RecordIdString } from "@surreal-ck/shared/dto";

export type ViewId = "grid" | "kanban" | "gallery" | "form";
export type PanelId = "detail" | "changes";
export type EditorPageKind = "sheet" | "dashboard";

export type ToolAnchor = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type FieldMenuState = {
  open: boolean;
  fieldKey: string | null;
  x: number;
  y: number;
};

export type ReferencePanelState = {
  open: boolean;
  targetId: RecordIdString | null;
};

export type ClipboardStatus =
  | { code: "clipboardHelp" | "pasteReadOnly" | "pasteSaving" | "saved" }
  | { code: "pasteDetected"; rows: number; columns: number }
  | { code: "pasteSaveFailed"; detail: string | null }
  | { code: "appLinkCopied" | "browserLinkCopied"; link: string };

export type EditorUiState = {
  pageKind: EditorPageKind;
  dashboardPageId: RecordIdString | null;
  view: ViewId;
  panelOpen: boolean;
  panelTab: PanelId;
  activeTool: string | null;
  activeToolAnchor: ToolAnchor | null;
  editingFieldKey: string | null;
  fieldMenu: FieldMenuState;
  showShare: boolean;
  showTemplateImport: boolean;
  showDataCheck: boolean;
  showMenu: boolean;
  selectedRowId: RecordIdString | null;
  clipboardStatus: ClipboardStatus;
  /**
   * 引用记录详情侧栏。点击单元格内的引用徽章 / 详情面板里 reference 字段值时打开。
   * 与本工作簿当前选中行无关；展示的是被引用记录的只读快照。
   */
  referencePanel: ReferencePanelState;
};

/** runes 层镜像的快照（与 state 同形；纯 UI 态无派生视图）。 */
export type EditorUiSnapshot = EditorUiState;

export const EDITOR_POPUP_SELECTOR =
  ".menu-wrap, .tool-overlay, .tool-btn, .field-menu, .row-menu, .select-menu, .select-trigger";

/** 判定点击目标是否位于编辑器弹层/触发器内；兼容 SVGElement（Lucide 图标非 HTMLElement）。 */
export function isInsideEditorPopupTarget(
  target: EventTarget | null,
  selector = EDITOR_POPUP_SELECTOR,
): boolean {
  if (!target || typeof target !== "object") return false;
  if (typeof Element !== "undefined" && !(target instanceof Element)) return false;
  const closest = (target as { closest?: unknown }).closest;
  return typeof closest === "function"
    && Boolean((closest as (s: string) => unknown).call(target, selector));
}

export type EditorUiDeps = {
  /** 镜像进 runes，使组件响应式更新。纯逻辑层不依赖它。 */
  onChange?: (snapshot: EditorUiSnapshot) => void;
};


/**
 * 编辑器纯 UI 状态（哪个视图/面板/工具打开、选中行、字段菜单、离开确认等）。
 *
 * 几乎不碰数据层——保持与 legacy `editor-ui.svelte.ts` 同样的方法面，组件迁移只需
 * 改 import 路径。runes 镜像在 editor-ui.svelte.ts；这里是可单测的纯逻辑工厂。
 */
export function createEditorUi(deps: EditorUiDeps = {}) {
  const state: EditorUiState = {
    pageKind: "sheet",
    dashboardPageId: null,
    view: "grid",
    panelOpen: false,
    panelTab: "detail",
    activeTool: null,
    activeToolAnchor: null,
    editingFieldKey: null,
    fieldMenu: { open: false, fieldKey: null, x: 0, y: 0 },
    showShare: false,
    showTemplateImport: false,
    showDataCheck: false,
    showMenu: false,
    selectedRowId: null,
    clipboardStatus: { code: "clipboardHelp" },
    referencePanel: { open: false, targetId: null },
  };

  function emit(): void {
    deps.onChange?.({
      ...state,
      fieldMenu: { ...state.fieldMenu },
      referencePanel: { ...state.referencePanel },
    });
  }

  return {
    get pageKind(): EditorPageKind { return state.pageKind; },
    set pageKind(v: EditorPageKind) { state.pageKind = v; emit(); },
    get dashboardPageId(): RecordIdString | null { return state.dashboardPageId; },
    set dashboardPageId(v: RecordIdString | null) { state.dashboardPageId = v; emit(); },
    get view(): ViewId { return state.view; },
    set view(v: ViewId) { state.view = v; emit(); },
    get panelOpen(): boolean { return state.panelOpen; },
    set panelOpen(v: boolean) { state.panelOpen = v; emit(); },
    get panelTab(): PanelId { return state.panelTab; },
    set panelTab(v: PanelId) { state.panelTab = v; emit(); },
    get activeTool(): string | null { return state.activeTool; },
    set activeTool(v: string | null) { state.activeTool = v; emit(); },
    get activeToolAnchor(): ToolAnchor | null { return state.activeToolAnchor; },
    set activeToolAnchor(v: ToolAnchor | null) { state.activeToolAnchor = v; emit(); },
    get editingFieldKey(): string | null { return state.editingFieldKey; },
    set editingFieldKey(v: string | null) { state.editingFieldKey = v; emit(); },
    get fieldMenu(): FieldMenuState { return state.fieldMenu; },
    get showShare(): boolean { return state.showShare; },
    set showShare(v: boolean) { state.showShare = v; emit(); },
    get showTemplateImport(): boolean { return state.showTemplateImport; },
    set showTemplateImport(v: boolean) { state.showTemplateImport = v; emit(); },
    get showDataCheck(): boolean { return state.showDataCheck; },
    set showDataCheck(v: boolean) { state.showDataCheck = v; emit(); },
    get showMenu(): boolean { return state.showMenu; },
    set showMenu(v: boolean) { state.showMenu = v; emit(); },
    get selectedRowId(): RecordIdString | null { return state.selectedRowId; },
    set selectedRowId(v: RecordIdString | null) { state.selectedRowId = v; emit(); },
    get clipboardStatus(): ClipboardStatus { return state.clipboardStatus; },
    set clipboardStatus(v: ClipboardStatus) { state.clipboardStatus = v; emit(); },
    get referencePanel(): ReferencePanelState { return state.referencePanel; },

    openPanel(tab: PanelId): void {
      state.panelTab = tab;
      state.panelOpen = true;
      emit();
    },
    togglePanel(tab: PanelId): void {
      if (state.panelOpen && state.panelTab === tab) {
        state.panelOpen = false;
        emit();
      } else {
        this.openPanel(tab);
      }
    },
    toggleTool(toolId: string, anchor?: ToolAnchor): void {
      if (state.activeTool === toolId) {
        state.activeTool = null;
        state.activeToolAnchor = null;
        emit();
        return;
      }
      state.activeTool = toolId;
      state.activeToolAnchor = anchor ?? null;
      emit();
    },
    openFieldMenu(fieldKey: string, x: number, y: number): void {
      state.fieldMenu = { open: true, fieldKey, x, y };
      emit();
    },
    closeFieldMenu(): void {
      state.fieldMenu = { open: false, fieldKey: null, x: 0, y: 0 };
      emit();
    },
    openFieldEditor(fieldKey: string): void {
      state.editingFieldKey = fieldKey;
      state.fieldMenu = { open: false, fieldKey: null, x: 0, y: 0 };
      emit();
    },
    closeFieldEditor(): void {
      state.editingFieldKey = null;
      emit();
    },
    closeAllPopups(): void {
      state.showMenu = false;
      state.activeTool = null;
      state.activeToolAnchor = null;
      state.fieldMenu = { open: false, fieldKey: null, x: 0, y: 0 };
      emit();
    },
    selectRow(id: RecordIdString | null): void {
      state.selectedRowId = id;
      emit();
    },
    openReferencePanel(targetId: RecordIdString): void {
      state.referencePanel = { open: true, targetId };
      emit();
    },
    closeReferencePanel(): void {
      state.referencePanel = { open: false, targetId: null };
      emit();
    },
  };
}
