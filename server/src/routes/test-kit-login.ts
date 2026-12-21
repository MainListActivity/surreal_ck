import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { TestKitService } from "../test-kit/service";

/**
 * Redeems only a previously issued bearer credential AND its bound OIDC
 * challenge. It never lists, provisions, signs sessions or accepts a subject
 * from the request. The IdP independently checks the active ck test identity.
 */
export function createTestKitLoginRedeemRoutes(service: Pick<TestKitService, "consumeLoginLink">) {
  const app = new Hono();
  app.post("/api/test-kit/login/redeem", bodyLimit({ maxSize: 2048 }), async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const body = await c.req.json<{ token?: unknown; login_challenge?: unknown }>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).sort().join(",") !== "login_challenge,token"
      || typeof body.token !== "string" || typeof body.login_challenge !== "string") {
      return c.json({ error: "invalid_or_expired_token" }, 400);
    }
    const result = await service.consumeLoginLink(body.token, body.login_challenge);
    if (!result) return c.json({ error: "invalid_or_expired_token" }, 400);
    return c.json({ subject: result.subject, expires_at: result.expiresAt });
  });
  return app;
}
