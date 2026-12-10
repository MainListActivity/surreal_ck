// 零依赖常量模块：客户端 bundle 只引用这里，不得引入 zod 等重依赖（传输预算保护）。
export const RUM_PATH = "/api/rum";
export const RUM_DEFAULT_SAMPLE_RATE = 0.2;
export const RUM_ERROR_PATH = "/api/rum/error";

// 路由键表供浏览器、Worker 校验与 Node 报表共同使用；只包含公开常量模板。
// 新页面未登记时宁可合并到 /*other，绝不回传 pathname 或它的子串。
import routes from "./rum-route-templates.json";
export type RumRouteTemplate = keyof typeof routes;
export const RUM_ROUTE_TEMPLATES = /* @__PURE__ */ Object.keys(routes) as RumRouteTemplate[];
export const RUM_LANGS = ["zh", "en"] as const;

export function toRumRouteTemplate(input: string): RumRouteTemplate {
  if (Object.hasOwn(routes, input)) return input as RumRouteTemplate;
  // 静态营销路由兼容 Astro 的有/无末尾斜杠形式。
  const withSlash = input + "/";
  if (Object.hasOwn(routes, withSlash)) return withSlash as RumRouteTemplate;
  return "/*other";
}

/** 只匹配已登记的动态形态，不解析、输出或保存参数。应用首页与营销首页分桶。 */
export function webRumRouteTemplate(path: string): RumRouteTemplate {
  if (path === "/") return "/app";
  if (/[?#]/u.test(path)) return "/*other"; // 只接受 pathname
  if (/^\/w\/[^/]+$/u.test(path)) return "/w/:slug";
  if (/^\/w\/[^/]+\/(?:home|docs|content|templates|dashboard|office|meeting|case|admin|admin-console|billing|settings|trash)$/u.test(path)) return "/w/:slug/:page";
  if (/^\/w\/[^/]+\/content\/[^/]+$/u.test(path)) return "/w/:slug/content/:publicId";
  if (/^\/w\/[^/]+\/wb\/[^/]+$/u.test(path)) return "/w/:slug/wb/:workbookId";
  if (/^\/w\/[^/]+\/wb\/[^/]+\/sheet\/[^/]+$/u.test(path)) return "/w/:slug/wb/:workbookId/sheet/:sheetId";
  if (/^\/claims\/[^/]+\/[^/]+$/u.test(path)) return "/claims/:slug/:token";
  if (/^\/observer\/[^/]+$/u.test(path)) return "/observer/:slug";
  if (/^\/announcements\/[^/]+$/u.test(path)) return "/announcements/:slug";
  if (/^\/billing\/[^/]+\/quota$/u.test(path)) return "/billing/:accountKey/quota";
  if (/^\/delivery\/txn_[a-z0-9]{26}$/u.test(path)) return "/delivery/:orderId";
  if (/^\/maintenance\/verify\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(path)) return "/maintenance/verify/:upgradeId";
  return toRumRouteTemplate(path);
}
