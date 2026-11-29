import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK } from "jose";
import { env, overrideEnv, type ServerEnv } from "../env";
import type { AppBindings } from "../hono-types";
import type { OidcUpstreamFailureDetails } from "../oidc/upstream-fetch";
import { handleError } from "./error";
import { requireOidc } from "./oidc";

const issuer = "https://idp.example.test/issuer";
const audience = "surreal-ck-test";
const jwksDiagnostic = "[oidc] JWKS upstream request failed";
const upstreamFixture = "fixture upstream error context";

let privateKey: CryptoKey;
let wrongPrivateKey: CryptoKey;
let publicJwk: JWK;
let jwksServer: ReturnType<typeof Bun.serve>;
let jwksUrl: string;
let jwksHits = 0;

function createProtectedApp(): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  app.onError(handleError);
  app.get("/protected", requireOidc(), (c) =>
    c.json({
      subject: c.var.user.subject,
      email: c.var.user.email,
    })
  );
  return app;
}

async function signToken(
  overrides: {
    subject?: string;
    email?: string | null;
    audience?: string;
    expiresIn?: string;
    useWrongKey?: boolean;
  } = {},
): Promise<string> {
  const payload: Record<string, unknown> = {};
  if (overrides.email !== null) {
    payload.email = overrides.email ?? "ada@example.test";
  }

  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(issuer)
    .setAudience(overrides.audience ?? audience)
    .setSubject(overrides.subject ?? "user:ada")
    .setExpirationTime(overrides.expiresIn ?? "5m")
    .sign(overrides.useWrongKey ? wrongPrivateKey : privateKey);
}

