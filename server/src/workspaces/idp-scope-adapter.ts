import { scopeDatabaseRole } from "./workspace-ticket-role";
import { IDP_CONTENT_READER_ERRORS, type IdpContentReaderError } from "@surreal-ck/shared/content-reader";
import { env } from "../env";
import {
  OidcUpstreamError,
  oidcUpstreamStatusFailure,
  parseOidcUpstreamJson,
  resolveOidcUpstreamTimeoutMs,
  runOidcUpstreamTransport,
} from "../oidc/upstream-fetch";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";
import type { SurrealTokenScope } from "./workspace-scope";

export type IdpScopeTokenResult = {
  accessToken: string;
  expiresIn: number | null;
};

export interface IdpTokenScopeAdapter {
  updateUserScope(input: {
    subjectToken: string;
    scope: SurrealTokenScope;
  }): Promise<IdpScopeTokenResult>;
}

export type IdpContentReaderScopeResult =
  | IdpScopeTokenResult
  | { error: IdpContentReaderError };

export interface IdpContentReaderScopeAdapter {
  /** content_reader.v1 scope 换票；不带 RL，不放大主体权限。 */
  exchangeContentReaderScope(input: {
    subjectToken: string;
    database: string;
    workspaceId: string;
    entitlementRevision: string;
    leaseEndSeconds: number;
  }): Promise<IdpContentReaderScopeResult>;
}

async function requestScope(subjectToken: string, claims: Record<string, unknown>) {
  const { IDP_SCOPE_API_URL: endpoint, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret } = env;
  if (!endpoint || !clientId || !clientSecret) {
    throw new Error("IdP scope adapter is not configured");
  }

  const signal = AbortSignal.timeout(resolveOidcUpstreamTimeoutMs(env.OIDC_UPSTREAM_TIMEOUT_MS));
  const response = await runOidcUpstreamTransport(() => fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ subject_token: subjectToken, claims }),
    signal,
  }), signal);
  return { response, signal };
}

async function readScopeToken(response: Response, signal: AbortSignal): Promise<IdpScopeTokenResult> {
  const text = await runOidcUpstreamTransport(() => response.text(), signal);
  const body = parseOidcUpstreamJson(text);
  if (!body || typeof body !== "object" || !("access_token" in body)
      || typeof body.access_token !== "string" || !body.access_token) {
    throw new OidcUpstreamError({ reason: "invalid_json" });
  }
  const expiresIn = "expires_in" in body ? body.expires_in : undefined;
  return {
    accessToken: body.access_token,
    expiresIn: typeof expiresIn === "number" && Number.isFinite(expiresIn) ? expiresIn : null,
  };
}

function contentReaderError(text: string): IdpContentReaderError {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "temporarily_unavailable";
  }
  const upstreamCode = body && typeof body === "object" && "error" in body ? body.error : undefined;
  return IDP_CONTENT_READER_ERRORS.find((code) => code === upstreamCode) ?? "temporarily_unavailable";
}

export function createIdpContentReaderScopeAdapter(): IdpContentReaderScopeAdapter {
  return {
    async exchangeContentReaderScope(input) {
      const { response, signal } = await requestScope(input.subjectToken, {
        ac: "content_reader",
        db: input.database,
        workspace_id: input.workspaceId,
        entitlement_revision: input.entitlementRevision,
        lease_end: input.leaseEndSeconds,
      });
      if (response.ok) return readScopeToken(response, signal);
      if (response.status >= 400 && response.status < 500) {
        const text = await runOidcUpstreamTransport(() => response.text(), signal);
        return { error: contentReaderError(text) };
      }
      console.error("[oidc] content reader scope upstream request failed", oidcUpstreamStatusFailure(response));
      return { error: "temporarily_unavailable" };
    },
  };
}

export function createIdpTokenScopeAdapter(): IdpTokenScopeAdapter {
  return {
    async updateUserScope({ subjectToken, scope }) {
      if (!isWorkspaceScopeTarget(scope.db) || (scope.ac !== "admin" && scope.ac !== "participant")) {
        throw new Error("Invalid workspace scope");
      }
      const { response, signal } = await requestScope(subjectToken, {
        db: scope.db,
        ac: scope.ac,
        // SurrealDB system-level roles claim：管理员 → OWNER，其余 → EDITOR。
        RL: [scopeDatabaseRole(scope)],
      });
      if (!response.ok) throw new OidcUpstreamError(oidcUpstreamStatusFailure(response));
      return readScopeToken(response, signal);
    },
  };
}
