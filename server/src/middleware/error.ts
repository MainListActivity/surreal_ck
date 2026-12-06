import { ROSTER_VERIFY_DENIED, ROSTER_VERIFY_PATH, publicEntry, publicRateLimited } from "@surreal-ck/shared/public-entry";
import type { ErrorHandler } from "hono";
import type { ApiError } from "@surreal-ck/shared";
import { HttpError } from "../http-error";
import type { AppBindings } from "../hono-types";

export const handleError: ErrorHandler<AppBindings> = (err, c) => {
  const isHttpError = err instanceof HttpError;
  const status = isHttpError ? err.status : 500;
  const code = isHttpError ? err.code : "internal";
  const entry = publicEntry(c.req.path);
  const observer = entry?.area === "observer" || /^\/api\/workspaces\/[^/]+\/observer-portal\//u.test(c.req.path);
  const message = isHttpError ? err.message : entry?.area === "roster" ? "名册会议服务暂不可用，请稍后重试"
    : entry?.area === "claims" ? "操作暂未完成，请稍后重试" : "Internal server error";

  const rosterVerify = c.req.path === ROSTER_VERIFY_PATH;
  if (!rosterVerify || code !== ROSTER_VERIFY_DENIED.code) {
    console.error("[http] unhandled error", {
      method: c.req.method,
      path: c.req.path.replace(/^\/api\/claims-portal\/([^/]+)\/[^/]+/u, "/api/claims-portal/$1/[redacted]"),
      status,
      code,
      // 数据库或上游错误的文本可能包含核验请求涉及的数据。
      stack: !observer && !rosterVerify && entry?.area !== "claims" && err instanceof Error ? err.stack : undefined,
    });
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
