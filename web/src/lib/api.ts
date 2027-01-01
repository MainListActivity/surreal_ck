import { trackListRetry } from "./workspace-list-progress";
import type { ListWorkspacesResponse } from "@surreal-ck/shared/dto";
import { workspaceRequest } from "./workspace-read-request";
import { observeWorkspaceRequest, observeListOrSwitch } from "./workspace-request-observation";
import { checkQuotaResponse } from "./quota/rejection";
import { hc } from "hono/client";
import type { AppType } from "@surreal-ck/server/app-type";
import { getToken as defaultGetToken } from "./auth";
import { apiUrl, viteBaseUrl } from "./api-url";

export { apiUrl } from "./api-url";

/**
 * OIDC token 过期 / 被 SurrealDB access 拒绝时由 api client 抛出，
 * 上层路由据此触发 silent refresh 或重新登录。
 */
export class OidcExpiredError extends Error {
  readonly status: number;
  constructor(status = 401, message = "OIDC session expired") {
    super(message);
    this.name = "OidcExpiredError";
    this.status = status;
  }
}

export type ApiClientOptions = {
  baseUrl?: string;
  /** 返回当前 access token；为空表示未登录，请求不带 Authorization。 */
  getToken?: () => string | null;
  /** 注入 fetch 便于单测；默认浏览器 fetch。 */
  fetch?: typeof fetch;
};

/** 不带 Authorization 的公开 endpoint 前缀白名单（health 等）。 */
const PUBLIC_PATH_PREFIXES = ["/health"];

function isPublicPath(url: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }
  return PUBLIC_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export type ApiClient = {
  readWorkspaceList(priority?: RequestPriority): Promise<ListWorkspacesResponse>;
  /** hono/client 实例，端到端类型来自 server 的 AppType。 */
  api: ReturnType<typeof hc<AppType>>;
  authFetch: (path: `/api/${string}`, init?: RequestInit) => Promise<Response>;
};

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = options.baseUrl ?? viteBaseUrl();
  const getToken = options.getToken ?? defaultGetToken;
  const baseFetch = options.fetch ?? globalThis.fetch;

  const authedFetch: typeof fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init.headers);

    if (!isPublicPath(url)) {
      const token = getToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
    }

    const observation = observeListOrSwitch(input, init);
    let res: Response;
    try {
      res = await baseFetch(input, { ...init, headers });
    } catch (error) {
      const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
      observation?.end(signal?.aborted ? "caller_abort" : "unknown");
      throw error;
    } finally {
      observation?.finish();
    }
    if (res.status === 401) {
      throw new OidcExpiredError(401);
    }
    return checkQuotaResponse(res);
  };

  const api = hc<AppType>(baseUrl, { fetch: authedFetch });

  // Typed operation: retry policy never sees arbitrary URLs or generic POSTs.
  const readWorkspaceList = async (priority?: RequestPriority) => {
    const token = getToken();
    if (!token) throw new OidcExpiredError();
    return workspaceRequest({
      intent: "list-get", onRetry: trackListRetry, current: () => getToken() === token, observe: () => observeWorkspaceRequest("list"),
      send: signal => baseFetch(apiUrl("/api/session/workspaces", baseUrl), {
        method: "GET", headers: { Authorization: `Bearer ${token}` }, credentials: "omit",
        cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", priority, signal,
      }),
      read: async reply => {
        if (reply.status === 401) throw new OidcExpiredError();
        const checked = await checkQuotaResponse(reply);
        if (!checked.ok) throw new Error(`workspace list failed: ${checked.status}`);
        return checked.json() as Promise<ListWorkspacesResponse>;
      },
    }, { firstMs: 5_000, secondMs: 10_000, totalMs: 40_000 });
  };
  return { api, readWorkspaceList, authFetch: (path, init) => authedFetch(apiUrl(path, baseUrl), init) };
}

const defaultClient = createApiClient();

export const api = defaultClient.api;
export const authFetch = defaultClient.authFetch;

export const readWorkspaceList = defaultClient.readWorkspaceList;
