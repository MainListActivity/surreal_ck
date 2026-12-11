import type { MiddlewareHandler } from "hono";
import { HttpError } from "../http-error";

export const bridgeReadonly = () => new HttpError(503, "meeting-sfu-readonly", "服务正在发布切换，请稍后重试");

/**
 * 桥接期统一闸：发布切换的只读副本里，会议控制类写请求（踢人、拒绝、撤权、结束、
 * 录制、准入）在路由层、任何副作用之前一律 503 可重试。只放行信令、续租与只读：
 * GET/HEAD 一律放行，POST/PUT/DELETE 按各模块端点语义显式放行清单。
 * SFU 方法内的 assertMutable 是内部调用路径（v2 心跳同步等）的兜底，两层不互相替代。
 */
export function bridgeReadonlyGate(isReadonly: () => boolean, allow: (method: string, path: string) => boolean): MiddlewareHandler {
  return async (c, next) => {
    const readonly = isReadonly();
    if (!readonly || c.req.method === "GET" || c.req.method === "HEAD" || allow(c.req.method, c.req.path)) {
      return next();
    }
    throw bridgeReadonly();
  };
}
