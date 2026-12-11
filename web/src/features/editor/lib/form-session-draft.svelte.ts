/**
 * 表单会话草稿捕获（P0 保全链）——真实 $effect 反应式实现。
 *
 * dot 复核口径（2026-12-11）：
 * 1）先恢复再注册保存/删除——restored() 返回 false 时捕获一律不动作；
 *    且 restored 必须走响应式读取（$state 或 rune getter），否则首次提前返回后
 *    effect 未订阅 draft，后续输入不会再触发捕获（静默失效）。
 * 2）命名空间按捕获时身份与工作区固定——首次有内容时钉住，
 *    编辑中途切库/换号不得串空间。
 */
import { currentDraftNamespace, saveDraft, removeDraft } from "../../../lib/session-draft";

export interface FormDraftCaptureDeps {
  /** 当前 sheet id（响应式读取）。 */
  sheetId: () => string | null;
  /** 当前表单值快照（响应式读取——$state 派生）。 */
  values: () => Record<string, unknown>;
  /** 一次性恢复是否已完成（必须响应式——$state 读取）。 */
  restored: () => boolean;
  pagePath: () => string;
}

/** 在组件 effect 上下文里调用——内部注册真实 $effect。 */
export function watchFormDrafts(deps: FormDraftCaptureDeps): void {
  let pinnedNamespace: string | null = null;
  $effect(() => {
    const sheetId = deps.sheetId();
    if (!sheetId) return;
    // 恢复未完成——提前返回；restored 是响应式读取，恢复落地后本 effect 必重跑。
    if (!deps.restored()) return;
    const snapshot = { ...deps.values() };
    const hasContent = Object.values(snapshot).some(
      (v) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0),
    );
    if (!hasContent) {
      removeDraft("form-field", `sheet/${sheetId}`, pinnedNamespace);
      return;
    }
    if (!pinnedNamespace) pinnedNamespace = currentDraftNamespace();
    saveDraft({
      kind: "form-field",
      key: `sheet/${sheetId}`,
      label: `form-sheet-${sheetId}-${Object.keys(snapshot).length}fields`,
      value: { sheetId, values: snapshot },
      pagePath: deps.pagePath(),
    }, pinnedNamespace);
  });
}
