import { describe, expect, test } from "bun:test";
import { isWorkbookEditPreloadAsset, preloadWorkbookEdit } from "./workbook-edit-preload";

describe("editor static module hint", () => {
  const valid = "/assets/revogr-clipboard_3.entry-nmTD4q1j.js";

  test("only the release-local clipboard asset can be preloaded", () => {
    expect(isWorkbookEditPreloadAsset(valid)).toBe(true);
    for (const other of [null, "", "//elsewhere.example/assets/revogr-clipboard_3.entry-nmTD4q1j.js",
      "/api/session/startup-workspace", valid + "?extra=1", valid + "#x",
      "/assets/../revogr-clipboard_3.entry-nmTD4q1j.js"]) expect(isWorkbookEditPreloadAsset(other)).toBe(false);
  });

  test("the hint starts at most once and never blocks normal navigation", () => {
    const links: Record<string, unknown>[] = [];
    const doc = {
      head: {
        querySelector(selector: string) {
          return selector.startsWith("meta") ? { getAttribute: () => valid } : links[0] ?? null;
        },
        append(link: Record<string, unknown>) { links.push(link); },
      },
      createElement: () => ({ setAttribute(name: string, content: string) { Object.assign(this, { [name]: content }); } }),
    } as unknown as Document;
    preloadWorkbookEdit(doc);
    preloadWorkbookEdit(doc);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ href: valid, rel: "modulepreload", crossOrigin: "", fetchpriority: "low" });
    expect(() => preloadWorkbookEdit({} as Document)).not.toThrow();
  });
});
