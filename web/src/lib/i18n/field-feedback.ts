import type { GridColumnDef } from "@surreal-ck/shared/dto";
import { normalizeGridFieldConstraints } from "@surreal-ck/shared/field-schema";
import { editorZh, type EditorMessages } from "./editor.zh";

// 表单传入真实呈现的录入选项（名册的兼容历史编码不参与录入选项数）。
export function fieldHints(col: GridColumnDef, copy: EditorMessages, displayedOptions: readonly string[] = col.options ?? []): string[] {
  const result = col.required ? [copy.required] : [];
  const hints = copy.fieldHints;
  const c = normalizeGridFieldConstraints(col.fieldType, col.constraints);
  switch (col.fieldType) {
    case "text":
      if (c?.minLength !== undefined || c?.maxLength !== undefined) {
        result.push(hints.characters(c.minLength ?? 0, c.maxLength));
      }
      break;
    case "single_select":
      if (displayedOptions.length) result.push(hints.options(displayedOptions.length));
      break;
    case "number":
    case "decimal":
      if (c?.min !== undefined) result.push(hints.min(c.min));
      if (c?.max !== undefined) result.push(hints.max(c.max));
      if (c?.step !== undefined) result.push(hints.step(c.step));
      if (col.fieldType === "number") result.push(copy.integer);
      break;
    case "date":
      if (c?.minDate) result.push(hints.start(c.minDate.slice(0, 10)));
      if (c?.maxDate) result.push(hints.end(c.maxDate.slice(0, 10)));
      break;
    case "checkbox":
      result.push(hints.boolean);
      break;
    case "reference":
      result.push(col.referenceMultiple ? hints.multiple : hints.single);
      break;
  }
  return result;
}

// Only the shared validator's messages enter here. Never translate field values or labels.
export function fieldIssue(message: string, copy: EditorMessages): string {
  if (message === editorZh.required) return copy.required;
  for (const key of Object.keys(editorZh.fieldIssues) as (keyof typeof editorZh.fieldIssues)[]) {
    const [prefix, suffix] = editorZh.fieldIssues[key].split("{value}");
    if (suffix === undefined) {
      if (message === prefix) return copy.fieldIssues[key];
    } else if (message.startsWith(prefix) && message.endsWith(suffix)) {
      const value = message.slice(prefix.length, message.length - suffix.length);
      return copy.fieldIssues[key].replace("{value}", () => value);
    }
  }
  return message;
}
