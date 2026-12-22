import { Hono, type MiddlewareHandler } from "hono";
import { createPaddleCheckoutService } from "../billing/paddle-checkout";
import type { AppBindings } from "../hono-types";
import { requireOidc } from "../middleware/oidc";

const checkoutPath = "/api/workspaces/:slug/billing/checkout";

export function createPaddleCheckoutRoutes(
  service = createPaddleCheckoutService(),
  requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
) {
  return new Hono<AppBindings>()
    .get(checkoutPath, requireUser(), async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json(await service.status(c.req.param("slug"), c.var.user));
    })
    .post(checkoutPath, requireUser(), async (c) => {
      c.header("Cache-Control", "no-store");
      const choice = await c.req.json<unknown>().catch(() => undefined);
      return c.json(await service.issue(c.req.param("slug"), c.var.user, choice), 201);
    });
}
