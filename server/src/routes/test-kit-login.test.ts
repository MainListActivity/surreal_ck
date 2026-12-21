import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { TEST_KIT_LOGIN_PROOF, TEST_KIT_LOGIN_TIME, TEST_KIT_LOGIN_REDEEM_PATH, testKitLoginProofMessage } from "@surreal-ck/shared";
import { createTestKitLoginRedeemRoutes } from "./test-kit-login";

const secret = "isolated-test-edge-key";
const payload = JSON.stringify({ token: "a".repeat(64), login_challenge: "synthetic_fixture_challenge" });
function proofHeaders(at: string, body: string) {
  return {
    "Content-Type": "application/json",
    [TEST_KIT_LOGIN_TIME]: at,
    [TEST_KIT_LOGIN_PROOF]: createHmac("sha256", secret).update(testKitLoginProofMessage(at, body)).digest("hex"),
  };
}

describe("test-kit origin private redemption", () => {
  test("public requests and copied generic edge metadata cannot substitute for purpose-bound proof", async () => {
    let count = 0;
    const service = { async consumeLoginLink() { count += 1; return null; } };
    const app = createTestKitLoginRedeemRoutes(service, secret);
    const url = "http://localhost" + TEST_KIT_LOGIN_REDEEM_PATH;
    const send = (body: string, headers: HeadersInit) => app.request(url, { method: "POST", headers, body });
    expect((await send(payload, { "x-edge-proxy-secret": secret, "x-idp": "true" })).status).toBe(404);
    expect((await send(payload, proofHeaders(String(Date.now() - 60_000), payload))).status).toBe(404);
    expect((await send(payload + " ", proofHeaders(String(Date.now()), payload))).status).toBe(404);
    expect(count).toBe(0);
    expect((await send(payload, proofHeaders(String(Date.now()), payload))).status).toBe(400);
    expect(count).toBe(1);
    const unwired = createTestKitLoginRedeemRoutes(service, undefined);
    expect((await unwired.request(url, { method: "POST", body: payload, headers: proofHeaders(String(Date.now()), payload) })).status).toBe(404);
    expect(count).toBe(1);
  });
});
