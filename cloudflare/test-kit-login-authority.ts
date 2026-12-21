import {
  TEST_KIT_LOGIN_BODY_MAX, TEST_KIT_LOGIN_PROOF, TEST_KIT_LOGIN_REDEEM_PATH, TEST_KIT_LOGIN_TIME,
  testKitLoginProofMessage,
} from "@surreal-ck/shared";

export type TestKitAuthorityEnv = Readonly<{
  ORIGIN_BASE_URL?: string;
  EDGE_PROXY_SECRET?: string;
}>;

/** Only the named service-binding entrypoint invokes this function. */
export async function forwardPrivateTestKitLogin(
  request: Request, env: TestKitAuthorityEnv, send: typeof fetch = fetch,
): Promise<Response> {
  const incoming = new URL(request.url);
  if (request.method !== "POST" || incoming.pathname !== TEST_KIT_LOGIN_REDEEM_PATH || incoming.search
    || !env.ORIGIN_BASE_URL || !env.EDGE_PROXY_SECRET) return new Response(null, { status: 404 });
  try {
    const url = new URL(env.ORIGIN_BASE_URL);
    if (url.protocol !== "https:" || url.username || url.password) return new Response(null, { status: 503 });
    url.pathname = "/__surreal_ck_hono" + TEST_KIT_LOGIN_REDEEM_PATH;
    url.search = "";
    url.hash = "";
    const body = await request.text();
    const encoder = new TextEncoder();
    if (!body || encoder.encode(body).byteLength > TEST_KIT_LOGIN_BODY_MAX) return new Response(null, { status: 400 });
    const sentAt = String(Date.now());
    const key = await crypto.subtle.importKey("raw", encoder.encode(env.EDGE_PROXY_SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(testKitLoginProofMessage(sentAt, body)));
    const proof = Array.from(new Uint8Array(signed), byte => byte.toString(16).padStart(2, "0")).join("");
    return await send(url, {
      method: "POST", redirect: "error", body, cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "x-edge-proxy-secret": env.EDGE_PROXY_SECRET,
        [TEST_KIT_LOGIN_TIME]: sentAt,
        [TEST_KIT_LOGIN_PROOF]: proof,
      },
    });
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
