const WORKSPACE_PAGES = new Set([
  "home", "docs", "content", "templates", "dashboard", "office", "meeting", "case",
  "admin", "admin-console", "settings", "trash",
]);
const STATIC_PATHS = new Set([
  "/meeting/roster", "/meeting/guest", "/auth/login", "/discover", "/form", "/form-success", "/trial/", "/",
]);

/** 只保留可识别的页面结构，不把工作区名、资源标识或令牌发送给客服。 */
export function safeFeedbackPage(origin: string, pathname: string): string {
  const path = `/${pathname.split(/[?#]/u, 1)[0]!.replace(/^\/+/, "")}`;
  // 编码斜杠仍可能分隔路由，先逐层解码并拆分，再识别敏感路由。
  let segments = path.split("/").slice(1);
  for (let depth = 0; depth < 20; depth += 1) {
    const next = segments.flatMap((segment) => {
      const separators = segment.replace(/%2f|%5c/giu, "/");
      let decoded: string;
      try { decoded = decodeURIComponent(separators); } catch { decoded = separators.replace(/%25/giu, "%"); }
      return decoded.split(/[\\/]/u);
    });
    if (next.length === segments.length && next.every((segment, index) => segment === segments[index])) break;
    segments = next;
    // 异常深度的反复编码无法安全识别，直接退回根路径。
    if (depth === 19) return `${origin}/`;
  }
  const [first, , third, , fifth] = segments;
  let safePath: string;
  if (first === "claims" || first === "announcements") {
    safePath = `/${first}`;
  } else if (first === "billing") {
    safePath = segments.includes("quota") ? "/billing/quota" : "/billing";
  } else if (first === "w") {
    if (third === "wb" && fifth === "sheet") safePath = "/w/wb/sheet";
    else if (third === "wb") safePath = "/w/wb";
    else if (third === "content" && segments.length >= 4) safePath = "/w/content";
    else if (segments.length === 3 && third && WORKSPACE_PAGES.has(third)) safePath = third === "home" ? "/w" : `/w/${third}`;
    else safePath = "/w";
  } else if (STATIC_PATHS.has(path)) {
    safePath = path;
  } else {
    safePath = `/${segments.map((segment) => {
      if (segment.length >= 16 || segment === "." || segment === ".." || /[\\/]/u.test(segment)) return "_";
      return encodeURIComponent(segment);
    }).join("/")}`;
  }
  return `${origin}${safePath}`;
}
