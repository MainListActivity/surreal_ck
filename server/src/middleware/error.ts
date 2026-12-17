import { ROSTER_VERIFY_DENIED, ROSTER_VERIFY_PATH, publicEntry, publicRateLimited } from "@surreal-ck/shared/public-entry";
import type { ErrorHandler } from "hono";
import type { ApiError } from "@surreal-ck/shared";
import { HttpError, TokenExchangeBodyError } from "../http-error";
import type { AppBindings } from "../hono-types";
import {
  MAINTENANCE_RETRY_AFTER_SEC,
  MAINTENANCE_WRITE_FENCED_CODE,
  MaintenanceFencedError,
} from "../db/maintenance-fence";

const CLIENT_ERROR_DEDUPE_MS = 60_000;
const clientErrorLogWindow = new Map<string, { at: number; suppressed: number }>();

export const handleError: ErrorHandler<AppBindings> = (err, c) => {
  // 备份窗口维护写围栏：任何写路径触发的围栏拒绝统一映射为明确的可重试响应，
  // 不计入 unhandled error（它是预期运维状态，不是缺陷）。
  if (err instanceof MaintenanceFencedError) {
    c.header("Retry-After", String(MAINTENANCE_RETRY_AFTER_SEC));
    return c.json(
      { error: { code: MAINTENANCE_WRITE_FENCED_CODE, message: err.message } },
      503,
    );
  }
  const isHttpError = err instanceof HttpError;
  const status = isHttpError ? err.status : 500;
  const code = isHttpError ? err.code : "internal";
  const entry = publicEntry(c.req.path);
  const observer = entry?.area === "observer" || /^\/api\/workspaces\/[^/]+\/observer-portal\//u.test(c.req.path);
  const message = isHttpError ? err.message : entry?.area === "roster" ? "名册会议服务暂不可用，请稍后重试"
    : entry?.area === "claims" ? "操作暂未完成，请稍后重试" : "Internal server error";

  const rosterVerify = c.req.path === ROSTER_VERIFY_PATH;
  const path = c.req.path.replace(/^\/api\/claims-portal\/([^/]+)\/[^/]+/u, "/api/claims-portal/$1/[redacted]");
  if (status < 500) {
    // 预期内 4xx（缺 token、凭证无效、限流等）是客户端/扫描器噪声而非运行缺陷：
    // 降级为 warn 单行、不带堆栈，并按 method+path+status+code 60 秒窗口合并计数——
    // 窗口内的重复发生并入下一行的 suppressed 计数，不逐条刷屏，总量可观测性保留。
    const key = `${c.req.method} ${path} ${status} ${code}`;
    const now = Date.now();
    const entry0 = clientErrorLogWindow.get(key) ?? { at: 0, suppressed: 0 };
    if (now - entry0.at >= CLIENT_ERROR_DEDUPE_MS) {
      clientErrorLogWindow.set(key, { at: now, suppressed: 0 });
      console.warn(`[http] client error ${JSON.stringify({
        method: c.req.method, path, status, code,
        ...(entry0.suppressed > 0 ? { suppressed: entry0.suppressed } : {}),
      })}`);
      if (clientErrorLogWindow.size > 500) {
        for (const [k, v] of clientErrorLogWindow) {
          if (now - v.at >= CLIENT_ERROR_DEDUPE_MS) clientErrorLogWindow.delete(k);
        }
      }
    } else {
      clientErrorLogWindow.set(key, { at: entry0.at, suppressed: entry0.suppressed + 1 });
    }
  } else if (c.req.method === "POST" && c.req.path === "/api/auth/token") {
    // Never serialize the exception, request, response body or untrusted detail fields.
    const exchangeFailure = isHttpError && status === 502 && code === "oidc-token-exchange-failed";
    const details = exchangeFailure
      ? err.details as { reason?: unknown; upstreamStatus?: unknown } | null | undefined : null;
    const reason = details?.reason;
    const upstream = err instanceof TokenExchangeBodyError ? err.receivedStatus : details?.upstreamStatus;
    console.error(`[http] unhandled error ${JSON.stringify({
      method: "POST",
      path: "/api/auth/token",
      status,
      code: exchangeFailure ? "oidc-token-exchange-failed" : "internal",
      reason: reason === "timeout" || reason === "network" || reason === "invalid_json" || reason === "upstream_status"
        ? reason : "unknown",
      upstreamStatus: typeof upstream === "number" && Number.isInteger(upstream) && upstream >= 100 && upstream <= 599 ? upstream : null,
    })}`);
  } else if (!rosterVerify || code !== ROSTER_VERIFY_DENIED.code) {
    console.error(`[http] unhandled error ${JSON.stringify({
      method: c.req.method,
      path,
      status,
      code,
      // 数据库或上游错误的文本可能包含核验请求涉及的数据。
      stack: !observer && !rosterVerify && entry?.area !== "claims" && err instanceof Error ? err.stack : undefined,
    })}`);
  }

  if (status === 429 && entry) return publicRateLimited();

  const body: ApiError = {
    error: {
      code,
      message,
      ...(isHttpError && err.details !== undefined ? { details: err.details } : {}),
    },
  };

  return c.json(body, status as never);
};
