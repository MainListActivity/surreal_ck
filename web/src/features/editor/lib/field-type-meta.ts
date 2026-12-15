import { editorZh, type EditorMessages, type EditorLabelKey } from "../../../lib/i18n/editor.zh";
import type { Component } from "svelte";
import { Type, List, Hash, Coins, Calendar, SquareCheck, Link, FileText, Calculator } from "@lucide/svelte";
import { GRID_ICON_PATHS } from "../../../lib/grid-icon-paths";

type FieldTypeMeta = {
  icon: Component;
  gridIconKey: string;
  label: string;
};

type FieldTypeRegistration = Omit<FieldTypeMeta, "label"> & { labelKey: EditorLabelKey };

const FIELD_TYPE_META: Record<string, FieldTypeRegistration> = {
  text: { icon: Type, gridIconKey: "type", labelKey: "text" },
  single_select: { icon: List, gridIconKey: "list", labelKey: "singleSelect" },
  number: { icon: Hash, gridIconKey: "hash", labelKey: "number" },
  decimal: { icon: Coins, gridIconKey: "coins", labelKey: "currencyDecimal" },
  date: { icon: Calendar, gridIconKey: "calendar", labelKey: "date" },
  checkbox: { icon: SquareCheck, gridIconKey: "squareCheck", labelKey: "checkbox" },
  reference: { icon: Link, gridIconKey: "link", labelKey: "reference" },
  formula: { icon: Calculator, gridIconKey: "calculator", labelKey: "formula" },
};

const FALLBACK_META: FieldTypeRegistration = { icon: FileText, gridIconKey: "fileText", labelKey: "field" };

export function getFieldTypeMeta(fieldType: string | undefined, copy: EditorMessages = editorZh): FieldTypeMeta {
  const { labelKey, ...meta } = FIELD_TYPE_META[fieldType ?? ""] ?? FALLBACK_META;
  return { ...meta, label: copy[labelKey] };
}

export function getFieldTypeIconPaths(fieldType: string | undefined): string[] {
  const meta = getFieldTypeMeta(fieldType);
  return GRID_ICON_PATHS[meta.gridIconKey] ?? [];
}
