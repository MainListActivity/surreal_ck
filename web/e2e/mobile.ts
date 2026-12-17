import "../src/app.css";
import { mount } from "svelte";
import { editorStore } from "../src/lib/editor-store.svelte";
import Launcher from "../src/components/AiLauncher.svelte";
import Support from "../src/components/JijiSupportWidget.svelte";
import Workspace from "../src/screens/WorkspaceScreen.svelte";
import Editor from "../src/screens/EditorScreen.svelte";
import Discover from "../src/screens/DiscoverScreen.svelte";
import Billing from "../src/screens/BillingQuotaScreen.svelte";

const app = document.getElementById("app")!;
const target = document.createElement("main");
app.append(target);
const slug = "fixture";
const page = location.search.slice(1);
if (page === "discover" || page === "account") {
  mount(Support, { target: app });
} else {
  app.className = "app-with-ai";
  target.className = "app-main";
  mount(Launcher, { target: app, props: { onclick: () => {} } });
}
if (page === "editor") {
  const columns = Array.from({ length: 14 }, (_, i) => ({ key: "f" + i, label: "Column " + i, fieldType: "text" }));
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: "record:" + i, values: Object.fromEntries(columns.map(c => [c.key, c.label + " / " + i])),
  }));
  Object.defineProperties(editorStore, {
    workbook: { value: { id: "workbook:test", name: "Project overview" } },
    sheets: { value: [{ id: "sheet:test", name: "Example" }] },
    activeSheetId: { value: "sheet:test" }, rows: { value: rows }, columns: { value: columns },
    tableViewAdapter: { value: { visibleRows: rows, visibleColumns: columns, actions: { selectRow() {} } } },
    loadWorkbook: { value: async () => {} },
  });
  mount(Editor, { target, props: { slug, workbookId: "workbook:test" } });
} else if (page === "discover") mount(Discover, { target, props: { oncontact: () => {} } });
else if (page === "account") mount(Billing, { target, props: { accountKey: "example" } });
else if (page === "home" || page === "admin" || page === "billing" || page === "meeting") {
  mount(Workspace, { target, props: { slug, page } });
}
