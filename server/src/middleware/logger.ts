import type { MiddlewareHandler } from "hono";

const emptyDeliveryClaims = new WeakSet<Request>();

export function markEmptyDeliveryClaim(request: Request) {
  emptyDeliveryClaims.add(request);
}

// 纯探活路由：成功（<400）时不记访问日志——它们由 caddy/CF/拨测高频轮询，
// 逐条记录只剩噪声（生产实证 /health 与 runtime-version 占访问日志量近半）。
// 失败照记：探活失败正是需要看见的信号。
const QUIET_PROBE_PATHS = new Set(["/health", "/api/ops/runtime-version"]);

export const requestLogger: MiddlewareHandler = async (c, next) => {
  const started = performance.now();

  try {
    await next();
  } finally {
    const emptyClaim = c.res.status === 200 && emptyDeliveryClaims.has(c.req.raw);
    const quietProbe = QUIET_PROBE_PATHS.has(c.req.path) && c.res.status < 400;
    if (!emptyClaim && !quietProbe) {
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      // 单行结构化 JSON：Bun 对对象参数做多行美化打印（每请求 6-8 行），
      // 是 journal 行数膨胀的主要来源；单行后 journalctl/grep 都仍是可解析的。
      console.info(`[http] ${JSON.stringify({
        method: c.req.method,
        path: c.req.path.replace(/^\/api\/claims-portal\/[^/]+\/[^/]+/u, "/api/claims-portal/[redacted]"),
        status: c.res.status,
        durationMs,
      })}`);
    }
  }
};
