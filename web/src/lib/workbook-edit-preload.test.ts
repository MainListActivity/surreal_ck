import { describe, expect, test } from "bun:test";
import { isWorkbookEditPreloadAsset, preloadWorkbookEdit } from "./workbook-edit-preload";

describe("editor static module hint", () => {
  const valid = "/assets/revogr-clipboard_3.entry-nmTD4q1j.js";

  test("only release-local grid assets can be preloaded", () => {
    expect(isWorkbookEditPreloadAsset(valid)).toBe(true);
    expect(isWorkbookEditPreloadAsset("/assets/revo-grid.entry-Ab123456.js")).toBe(true);
    expect(isWorkbookEditPreloadAsset("/assets/revogr-data_4.entry-Ab123456.js")).toBe(true);
    expect(isWorkbookEditPreloadAsset("/assets/events-Ab123456-Zx098765.js")).toBe(true);
    for (const other of ["/assets/revogr-filter-panel.entry-Ab123456.js", "/assets/App-Ab123456.js", null, "", "//elsewhere.example/assets/revogr-clipboard_3.entry-nmTD4q1j.js",
      "/api/session/startup-workspace", valid + "?extra=1", valid + "#x",
      "/assets/../revogr-clipboard_3.entry-nmTD4q1j.js"]) expect(isWorkbookEditPreloadAsset(other)).toBe(false);
  });

  test("the hint starts at most once and never blocks normal navigation", () => {
    const links: Record<string, unknown>[] = [];
    const doc = {
      head: {
        querySelector(selector: string) {
          return selector.startsWith("meta") ? { getAttribute: () => [valid, valid, "/assets/revo-grid.entry-Ab123456.js", "/api/session"].join(" ") } : links[0] ?? null;
        },
        append(link: Record<string, unknown>) { links.push(link); },
      },
      createElement: () => ({ setAttribute(name: string, content: string) { Object.assign(this, { [name]: content }); } }),
    } as unknown as Document;
    preloadWorkbookEdit(doc);
    preloadWorkbookEdit(doc);
    expect(links).toHaveLength(2);
    expect(links[1]?.href).toBe("/assets/revo-grid.entry-Ab123456.js");
    expect(links[0]).toMatchObject({ href: valid, rel: "modulepreload", crossOrigin: "", fetchpriority: "low" });
    expect(() => preloadWorkbookEdit({} as Document)).not.toThrow();
  });
});
