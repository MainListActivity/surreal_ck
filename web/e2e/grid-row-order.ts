import { mount } from "svelte";
import GridView from "../src/features/editor/views/GridView.svelte";
import ChangesPanel from "../src/features/editor/panels/ChangesPanel.svelte";
import { editorUi } from "../src/features/editor/lib/editor-ui.svelte";
import FormView from "../src/features/editor/views/FormView.svelte";
import { editorStore } from "../src/lib/editor-store.svelte";
import { enterWorkspace } from "../src/lib/workspace-store.svelte";
import { mockGridRowOrderConnection } from "./mocks/grid-row-order";

mockGridRowOrderConnection();
type EditorStoreWindow = typeof globalThis & { __editorStore?: typeof editorStore };
(globalThis as EditorStoreWindow).__editorStore = editorStore;
await enterWorkspace({ rawToken: "local-fixture", dbName: "grid", user: { subject: "fixture" }, role: "admin" });
await editorStore.loadWorkbook("workbook:fixture");
await editorStore.setSorts([{ key: "rank", direction: "asc" }]);
const target = document.createElement("main");
document.querySelector("revo-grid")?.replaceWith(target);
const parameters = new URLSearchParams(location.search);
// 引用选择器的浮层使用应用真实的 Tailwind z-index；不模拟层叠顺序。
if (parameters.has("reference-rows")) await import("../src/app.css");
if (parameters.has("virtual-rows")) {
  // 与工作区编辑器相同，滚动视口有实际高度。
  Object.assign(target.style, { height: "100dvh", display: "flex", flexDirection: "column", minHeight: "0" });
  document.body.style.margin = "0";
}
if (parameters.get("recover") === "form") mount(FormView, { target });
else if (parameters.has("history")) {
  await import("../src/app.css");
  editorUi.selectRow("enterprise_ledger:r1");
  (globalThis as typeof globalThis & { __selectRow?: (id: string) => void }).__selectRow = (id) => editorUi.selectRow(id as never);
  mount(ChangesPanel, { target });
} else mount(GridView, { target });

const resort = document.createElement("button");
resort.textContent = "重新排序";
resort.onclick = () => { void editorStore.setSorts([{ key: "rank", direction: "asc" }]); };
target.after(resort);
