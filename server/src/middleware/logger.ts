import type { MiddlewareHandler } from "hono";

const emptyDeliveryClaims = new WeakSet<Request>();

export function markEmptyDeliveryClaim(request: Request) {
  emptyDeliveryClaims.add(request);
}

// 纯探活路由：成功（<400）时不记访问日志——它们由 caddy/CF/拨测高频轮询，
// 逐条记录只剩噪声（生产实证 /health 与 runtime-version 占访问日志量近半）。
// 失败照记：探活失败正是需要看见的信号。
const QUIET_PROBE_PATHS = new Set(["/health", "/api/health", "/api/ops/runtime-version"]);

export type HttpRouteBucket = {
  count: number;
  totalMs: number;
  maxMs: number;
};

export type HttpLogAggregator = {
  /** 成功请求进分钟桶；桶以路由+状态为键累积计数与耗时。 */
  record(method: string, path: string, status: number, durationMs: number): void;
  /** 把当前桶汇总成一行打出并清空；空桶不产出（空闲期零日志）。 */
  flush(): void;
  stop(): void;
};

export type HttpLogAggregatorOptions = {
  flushIntervalMs?: number;
  sink?: (line: string) => void;
  setIntervalFn?: (handler: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
};

/**
 * 成功（<400）访问日志的按分钟聚合：生产实证成功请求逐条记是 hono 日志量
 * 大头之一（轮询类路由 200/202 每天数千行），而日志里本就没有请求级关联 id，
 * 逐条与逐分钟汇总承载的排障信息等价——保留每路由 count/avg/max 耗时分布，
 * 错误（>=400）仍逐条即记，安全与排障信号零损失。
 * 聚合产线固定每分钟一行：空闲分钟零产出，行数与请求量脱钩（上限 1440 行/天）。
 */
export function createHttpLogAggregator(options: HttpLogAggregatorOptions = {}): HttpLogAggregator {
  const flushIntervalMs = options.flushIntervalMs ?? 60_000;
  const sink = options.sink ?? ((line: string) => console.info(line));
  const setIntervalFn = options.setIntervalFn ?? ((handler: () => void, ms: number) => setInterval(handler, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as Parameters<typeof clearInterval>[0]));
  const buckets = new Map<string, HttpRouteBucket>();

  const flush = () => {
    if (buckets.size === 0) return;
    const routes: Record<string, { count: number; avgMs: number; maxMs: number }> = {};
    let total = 0;
    for (const [key, bucket] of buckets) {
      total += bucket.count;
      routes[key] = {
        count: bucket.count,
        avgMs: Math.round((bucket.totalMs / bucket.count) * 10) / 10,
        maxMs: Math.round(bucket.maxMs * 10) / 10,
      };
    }
    buckets.clear();
    sink(`[http] ${JSON.stringify({ windowSec: Math.round(flushIntervalMs / 1000), total, routes })}`);
  };

  const timer = setIntervalFn(flush, flushIntervalMs);
  // 不挂住事件循环：测试进程与一次性 CLI 不会因聚合器定时器无法退出。
  (timer as { unref?: () => void }).unref?.();

  return {
    record(method, path, status, durationMs) {
      const key = `${method} ${path} ${status}`;
      const bucket = buckets.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
      bucket.count += 1;
      bucket.totalMs += durationMs;
      bucket.maxMs = Math.max(bucket.maxMs, durationMs);
      buckets.set(key, bucket);
    },
    flush,
    stop() {
      clearIntervalFn(timer);
      flush();
    },
  };
}

let shared: HttpLogAggregator | undefined;

/** 进程级共享聚合器（懒启动）；测试应自行 createHttpLogAggregator 隔离。 */
export function sharedHttpLogAggregator(): HttpLogAggregator {
  shared ??= createHttpLogAggregator();
  return shared;
}

/** 关停时刷出残留桶：重启/发布窗口的最后一批成功请求不丢统计。 */
export function flushSharedHttpLog(): void {
  shared?.flush();
}

export type RequestLoggerOptions = {
  aggregator?: Pick<HttpLogAggregator, "record">;
};

function createRequestLogger(options: RequestLoggerOptions): MiddlewareHandler {
  return async (c, next) => {
    const started = performance.now();

    try {
      await next();
    } finally {
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      const emptyClaim = c.res.status === 200 && emptyDeliveryClaims.has(c.req.raw);
      const quietProbe = QUIET_PROBE_PATHS.has(c.req.path) && c.res.status < 400;
      if (!emptyClaim && !quietProbe) {
        const path = c.req.path.replace(/^\/api\/claims-portal\/[^/]+\/[^/]+/u, "/api/claims-portal/[redacted]");
        if (c.res.status < 400) {
          options.aggregator?.record(c.req.method, path, c.res.status, durationMs);
        } else {
          // 错误与安全事件逐条即记：401/403 是审计信号，5xx 是故障信号，不进聚合桶。
          console.info(`[http] ${JSON.stringify({
            method: c.req.method,
            path,
            status: c.res.status,
            durationMs,
          })}`);
        }
      }
    }
  };
}

// 懒引用共享聚合器：模块加载不产生副作用（定时器只在首个请求到达时启动），
// 测试进程 import 应用链不会被隐式定时器污染。
export const requestLogger: MiddlewareHandler = createRequestLogger({
  aggregator: {
    record: (method, path, status, durationMs) => sharedHttpLogAggregator().record(method, path, status, durationMs),
  },
});

export { createRequestLogger };
