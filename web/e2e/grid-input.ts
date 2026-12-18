import { defineCustomElements } from "@revolist/revogrid/loader";
import { createGridDraftCapture } from "../src/features/editor/lib/grid-session-draft";

if (new URLSearchParams(location.search).has("refresh-notice")) {
  const { installUpdateNotice } = await import("../src/lib/runtime-update");
  installUpdateNotice(undefined);
}

if (new URLSearchParams(location.search).has("row-order")) {
  await import("./grid-row-order");
} else {
  defineCustomElements();
  await customElements.whenDefined("revo-grid");
  const grid = document.querySelector("revo-grid")!;
  await grid.componentOnReady();
  grid.columns = [{ prop: "name", name: "名称" }, { prop: "note", name: "备注" }];
  grid.source = [{ name: "原值" }, { name: "第二行" }];
  grid.range = true;
  grid.useClipboard = true;
  grid.applyOnClose = true;
  createGridDraftCapture(grid, { sheetId: () => "sheet:test", cellAt: () => null, pagePath: () => location.pathname });
}
