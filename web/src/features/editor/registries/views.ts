import type { EditorLabelKey } from "../../../lib/i18n/editor.zh";
import type { Component } from "svelte";
import type { ViewId } from "../lib/editor-ui";
import GridView from "../views/GridView.svelte";
import KanbanView from "../views/KanbanView.svelte";
import GalleryView from "../views/GalleryView.svelte";
import FormView from "../views/FormView.svelte";
import { Grid3x3, List, Eye, Pencil } from "@lucide/svelte";

export type ViewRegistration = {
  id: ViewId;
  labelKey: EditorLabelKey;
  icon: Component;
  component: Component;
};

export const viewRegistry: ViewRegistration[] = [
  { id: "grid", labelKey: "gridView", icon: Grid3x3, component: GridView },
  { id: "kanban", labelKey: "kanbanView", icon: List, component: KanbanView },
  { id: "gallery", labelKey: "galleryView", icon: Eye, component: GalleryView },
  { id: "form", labelKey: "formView", icon: Pencil, component: FormView },
];

export function getView(id: ViewId): ViewRegistration | undefined {
  return viewRegistry.find((v) => v.id === id);
}
