import { createRemoteJWKSet, customFetch, type FetchImplementation } from "jose";
import { env } from "../env";
import {
  OidcUpstreamError,
  oidcUpstreamStatusFailure,
  parseOidcUpstreamJson,
  resolveOidcUpstreamTimeoutMs,
  runOidcUpstreamTransport,
} from "./upstream-fetch";

let cachedJwks: { url: string; timeoutMs: number; keySet: ReturnType<typeof createRemoteJWKSet> } | undefined;

const fetchJwks: FetchImplementation = async (url, options) => {
  const response = await runOidcUpstreamTransport(() => fetch(url, options), options.signal);
  if (response.status !== 200) throw new OidcUpstreamError(oidcUpstreamStatusFailure(response));

  // jose 将读流失败和 JSON 解析失败统一包装。先分类，再交给 jose 校验密钥集。
  const text = await runOidcUpstreamTransport(() => response.text(), options.signal);
  parseOidcUpstreamJson(text);
  return new Response(text);
};

export function getJwks() {
  const url = env.OIDC_JWKS_URL;
  const timeoutMs = resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS);
  if (cachedJwks && cachedJwks.url === url && cachedJwks.timeoutMs === timeoutMs) {
    return cachedJwks.keySet;
  }
  const keySet = createRemoteJWKSet(new URL(url), {
    [customFetch]: fetchJwks,
    timeoutDuration: timeoutMs,
    cacheMaxAge: 5 * 60 * 1000,
    cooldownDuration: 30 * 1000,
  });
  cachedJwks = { url, timeoutMs, keySet };
  return keySet;
}
