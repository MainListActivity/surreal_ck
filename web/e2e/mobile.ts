import "../src/app.css";
import { mount } from "svelte";
import FieldsModal from "../src/features/editor/modals/FieldsModal.svelte";
import { editorUi } from "../src/features/editor/lib/editor-ui.svelte";
import { calendarFormatPreviewRows } from "../src/lib/date-format-preview";
import { DateTime } from "surrealdb";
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
if (page === "calendar-preview") {
  const columns = [{ key: "due", label: "合成日期", fieldType: "date", dateFormat: "YYYY-MM-DD HH:mm:ss" }];
  const rows = [{ id: "record:1", due: new DateTime("2026-03-08T00:00:00Z") },
    { id: "record:2", due: new DateTime("2026-12-24T16:00:00.000000001Z") }, { id: "record:3" }];
  let pending = "";
  let sequence = 0;
  app.dataset.calendarWrites = "0";
  Object.defineProperties(editorStore, {
    activeSheetId: { value: "sheet:test" }, columns: { value: columns },
    planCalendarFormat: { value: async (key: string, format: string) => {
      pending = `preview-${++sequence}`;
      return { token: pending, fieldKey: key, fieldLabel: "合成日期", dateFormat: format,
        ...calendarFormatPreviewRows(rows, key, format) };
    }},
    clearCalendarFormatPreview: { value: () => { pending = ""; } },
    confirmCalendarFormat: { value: async (token: string) => {
      if (token !== pending) return false;
      pending = "";
      if (app.dataset.calendarFail === "true") return false;
      app.dataset.calendarWrites = String(Number(app.dataset.calendarWrites) + 1);
      return true;
    }},
  });
  mount(FieldsModal, { target });
  editorUi.openFieldEditor("due");
} else if (page === "editor") {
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
