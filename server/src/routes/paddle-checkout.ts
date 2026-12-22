import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { CHECKOUT_LINK_STATUS_PATH } from "@surreal-ck/shared/public-entry";
import { checkoutLinkStatusInput, createPaddleCheckoutService } from "../billing/paddle-checkout";
import type { AppBindings } from "../hono-types";
import { requireOidc } from "../middleware/oidc";

const checkoutWebsite = "https://www.maplayer.top";
const checkoutPath = "/api/workspaces/:slug/billing/checkout";

export function createPaddleCheckoutRoutes(
  service = createPaddleCheckoutService(),
  requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
) {
  return new Hono<AppBindings>()
    .options(CHECKOUT_LINK_STATUS_PATH, (c) => {
      if (c.req.header("origin") !== checkoutWebsite) return c.body(null, 403);
      c.header("Access-Control-Allow-Origin", checkoutWebsite);
      c.header("Access-Control-Allow-Methods", "POST, OPTIONS");
      c.header("Access-Control-Allow-Headers", "Content-Type");
      c.header("Vary", "Origin");
      return c.body(null, 204);
    })
    .post(CHECKOUT_LINK_STATUS_PATH, bodyLimit({ maxSize: 1024 }), async (c) => {
      c.header("Cache-Control", "no-store");
      if (c.req.header("origin") !== checkoutWebsite) return c.body(null, 403);
      c.header("Access-Control-Allow-Origin", checkoutWebsite);
      c.header("Vary", "Origin");
      const input = checkoutLinkStatusInput.safeParse(await c.req.json<unknown>().catch(() => undefined));
      // Malformed and unknown proofs have no distinct order detail or existence signal.
      return c.json({ replaced: input.success && await service.checkoutLinkReplaced(input.data) });
    })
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
