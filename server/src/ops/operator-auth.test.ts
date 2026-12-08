import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK } from "jose";
import { overrideEnv } from "../env";
import type { AppBindings } from "../hono-types";
import { handleError } from "../middleware/error";
import { requirePlatformOperator, type PlatformOperatorCapabilityReader } from "./operator-auth";
import type { OidcTokenActivityChecker } from "../oidc/introspection";

const issuer = "http://127.0.0.1:18082/issuer";
const opsAudience = "https://ops.example.test/mcp";
const clientAudience = "https://auth.example.test";
const jwksPort = 18082;

let privateKey: CryptoKey;
let publicJwk: JWK;
let jwksServer: ReturnType<typeof Bun.serve>;
let originalEnv: Record<string, unknown>;

async function signToken(audience: string, subject = "operator:ada", claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ email: "operator@example.test", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "ops-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setExpirationTime("5m")
    .sign(privateKey);
}

describe("platform operator authentication", () => {
  beforeAll(async () => {
    const { env } = await import("../env");
    originalEnv = { ...env };
    overrideEnv({
      NODE_ENV: "test",
      OIDC_ISSUER: issuer,
      OIDC_JWKS_URL: `http://127.0.0.1:${jwksPort}/jwks`,
      OIDC_AUDIENCE: clientAudience,
      OIDC_OPS_AUDIENCE: opsAudience,
    });
    const keyPair = await generateKeyPair("RS256", { extractable: true });
    privateKey = keyPair.privateKey;
    publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: "ops-key", alg: "RS256", use: "sig" };
    jwksServer = Bun.serve({
      port: jwksPort,
      fetch(request) {
        return new URL(request.url).pathname === "/jwks"
          ? Response.json({ keys: [publicJwk] })
          : new Response("not found", { status: 404 });
      },
    });
  });

  afterAll(() => {
    jwksServer.stop(true);
    overrideEnv(originalEnv as never);
  });

  function createApp(
    reader: PlatformOperatorCapabilityReader,
    tokenActivityChecker?: OidcTokenActivityChecker,
  ): Hono<AppBindings> {
    const app = new Hono<AppBindings>();
    app.onError(handleError);
    app.get("/ops", requirePlatformOperator("content.read", { reader, tokenActivityChecker }), (c) =>
      c.json({ subject: c.var.platformOperator.subject, capabilities: c.var.platformOperator.capabilities }),
    );
    app.get("/publish", requirePlatformOperator("content.publish", { reader, tokenActivityChecker }), (c) =>
      c.json({ ok: true }),
    );
    return app;
  }

  test("requires the separate ops audience and live capability lookup", async () => {
    let revoked = false;
    const reader: PlatformOperatorCapabilityReader = {
      async getCapabilities(subject) {
        expect(subject).toBe("operator:ada");
        return revoked ? [] : ["content.read"];
      },
    };
    const app = createApp(reader);
    const valid = await app.fetch(new Request("http://localhost/ops", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ subject: "operator:ada", capabilities: ["content.read"] });

    const wrongAudience = await app.fetch(new Request("http://localhost/ops", {
      headers: { authorization: `Bearer ${await signToken(clientAudience)}` },
    }));
    expect(wrongAudience.status).toBe(401);
    expect(await wrongAudience.json()).toMatchObject({ error: { code: "oidc-ops-audience-invalid" } });

    revoked = true;
    const afterRevocation = await app.fetch(new Request("http://localhost/ops", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));
    expect(afterRevocation.status).toBe(403);
    expect(await afterRevocation.json()).toMatchObject({ error: { code: "platform-operator-inactive" } });
  });


  test("ordinary customer or billing-admin JWT claims do not become control-plane access without operator capability", async () => {
    const reader: PlatformOperatorCapabilityReader = {
      async getCapabilities(subject) {
        return subject === "operator:ada" ? ["content.read"] : [];
      },
    };
    const app = createApp(reader);

    const workspaceLessOperator = await app.fetch(new Request("http://localhost/ops", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));
    expect(workspaceLessOperator.status).toBe(200);

    for (const subject of ["customer:ordinary", "billing-admin:acme"]) {
      const denied = await app.fetch(new Request("http://localhost/ops", {
        headers: { authorization: `Bearer ${await signToken(opsAudience, subject, { db: "ws_customer", ac: "admin" })}` },
      }));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "platform-operator-inactive" } });
    }
  });

  test("forged signed subject, disabled operator and read-only capability are rejected at execution time", async () => {
    const disabled = new Set(["operator:disabled"]);
    const reader: PlatformOperatorCapabilityReader = {
      async getCapabilities(subject) {
        if (disabled.has(subject)) return [];
        return subject === "operator:ada" ? ["content.read"] : [];
      },
    };
    const app = createApp(reader);

    for (const subject of ["operator:attacker", "operator:disabled"]) {
      const response = await app.fetch(new Request("http://localhost/ops", {
        headers: { authorization: `Bearer ${await signToken(opsAudience, subject)}` },
      }));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "platform-operator-inactive" } });
    }

    const readOnlyPublish = await app.fetch(new Request("http://localhost/publish", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));
    expect(readOnlyPublish.status).toBe(403);
    expect(await readOnlyPublish.json()).toMatchObject({ error: { code: "platform-operator-capability-missing" } });
  });

  test("rejects a JWT that the IdP reports as revoked", async () => {
    const reader: PlatformOperatorCapabilityReader = {
      async getCapabilities() {
        return ["content.read"];
      },
    };
    const app = createApp(reader, async () => false);
    const response = await app.fetch(new Request("http://localhost/ops", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "oidc-revoked" } });
  });

  test("uses the operator registry as the trusted human or agent classification", async () => {
    const reader: PlatformOperatorCapabilityReader = {
      async getCapabilities() { return ["content.read"]; },
      async getKind() { return "agent"; },
    };
    const app = new Hono<AppBindings>();
    app.onError(handleError);
    app.get("/kind", requirePlatformOperator("content.read", { reader }), (c) => c.json({ kind: c.var.platformOperator.kind }));
    const response = await app.fetch(new Request("http://localhost/kind", {
      headers: { authorization: `Bearer ${await signToken(opsAudience)}` },
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: "agent" });
  });
});
