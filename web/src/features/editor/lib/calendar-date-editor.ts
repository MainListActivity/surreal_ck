import { TextEditor, type EditorBase } from "@revolist/revogrid";
import { calendarDateKey, calendarDateReviewValue } from "@surreal-ck/shared/date-format";

type EditorColumn = ConstructorParameters<typeof TextEditor>[0];
type EditorSave = NonNullable<ConstructorParameters<typeof TextEditor>[1]>;
type EditorRender = Parameters<TextEditor["render"]>;

/** 仅替换纯日期的初始输入文本；回车/Tab/浏览器焦点仍走原 TextEditor。 */
export class CalendarDateEditor implements EditorBase {
  editCell?: TextEditor["editCell"];
  element?: Element | null;
  private readonly editor: TextEditor;
  private original: unknown;
  private originalDay: string | undefined;

  constructor(column: EditorColumn, save: EditorSave) {
    this.editor = new TextEditor(column, (value, preventFocus) => save(this.resolveValue(value), preventFocus));
  }

  private resolveValue(value: string | undefined): unknown {
    // 同一天未编辑却按回车/移开焦点：返回实际原值，保留历史非零点和精度。
    return this.originalDay !== undefined && value === this.originalDay ? this.original : value;
  }

  componentDidRender() { return this.editor.componentDidRender(); }
  beforeDisconnect() { this.editor.beforeDisconnect(); }
  getValue() { return this.resolveValue(this.editor.getValue()); }

  render(h: EditorRender[0], extra: EditorRender[1]) {
    const cell = this.editCell;
    const value = cell?.val;
    const original = cell?.model?.[cell.prop];
    // 键盘直接输入的首字符不当作库值，只有正常打开现有单元格才格式化。
    const openedValue = value != null && original != null && String(value) === String(original);
    this.original = original;
    this.originalDay = openedValue ? calendarDateReviewValue(original) || calendarDateKey(original) || undefined : undefined;
    this.editor.editCell = cell && this.originalDay !== undefined
      ? { ...cell, val: this.originalDay } : cell;
    return this.editor.render(h, extra);
  }
}
