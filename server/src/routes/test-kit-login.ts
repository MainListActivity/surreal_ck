import { createHmac, timingSafeEqual } from "node:crypto";
import {
  TEST_KIT_LOGIN_BODY_MAX, TEST_KIT_LOGIN_PROOF, TEST_KIT_LOGIN_PROOF_WINDOW_MS,
  TEST_KIT_LOGIN_REDEEM_PATH, TEST_KIT_LOGIN_TIME, testKitLoginProofMessage,
} from "@surreal-ck/shared";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { TestKitService } from "../test-kit/service";

/** Require the private edge hop in addition to the bound one-shot credential. */
export function createTestKitLoginRedeemRoutes(
  service: Pick<TestKitService, "consumeLoginLink">, edgeSecret: string | undefined,
) {
  const app = new Hono();
  app.post(TEST_KIT_LOGIN_REDEEM_PATH, bodyLimit({ maxSize: TEST_KIT_LOGIN_BODY_MAX }), async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const sig = c.req.header(TEST_KIT_LOGIN_PROOF);
    const sentAt = c.req.header(TEST_KIT_LOGIN_TIME);
    if (!edgeSecret || !sig || !/^[0-9a-f]{64}$/.test(sig) || !sentAt
      || !/^[0-9]{13}$/.test(sentAt) || Math.abs(Date.now() - Number(sentAt)) > TEST_KIT_LOGIN_PROOF_WINDOW_MS) {
      return c.body(null, 404);
    }
    const raw = await c.req.text().catch(() => "");
    const expected = createHmac("sha256", edgeSecret).update(testKitLoginProofMessage(sentAt, raw)).digest();
    if (!timingSafeEqual(Buffer.from(sig, "hex"), expected)) return c.body(null, 404);
    let input: unknown;
    try { input = JSON.parse(raw); } catch { input = null; }
    const body = input as { token?: unknown; login_challenge?: unknown } | null;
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
