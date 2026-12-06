import { editorZh } from "../../../lib/i18n/editor.zh";
/**
 * 编辑器结构变更编排的 runes 镜像 + store 接线（JJI-009）。
 *
 * 纯逻辑在 {@link createEditorMutationQueue} / {@link createSheetLabelRegistry}
 * （editor-structure.ts，单测覆盖）；这里只做两件事：把状态镜像进 runes 供组件
 * 响应式消费，以及把改名 / 结构变更接到 editor store 上。
 */
import { editorStore } from "../../../lib/editor-store.svelte";
import {
  createEditorMutationQueue,
  createSheetLabelRegistry,
  type EditorMutationQueueState,
} from "./editor-structure";

const queue = createEditorMutationQueue();
const labels = createSheetLabelRegistry();

const queueState = $state<EditorMutationQueueState>({ pending: 0, running: false });
/** 登记表变更计数：让名称 / 错误读取建立响应式依赖。 */
let labelRevision = $state(0);

queue.subscribe((next) => {
  queueState.pending = next.pending;
  queueState.running = next.running;
});
labels.subscribe(() => {
  labelRevision += 1;
});

export type EditorRenameOutcome =
  | { ok: true }
  | { ok: false; code: "emptyTableName" | "emptyWorkbookName" | "renameTableFailed" | "renameWorkbookFailed" | "renameRefreshFailed"; error: string };

/** 把结构变更 / 写数据操作排进队列：改名没落库前，后面的操作不启动。 */
export function runEditorMutation<T>(task: () => Promise<T>): Promise<T> {
  return queue.run(task);
}

/** 智能表显示名：待提交 → 已提交 → store 里的名称。旧快照不会再把它改回旧名。 */
export function sheetDisplayLabel(sheetId: string, fallback: string): string {
  // 读一次修订号建立响应式依赖：登记表变化时界面重新取名。
  void labelRevision;
  return labels.labelFor(sheetId, fallback);
}

/** 最近一次改名失败的原因；null 表示没有失败。 */
export function sheetRenameError(sheetId: string): string | null {
  void labelRevision;
  return labels.errorFor(sheetId);
}

/**
 * 重新读一次工作簿元数据。
 *
 * 数据表运行时持有的是「打开时读到的表名」，改名后它随后的任何快照都会把
 * store 里的 label 覆盖回旧名。重新打开一次运行时让快照带上新名，
 * 结构变更就再也覆盖不回旧名了。
 */
async function refreshWorkbookMeta(): Promise<string | null> {
  const workbook = editorStore.workbook;
  if (!workbook) return null;
  await editorStore.loadWorkbook(workbook.id, editorStore.activeSheetId ?? undefined);
  return editorStore.error ?? null;
}

/** 重命名智能表：排队执行，失败时保留旧名并给出明确原因。 */
export async function renameSheetLabel(sheetId: string, rawLabel: string): Promise<EditorRenameOutcome> {
  const next = rawLabel.trim();
  if (!next) {
    const message = editorZh.emptyTableName;
    labels.fail(sheetId, message);
    return { ok: false, code: "emptyTableName", error: message };
  }
  labels.begin(sheetId, next);
  return queue.run(async () => {
    const ok = await editorStore.renameSheet(sheetId, next);
    if (!ok) {
      const message = editorStore.saveError ?? editorZh.renameTableFailed;
      labels.fail(sheetId, message);
      return { ok: false, code: "renameTableFailed", error: message };
    }
    labels.commit(sheetId, next);
    // 只有正在打开的那张表的运行时持有旧表名；改的不是当前表时不必重开运行时。
    if (editorStore.activeSheetId === sheetId) {
      const refreshError = await refreshWorkbookMeta();
      if (refreshError) {
        const message = editorZh.renameRefreshDetails(refreshError);
        labels.fail(sheetId, message);
        return { ok: false, code: "renameRefreshFailed", error: message };
      }
    }
    return { ok: true };
  });
}

/** 重命名工作簿：与智能表改名共用队列，避免与结构变更交错。 */
export async function renameWorkbookLabel(rawName: string): Promise<EditorRenameOutcome> {
  const next = rawName.trim();
  if (!next) return { ok: false, code: "emptyWorkbookName", error: editorZh.emptyWorkbookName };
  return queue.run(async () => {
    const ok = await editorStore.renameWorkbook(next);
    if (!ok) {
      return { ok: false, code: "renameWorkbookFailed", error: editorStore.saveError ?? editorZh.renameWorkbookFailed };
    }
    const refreshError = await refreshWorkbookMeta();
    if (refreshError) {
      return { ok: false, code: "renameRefreshFailed", error: editorZh.renameRefreshDetails(refreshError) };
    }
    return { ok: true };
  });
}

export const editorStructure = {
  /** 队列中尚未结束的操作数（含正在执行的）。 */
  get pendingCount(): number {
    return queueState.pending;
  },
  /** 是否有操作正在执行（含改名与结构变更）。 */
  get busy(): boolean {
    return queueState.pending > 0;
  },
};
