import type { EditorLabelKey } from "../../../lib/i18n/editor.zh";
import type { Component } from "svelte";
import type { PanelId } from "../lib/editor-ui";
import DetailPanel from "../panels/DetailPanel.svelte";
import ChangesPanel from "../panels/ChangesPanel.svelte";
import { Info, History } from "@lucide/svelte";

export type PanelRegistration = {
  id: PanelId;
  labelKey: EditorLabelKey;
  icon: Component;
  component: Component;
};

export const panelRegistry: PanelRegistration[] = [
  { id: "detail", labelKey: "details", icon: Info, component: DetailPanel },
  { id: "changes", labelKey: "recentChanges", icon: History, component: ChangesPanel },
];

export function getPanel(id: PanelId): PanelRegistration | undefined {
  return panelRegistry.find((p) => p.id === id);
}
