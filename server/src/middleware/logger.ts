import { deliveryControlPaths } from "@surreal-ck/shared/delivery-order";
import type { MiddlewareHandler } from "hono";

const emptyDeliveryClaims = new WeakSet<Request>();

export function markEmptyDeliveryClaim(request: Request) {
  emptyDeliveryClaims.add(request);
}

export const requestLogger: MiddlewareHandler = async (c, next) => {
  const started = performance.now();

  try {
    await next();
  } finally {
    const emptyClaim = c.res.status === 200 && c.req.method === "POST" && c.req.path === deliveryControlPaths.claim
      && emptyDeliveryClaims.has(c.req.raw);
    if (!emptyClaim) {
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      console.info("[http]", {
        method: c.req.method,
        path: c.req.path.replace(/^\/api\/claims-portal\/[^/]+\/[^/]+/u, "/api/claims-portal/[redacted]"),
        status: c.res.status,
        durationMs,
      });
    }
  }
};
