export const workbookEditPreloadName = "sck-workbook-edit-preload";

export function isWorkbookEditPreloadAsset(path: string | null | undefined): path is string {
  return typeof path === "string" && /^\/assets\/revogr-clipboard_\d+\.entry-[A-Za-z0-9_-]{6,64}\.js$/u.test(path);
}

/** Warm only the release's public static editor leaf. No app data is requested. */
export function preloadWorkbookEdit(doc: Document = document): void {
  try {
    const path = doc.head.querySelector(`meta[name="${workbookEditPreloadName}"]`)?.getAttribute("content");
    if (!isWorkbookEditPreloadAsset(path) || doc.head.querySelector("link[data-workbook-edit-preload]")) return;
    const link = doc.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "";
    link.href = path;
    link.setAttribute("fetchpriority", "low");
    link.setAttribute("data-workbook-edit-preload", "");
    doc.head.append(link);
  } catch {
    // Optional in unsupported browsers and dev builds; ordinary editor loading continues.
  }
}
