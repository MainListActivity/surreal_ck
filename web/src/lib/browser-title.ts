import { billingZh } from "./i18n/billing.zh";
import { shellZh, type ShellMessages } from "./i18n/shell.zh";
import type { Route, WorkspacePage } from "./route";

const WORKSPACE_PAGE_TITLE_KEYS = {
  docs: "documents",
  content: "content",
  templates: "templates",
  dashboard: "dashboard",
  office: "office",
  meeting: "meetings",
  contacts: "contacts",
  case: "cases",
  admin: "workspaceSettings",
  "admin-console": "sqlConsole",
  settings: "profile",
  trash: "trash",
} satisfies Record<Exclude<WorkspacePage, "home" | "billing">, keyof ShellMessages>;

export type BrowserTitleInput = {
  route: Route;
  workspaceSlug?: string | null;
  workspaceName?: string | null;
  billingPageTitle?: string;
  loadedWorkbookId?: string | null;
  workbookName?: string | null;
  activeSheetId?: string | null;
  sheetName?: string | null;
  dashboardWorkbookId?: string | null;
  dashboardTitle?: string | null;
  editorPageKind?: "sheet" | "dashboard";
};

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * 统一生成浏览器标签页标题。路由负责页面语义，store 中已经加载的展示名负责补充上下文；
 * 永不把 SurrealDB record id 当作面向用户的标题兜底。
 */
export function buildBrowserTitle(input: BrowserTitleInput, copy: ShellMessages = shellZh): string {
  const { route } = input;
  const title = (...parts: Array<string | null | undefined>): string =>
    [...parts.map(clean).filter((part): part is string => part !== null), copy.brand].join(" - ");

  if (route.kind === "home") return copy.brand;
  if (route.kind === "login") return title(copy.login);
  if (route.kind === "callback") return title(copy.signingIn);
  if (route.kind === "form") return title(copy.publicForm);
  if (route.kind === "form-success") return title(copy.formSubmitted);
  if (route.kind === "ops") return title(copy.quotaOps);
  if (route.kind === "discover") return title(copy.coverage);
  if (route.kind === "claims-portal") return title(copy.claimsPortal);
  if (route.kind === "public-announcements") return title(copy.creditorAnnouncements);
  if (route.kind === "observer-portal") return title(copy.observerDashboard);
  if (route.kind === "billing-claim") return title(input.billingPageTitle ?? billingZh.claim.title);
  if (route.kind === "billing-quota") {
    return title(copy.billingQuota, route.accountKey);
  }
  if (route.kind === "delivery") return title(copy.pages.delivery, route.orderId);
  if (route.kind === "upgrade-probe") return title(copy.pages.probe);

  const workspaceMatchesRoute = input.workspaceSlug === undefined || input.workspaceSlug === route.slug;
  const workspaceName = (workspaceMatchesRoute ? clean(input.workspaceName) : null) ?? route.slug;

  if (route.kind === "workspace") {
    if (route.page === "home") return title(workspaceName);
    if (route.page === "billing") return title(input.billingPageTitle ?? billingZh.title, workspaceName);
    return title(copy[WORKSPACE_PAGE_TITLE_KEYS[route.page]], workspaceName);
  }
  if (route.kind === "content-reader") return title(copy.contentReader, workspaceName);

  const workbookMatchesRoute = input.loadedWorkbookId === undefined
    || input.loadedWorkbookId === route.workbookId;
  const workbookName = workbookMatchesRoute ? clean(input.workbookName) : null;
  if (input.editorPageKind === "dashboard") {
    const dashboardMatchesWorkbook = input.dashboardWorkbookId === undefined
      || input.dashboardWorkbookId === route.workbookId;
    return workbookName && dashboardMatchesWorkbook
      ? title(clean(input.dashboardTitle) ?? copy.dashboard, workbookName)
      : title(copy.workbook, workspaceName);
  }

  const sheetMatchesRoute = route.sheetId === null
    || input.activeSheetId === undefined
    || input.activeSheetId === route.sheetId;
  if (workbookName) return title(sheetMatchesRoute ? clean(input.sheetName) : null, workbookName);
  return title(copy.workbook, workspaceName);
}
