import type { MiddlewareHandler } from "hono";
import { applySecurityHeaders } from "@surreal-ck/shared/security-headers";
import type { AppBindings } from "../hono-types";

/** API/JSON 面统一安全头；已有更具体的路由头优先。 */
export const securityHeaders: MiddlewareHandler<AppBindings> = async (c, next) => {
  await next();
  applySecurityHeaders(c.res.headers);
};
