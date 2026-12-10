import type { MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import type { AppBindings } from "../hono-types";
import { originRelease } from "../ops/runtime-version";

// 边缘观测头：给 edge worker 提供路由模板与 release 标识做按路由延迟/错误率采集。
// 头是响应私有契约——edge 读取后剥离，不下发给浏览器；缺失时 edge 侧归入 unknown。
// routePath(c, -1) 取最末匹配（真正的端点注册模式），未匹配时 hono 归为 "/*"，基数恒定。
// 头的命名带 sck 前缀避免与上游/下游通用头碰撞；edge 剥离逻辑见 cloudflare/edge-proxy.ts。
export const edgeObservabilityHeaders: MiddlewareHandler<AppBindings> = async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  try {
    c.res.headers.set("x-sck-route-template", routePath(c, -1) || "__unmatched__");
    c.res.headers.set("x-sck-release", originRelease.sha ?? "unknown");
  } catch {
    // 流式/升级响应头不可变时跳过——该请求在 edge 侧归入 unknown，不影响响应本身。
  }
};
