import { createHash } from "node:crypto";
import { env } from "../env";
import { HttpError } from "../http-error";

export type OidcTokenActivityChecker = (token: string) => Promise<boolean>;

function configuredEndpoint(): string {
  return env.OIDC_INTROSPECTION_ENDPOINT ?? `${env.OIDC_ISSUER}/introspect`;
}

const pendingByTokenHash = new Map<string, Promise<boolean>>();

/**
 * MCP 是有状态的高权限维护入口。JWT 本地验签后，再让 IdP 确认其尚未被
 * RFC 7009 撤销；上游不可用时故障关闭，避免把撤销退化为一小时等待。
 */
async function introspectOidcAccessTokenUncoalesced(token: string): Promise<boolean> {
  if (!env.OIDC_CLIENT_ID || !env.OIDC_CLIENT_SECRET) {
    throw new HttpError(503, "oidc-introspection-not-configured", "运营 OAuth 状态校验未配置");
  }

  let response: Response;
  try {
    response = await fetch(configuredEndpoint(), {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${env.OIDC_CLIENT_ID}:${env.OIDC_CLIENT_SECRET}`)}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json"
      },
      body: new URLSearchParams({ token }).toString()
    });
  } catch {
    throw new HttpError(503, "oidc-introspection-unavailable", "运营 OAuth 状态校验暂不可用");
  }

  if (!response.ok) {
    throw new HttpError(503, "oidc-introspection-unavailable", "运营 OAuth 状态校验暂不可用");
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(503, "oidc-introspection-invalid-response", "运营 OAuth 状态校验响应无效");
  }

  return Boolean(
    body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { active?: unknown }).active === true
  );
}

/**
 * 只合并同一 token 的在途撤销检查，不缓存已完成结果：同一会话的并发端点共享一次
 * upstream introspection，而一旦上一轮结束，下一个请求立即重新询问 IdP。这样降低
 * 并发流量对 IdP 的放大，且不增加任何撤销生效延迟。
 */
export const introspectOidcAccessToken: OidcTokenActivityChecker = (token) => {
  const key = createHash("sha256").update(token).digest("hex");
  const existing = pendingByTokenHash.get(key);
  if (existing) return existing;
  const pending = introspectOidcAccessTokenUncoalesced(token);
  pendingByTokenHash.set(key, pending);
  pending.then(
    () => { if (pendingByTokenHash.get(key) === pending) pendingByTokenHash.delete(key); },
    () => { if (pendingByTokenHash.get(key) === pending) pendingByTokenHash.delete(key); },
  );
  return pending;
};
