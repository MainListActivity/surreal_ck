import type { MiddlewareHandler } from "hono";
import { applySecurityHeaders } from "@surreal-ck/shared/security-headers";
import type { AppBindings } from "../hono-types";
import { publicRequestOrigin } from "../public-entry/protection";

/** API/JSON 面统一安全头；已有更具体的路由头优先。报告目标跟随边缘转发来的公开源站。 */
export const securityHeaders: MiddlewareHandler<AppBindings> = async (c, next) => {
  await next();
  applySecurityHeaders(c.res.headers, {
    reportEndpoint: `${publicRequestOrigin(c)}/api/public/csp-report`,
  });
};
