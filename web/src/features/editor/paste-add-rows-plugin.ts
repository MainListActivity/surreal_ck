/**
 * 粘贴溢出自动补行插件：粘贴行数超出当前行数时，先把裸行补进 grid 内部 store，
 * 让粘贴值全部落地。新行没有 _id，由 GridView 的 afterPaste 在 store 补建草稿并回填 id，
 * 再走 saveFromSource 的既有 diff/promote 通道。
 *
 * 逻辑等价于 revogrid 自带的 AutoAddRowsPlugin（4.21 未从包导出），抄录其内部行为：
 * 只做内部 store 的 setData，不触发外部 source prop 重置。
 *
 * 两阶段设计的原因：beforepasteapply 是同步事件，若此时直接改应用 store，
 * svelte 响应式会把 source prop 重置回内部 store，粘贴值可能丢失；
 * 所以补草稿推后到 afterPaste（getSource 已捕获之后），全程无竞态。
 */

type PasteProviders = {
  selection: { focused: { y: number } | null; edit: unknown };
  data: {
    stores: { rgRow: { store: { get: (key: string) => unknown[] } } };
    setData: (items: unknown[]) => void;
  };
};

type PasteGridElement = {
  addEventListener: (type: string, cb: (evt: CustomEvent<{ parsed?: unknown[][] }>) => void) => void;
  removeEventListener: (type: string, cb: (evt: CustomEvent<{ parsed?: unknown[][] }>) => void) => void;
};

export class PasteAddRowsPlugin {
  private readonly listener: (evt: CustomEvent<{ parsed?: unknown[][] }>) => void;

  constructor(
    private readonly revogrid: PasteGridElement,
    private readonly providers: PasteProviders,
  ) {
    this.listener = (evt) => this.handleBeforePasteApply(evt);
    this.revogrid.addEventListener("beforepasteapply", this.listener as never);
  }

  private handleBeforePasteApply(event: CustomEvent<{ parsed?: unknown[][] }>): void {
    const start = this.providers.selection.focused;
    const isEditing = this.providers.selection.edit != null;
    if (!start || isEditing) return;
    const parsed = event.detail?.parsed;
    if (!parsed?.length) return;
    const rows = this.providers.data.stores.rgRow.store.get("items");
    const rowLength = rows.length;
    const endRow = start.y + parsed.length;
    if (rowLength >= endRow) return;
    const count = endRow - rowLength;
    const source = this.providers.data.stores.rgRow.store.get("source");
    const newRows = Array.from({ length: count }, () => ({}));
    this.providers.data.setData([...source, ...newRows]);
  }

  destroy(): void {
    this.revogrid.removeEventListener("beforepasteapply", this.listener as never);
  }
}

/** 只保留用户刚粘贴的输入。失败后供手工核对，不重放可能已部分提交的区域。 */
export function pastedText(rows: unknown[][]): string {
  return rows.map(row => row.map(value => {
    const text = String(value ?? "");
    return /[\t\n\r"]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  }).join("\t")).join("\n");
}

export const PASTE_ADD_ROWS_PLUGINS: unknown[] = [PasteAddRowsPlugin];
