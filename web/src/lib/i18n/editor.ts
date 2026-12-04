import { messageScope } from "./locale";
import { editorZh } from "./editor.zh";

export const editorCatalog = messageScope(
  editorZh,
  () => import("./editor.en").then(({ editorEn }) => editorEn),
);
