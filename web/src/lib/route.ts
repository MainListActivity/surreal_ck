/**
 * 极简前端路由解析（纯函数，单测覆盖）。
 *
 * App.svelte 沿用 pathname-switch 风格，不引路由库；这里把 pathname 解析成
 * 一个判别联合，popstate/pushState 在容器层驱动。
 *
 * 支持的路由：
 * - `/auth/login`                                  → login
 * - `/auth/callback`                               → callback
 * - `/ops`                                         → 平台配额运营台
 * - `/billing/:accountKey/quota`                   → 计费账户配额
 * - `/billing/claim`                               → 托管版直购认领指引
 * - `/w/:slug`                                     → workspace（首页 shell）
 * - `/w/:slug/{docs|templates|dashboard|office|meeting|case|admin|admin-console|billing|settings|trash}` → workspace 子页面
 * - `/w/:slug/wb/:workbookId`                      → editor（默认 sheet）
 * - `/w/:slug/wb/:workbookId/sheet/:sheetId`       → editor（指定 sheet）
 * - `/form` / `/form-success`                      → 公开表单占位页
 * - `/discover`                                    → 公开发现预览（访客可用）
 * - `/claims/:slug/:token`                         → 债权人令牌填报入口（公开）
 * - `/announcements/:slug`                         → 债权人公告（公开）
 * - `/observer/:slug#token`                        → 聚合看板（凭证只在 URL fragment）
 * - 其余                                            → home
 */
export type WorkspacePage =
  | "home"
  | "docs"
  | "content"
  | "templates"
  | "dashboard"
  | "office"
  | "meeting"
  | "contacts"
  | "case"
  | "admin"
  | "admin-console"
  | "billing"
  | "settings"
  | "trash";

export type Route =
  | { kind: "login" }
  | { kind: "callback" }
  | { kind: "home" }
  | { kind: "form" }
  | { kind: "form-success" }
  | { kind: "discover" }
  | { kind: "claims-portal"; slug: string; token: string }
  | { kind: "public-announcements"; slug: string }
  | { kind: "observer-portal"; slug: string }
  | { kind: "ops" }
  | { kind: "billing-quota"; accountKey: string }
  | { kind: "billing-claim" }
  | { kind: "delivery"; orderId: string }
  | { kind: "upgrade-probe"; upgradeId: string }
  | { kind: "workspace"; slug: string; page: WorkspacePage }
  | { kind: "content-reader"; slug: string; publicId: string }
  | { kind: "editor"; slug: string; workbookId: string; sheetId: string | null };

/** 不需要登录即可由访客打开的应用路由。 */
export function isPublicRoute(value: Route): boolean {
  return (
    value.kind === "login"
    || value.kind === "callback"
    || value.kind === "form"
    || value.kind === "form-success"
    || value.kind === "discover"
    || value.kind === "claims-portal"
    || value.kind === "public-announcements"
    || value.kind === "observer-portal"
    || value.kind === "upgrade-probe"
  );
}

const UPGRADE_ID_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const WORKSPACE_PAGES: readonly WorkspacePage[] = [
  "home",
  "docs",
  "content",
  "templates",
  "dashboard",
  "office",
  "meeting",
  "contacts",
  "case",
  "admin",
  "admin-console",
  "billing",
  "settings",
  "trash",
];

