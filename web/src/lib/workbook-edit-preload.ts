export const workbookEditPreloadName = "sck-workbook-edit-preload";

export function isWorkbookEditPreloadAsset(path: string | null | undefined): path is string {
  if (typeof path !== "string") return false;
  // 只接受当前构建的网格入口及其静态依赖，不预取可选筛选面板。
  return /^\/assets\/(?:revo-grid|revogr-(?:clipboard|data|attribution)_\d+)\.entry-[A-Za-z0-9_-]{6,64}\.js$/u.test(path)
    || /^\/assets\/(?:viewport\.helpers|dimension\.helpers|debounce|events|filter\.button|header-cell-renderer|throttle|edit\.utils)-[A-Za-z0-9_-]{6,64}-[A-Za-z0-9_-]{6,64}\.js$/u.test(path);
}

/** Warm only the release's public grid entries used on opening a workbook. No app data is requested. */
export function preloadWorkbookEdit(doc: Document = document): void {
  try {
    const files = doc.head.querySelector(`meta[name="${workbookEditPreloadName}"]`)?.getAttribute("content");
    if (!files || doc.head.querySelector("link[data-workbook-edit-preload]")) return;
    for (const path of new Set(files.split(" "))) {
      if (!isWorkbookEditPreloadAsset(path)) continue;
      const link = doc.createElement("link");
      link.rel = "modulepreload";
      link.crossOrigin = "";
      link.href = path;
      link.setAttribute("fetchpriority", "low");
      link.setAttribute("data-workbook-edit-preload", "");
      doc.head.append(link);
    }
  } catch {
    // Optional in unsupported browsers and dev builds; ordinary editor loading continues.
  }
}
