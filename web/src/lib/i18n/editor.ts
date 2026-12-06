import type { ClipboardStatus } from "../../features/editor/lib/editor-ui";
import { messageScope, type Locale } from "./locale";
import { editorZh, type EditorMessages } from "./editor.zh";

export const editorCatalog = messageScope(
  editorZh,
  () => import("./editor.en").then(({ editorEn }) => editorEn),
);

export function clipboardStatusText(status: ClipboardStatus, { language, messages: copy }: { language: Locale; messages: EditorMessages }): string {
  switch (status.code) {
    case "pasteDetected": return copy.pasteDetected(status.rows, status.columns);
    case "pasteSaveFailed": return copy.pasteSaveFailed(language === "zh" && status.detail ? status.detail : copy.saveFailed);
    case "appLinkCopied":
    case "browserLinkCopied":
      return copy[status.code](status.link);
    default: return copy[status.code];
  }
}