/** 解析 pathname（不含 query / hash）为 {@link Route}。无法识别的一律落到 home。 */
export function parseRoute(pathname: string): Route {
  if (pathname === "/auth/login") return { kind: "login" };
  if (pathname === "/auth/callback") return { kind: "callback" };
  if (pathname === "/form") return { kind: "form" };
  if (pathname === "/form-success") return { kind: "form-success" };
  if (pathname === "/discover") return { kind: "discover" };

  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] === "billing" && segments[1] === "claim" && segments.length === 2) {
    return { kind: "billing-claim" };
  }
  if (segments[0] === "observer" && segments[1] && segments.length === 2) {
    try {
      return { kind: "observer-portal", slug: decodeURIComponent(segments[1]) };
    } catch {
      return { kind: "observer-portal", slug: segments[1] };
    }
  }
  if (segments[0] === "announcements" && segments[1] && segments.length === 2) {
    try {
      return { kind: "public-announcements", slug: decodeURIComponent(segments[1]) };
    } catch {
      return { kind: "public-announcements", slug: segments[1] };
    }
  }
  if (segments[0] === "claims" && segments[1] && segments[2] && segments.length === 3) {
    return {
      kind: "claims-portal",
      slug: decodeURIComponent(segments[1]),
      token: decodeURIComponent(segments[2]),
    };
  }
  if (segments[0] === "ops" && segments.length <= 2) {
    return { kind: "ops" };
  }
  if (segments[0] === "delivery" && segments.length === 2 && /^txn_[a-z0-9]{26}$/u.test(segments[1])) {
    return { kind: "delivery", orderId: segments[1] };
  }
  if (segments.length === 3 && segments[0] === "maintenance" && segments[1] === "verify") {
    if (UPGRADE_ID_PATH.test(segments[2])) return { kind: "upgrade-probe", upgradeId: segments[2] };
  }
  if (
    segments[0] === "billing"
    && segments[1]
    && segments[2] === "quota"
  ) {
    return {
      kind: "billing-quota",
      accountKey: decodeURIComponent(segments[1]),
    };
  }

  if (segments[0] === "w" && segments[1]) {
    const slug = decodeURIComponent(segments[1]);

    if (segments[2] === "content" && segments[3] && segments.length === 4) {
      return { kind: "content-reader", slug, publicId: decodeURIComponent(segments[3]) };
    }

    // /w/:slug/wb/:workbookId(/sheet/:sheetId)
    if (segments[2] === "wb" && segments[3]) {
      const workbookId = decodeURIComponent(segments[3]);
      const sheetId =
        segments[4] === "sheet" && segments[5] ? decodeURIComponent(segments[5]) : null;
      return { kind: "editor", slug, workbookId, sheetId };
    }

    // /w/:slug(/:page)——未知子段或 /w/:slug/wb 不完整时退回 workspace home（保 slug）。
    const sub = segments[2] ? decodeURIComponent(segments[2]) : "home";
    const page = (WORKSPACE_PAGES as readonly string[]).includes(sub)
      ? (sub as WorkspacePage)
      : "home";
    return { kind: "workspace", slug, page };
  }

  return { kind: "home" };
}

/** 反向构造编辑器 URL，供导航与 pushState 使用。 */
export function editorPath(slug: string, workbookId: string, sheetId?: string | null): string {
  const base = `/w/${encodeURIComponent(slug)}/wb/${encodeURIComponent(workbookId)}`;
  return sheetId ? `${base}/sheet/${encodeURIComponent(sheetId)}` : base;
}

/** 反向构造 workspace 页面 URL；page 省略或为 home 时只到 `/w/:slug`。 */
export function workspacePath(slug: string, page: WorkspacePage = "home"): string {
  const base = `/w/${encodeURIComponent(slug)}`;
  return page === "home" ? base : `${base}/${page}`;
}

export function contentReaderPath(slug: string, publicId: string): string {
  return `${workspacePath(slug, "content")}/${encodeURIComponent(publicId)}`;
}

export function billingQuotaPath(accountKey: string): string {
  return `/billing/${encodeURIComponent(accountKey)}/quota`;
}

export function opsQuotaPath(): string {
  return "/ops";
}

export function discoverPath(): string {
  return "/discover";
}

/** 债权人令牌填报页路径。 */
export function claimsPortalPath(slug: string, token: string): string {
  return `/claims/${encodeURIComponent(slug)}/${encodeURIComponent(token)}`;
}
