import { createRemoteJWKSet, customFetch, type FetchImplementation } from "jose";
import { env } from "../env";
import { OidcUpstreamError, oidcUpstreamStatusFailure, parseOidcUpstreamJson, runOidcUpstreamTransport } from "./upstream-fetch";

let cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let cachedUrl: string | null = null;

const fetchJwks: FetchImplementation = async (url, options) => {
  const response = await runOidcUpstreamTransport(() => fetch(url, options), options.signal);
  if (response.status !== 200) throw new OidcUpstreamError(oidcUpstreamStatusFailure(response));

  // jose 将读流失败和 JSON 解析失败统一包装。先分类，再交给 jose 校验密钥集。
  const text = await runOidcUpstreamTransport(() => response.text(), options.signal);
  parseOidcUpstreamJson(text);
  return new Response(text);
};

export function getJwks() {
  if (cachedJwks && cachedUrl === env.OIDC_JWKS_URL) {
    return cachedJwks;
  }
  cachedUrl = env.OIDC_JWKS_URL;
  cachedJwks = createRemoteJWKSet(new URL(env.OIDC_JWKS_URL), {
    [customFetch]: fetchJwks,
    cacheMaxAge: 5 * 60 * 1000,
    cooldownDuration: 30 * 1000,
  });
  return cachedJwks;
}