describe("OIDC middleware", () => {
  let originalEnv: ServerEnv;
  const originalError = console.error;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    originalEnv = { ...env };

    const keyPair = await generateKeyPair("RS256", { extractable: true });
    const wrongKeyPair = await generateKeyPair("RS256", { extractable: true });
    privateKey = keyPair.privateKey;
    wrongPrivateKey = wrongKeyPair.privateKey;
    publicJwk = {
      ...(await exportJWK(keyPair.publicKey)),
      kid: "test-key",
      alg: "RS256",
      use: "sig",
    };

    jwksServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/jwks") {
          jwksHits += 1;
          return Response.json({ keys: [publicJwk] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    jwksUrl = new URL("/jwks", jwksServer.url).href;
    overrideEnv({ OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience, OIDC_JWKS_URL: jwksUrl });
  });

  afterAll(() => {
    jwksServer.stop(true);
    overrideEnv(originalEnv);
  });

  afterEach(() => {
    console.error = originalError;
    globalThis.fetch = originalFetch;
    overrideEnv({ OIDC_JWKS_URL: jwksUrl });
  });

  test("rejects protected routes without a bearer token", async () => {
    const app = createProtectedApp();

    const response = await app.fetch(new Request("http://localhost/protected"));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "oidc-missing" },
    });
  });

  test("accepts a valid token and reuses JWKS inside the cache window", async () => {
    const app = createProtectedApp();
    jwksHits = 0;

    const first = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${await signToken()}` },
      }),
    );
    const second = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${await signToken({ subject: "user:grace" })}` },
      }),
    );

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ subject: "user:ada", email: "ada@example.test" });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ subject: "user:grace", email: "ada@example.test" });
    expect(jwksHits).toBe(1);
  });

  test("reads the email claim into the session", async () => {
    const app = createProtectedApp();

    const response = await app.fetch(
      new Request("http://localhost/protected", {
        headers: {
          authorization: `Bearer ${await signToken({
            email: "creditor@example.test",
          })}`,
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      subject: "user:ada",
      email: "creditor@example.test",
    });
  });

  test("leaves email undefined when the claim is absent", async () => {
    const app = createProtectedApp();

    const response = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${await signToken({ email: null })}` },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ subject: "user:ada" });
  });

  test("distinguishes expired, bad signature, and bad audience failures", async () => {
    const app = createProtectedApp();
    const logs: unknown[] = [];
    console.error = (...args: unknown[]) => {
      logs.push(args);
    };
    const expiredToken = await signToken({ expiresIn: "-1s" });
    const badSignatureToken = await signToken({ useWrongKey: true });
    const badAudienceToken = await signToken({ audience: "wrong-audience" });

    const expired = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${expiredToken}` },
      }),
    );
    const badSignature = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${badSignatureToken}` },
      }),
    );
    const badAudience = await app.fetch(
      new Request("http://localhost/protected", {
        headers: { authorization: `Bearer ${badAudienceToken}` },
      }),
    );

    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: { code: "oidc-expired" } });
    expect(badSignature.status).toBe(401);
    expect(await badSignature.json()).toMatchObject({ error: { code: "oidc-invalid" } });
    expect(badAudience.status).toBe(401);
    expect(await badAudience.json()).toMatchObject({ error: { code: "oidc-audience-invalid" } });
    expect(logs.some((entry) => Array.isArray(entry) && entry[0] === jwksDiagnostic)).toBe(false);
    const logText = JSON.stringify(logs);
    expect(logText).not.toContain(expiredToken);
    expect(logText).not.toContain(badSignatureToken);
    expect(logText).not.toContain(badAudienceToken);
  });

  const failures: readonly {
    scenario: string;
    request: () => Response;
    details?: OidcUpstreamFailureDetails;
  }[] = [
    {
      scenario: "请求超时",
      request: () => { throw new DOMException(upstreamFixture, "TimeoutError"); },
      details: { reason: "timeout" },
    },
    {
      scenario: "连接失败",
      request: () => { throw Object.assign(new Error(upstreamFixture), { code: "ConnectionRefused" }); },
      details: { reason: "network" },
    },
    {
      scenario: "响应体断流",
      request: () => new Response(new ReadableStream({
        start(controller) {
          controller.error(new TypeError(upstreamFixture, { cause: { code: "UND_ERR_SOCKET" } }));
        },
      })),
      details: { reason: "network" },
    },
    {
      scenario: "上游 5xx",
      request: () => new Response(upstreamFixture, { status: 503, statusText: upstreamFixture }),
      details: { reason: "upstream_status", upstreamStatus: 503 },
    },
    {
      scenario: "无效 JSON",
      request: () => new Response(upstreamFixture),
      details: { reason: "invalid_json" },
    },
    {
      scenario: "无效密钥集",
      request: () => Response.json({ keys: upstreamFixture }),
      details: { reason: "invalid_json" },
    },
    {
      scenario: "普通 TypeError",
      request: () => { throw new TypeError(upstreamFixture, { cause: { code: upstreamFixture } }); },
    },
  ];

  for (const { scenario, request, details } of failures) {
    test(`JWKS ${scenario}时保持安全的 401 响应`, async () => {
      const logs: unknown[][] = [];
      console.error = (...args: unknown[]) => { logs.push(args); };
      overrideEnv({ OIDC_JWKS_URL: new URL("/jwks-failure", jwksServer.url).href });
      globalThis.fetch = Object.assign(async () => request(), { preconnect: originalFetch.preconnect });
      const bearer = await signToken();

      const response = await createProtectedApp().request("/protected", {
        headers: { authorization: `Bearer ${bearer}` },
      });
      const body: unknown = await response.json();

      expect(response.status).toBe(401);
      expect(body).toEqual({ error: { code: "oidc-invalid", message: "Invalid bearer token" } });
      expect(logs.filter(([event]) => event === jwksDiagnostic)).toEqual(details ? [[jwksDiagnostic, details]] : []);
      const output = JSON.stringify({ logs, body });
      expect(output.includes(upstreamFixture)).toBe(false);
      expect(output.includes(bearer)).toBe(false);
    });
  }
});
