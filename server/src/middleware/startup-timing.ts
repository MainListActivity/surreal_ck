import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";

// 仅针对登录链路。只公开本次 origin 总耗时，不输出目标库、主体或鉴权细节。
export const startupTiming: MiddlewareHandler<AppBindings> = async (c, next) => {
  const start = performance.now();
  await next();
  c.header("Server-Timing", `origin;dur=${(performance.now() - start).toFixed(1)}`, { append: true });
};
