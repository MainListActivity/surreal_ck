import { scopeDatabaseRole } from "./workspace-ticket-role";
import { env } from "../env";
import type { SurrealTokenScope } from "./workspace-scope";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";

export const WORKSPACE_SCOPE_RECEIPT_V1 = "workspace-scope-receipt/v1";
export const WORKSPACE_SCOPE_RECEIPT_HEADER = "x-workspace-scope-receipt-protocol";
const recoveryHeader = "x-workspace-scope-receipt-recovery";
const recoveryMode = "primary-read-only/v1";

type EndpointConfig = {
  issuer: string | undefined;
  legacyScope: string | undefined;
  clientId: string | undefined;
  clientSecret: string | undefined;
  timeoutMs: number;
};

export type WorkspaceScopeReceiptExchange =
  | { kind: "issued"; accessToken: string; expiresIn: number }
  | { kind: "refused"; status: number }
  | { kind: "uncertain" };

const operationId = /^[1-9]\d{12}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const requestProof = /^[a-zA-Z0-9_-]{43}$/u;

function routes(config: EndpointConfig) {
  if (!config.issuer || !config.legacyScope || !config.clientId || !config.clientSecret) return null;
  try {
    const issuer = new URL(config.issuer);
    // W5 is explicitly scoped to ck; don't derive a target from a caller,
    // an unpinned cross-host URL, an arbitrary tenant, or a custom redirect.
    if (issuer.protocol !== "https:" || issuer.username || issuer.password || issuer.port || issuer.search
      || issuer.hash || issuer.pathname !== "/t/ck") return null;
    const legacy = new URL(config.legacyScope);
    if (legacy.href !== issuer.href + "/scope") return null;
    return {
      status: new URL(issuer.href + "/scope-receipt/status"),
      issue: new URL(issuer.href + "/scope-receipt"),
      client: config.clientId, secret: config.clientSecret,
    };
  } catch { return null; }
}

export function createW5IdpReceiptAdapter(
  config: EndpointConfig = {
    issuer: env.OIDC_ISSUER, legacyScope: env.IDP_SCOPE_API_URL, clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET, timeoutMs: env.OIDC_UPSTREAM_TIMEOUT_MS,
  },
  request: typeof fetch = fetch,
) {
  const endpoints = routes(config);
  return {
    /** Bind negotiation happens before any user operation; no cached enabled status. */
    async ready() {
      if (endpoints === null) return false;
      try {
        const response = await request(endpoints.status, {
          redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(Math.min(2000, config.timeoutMs)),
          headers: { Accept: "application/json" },
        });
        if (response.status !== 200 || response.headers.get(recoveryHeader) !== recoveryMode) return false;
        const body: unknown = await response.json();
        return body !== null && typeof body === "object"
          && Reflect.get(body, "protocol") === WORKSPACE_SCOPE_RECEIPT_V1
          && Reflect.get(body, "mode") === "enabled" && Reflect.get(body, "bindingsReady") === true;
      } catch { return false; }
    },
    /** This can't use the legacy signing path, even if the old server responds 404 or a stale path responds 200. */
    async exchange(input: {
      subjectToken: string; scope: SurrealTokenScope; idpOperationId: string; proof: string; recoverOnly: boolean;
    }): Promise<WorkspaceScopeReceiptExchange> {
      if (endpoints === null || !isWorkspaceScopeTarget(input.scope.db)
        || (input.scope.ac !== "admin" && input.scope.ac !== "participant")
        || !input.subjectToken || !operationId.test(input.idpOperationId) || !requestProof.test(input.proof)) {
        return { kind: "refused", status: 400 };
      }
      try {
        const response = await request(endpoints.issue, {
          method: "POST", redirect: "manual", cache: "no-store",
          signal: AbortSignal.timeout(config.timeoutMs),
          headers: {
            Authorization: `Basic ${btoa(`${endpoints.client}:${endpoints.secret}`)}`,
            "Content-Type": "application/json", Accept: "application/json",
          },
          body: JSON.stringify({
            subject_token: input.subjectToken, operation_id: input.idpOperationId, proof: input.proof,
            ...(input.recoverOnly ? { recover_only: true } : {}),
            claims: { db: input.scope.db, ac: input.scope.ac, RL: [scopeDatabaseRole(input.scope)] },
          }),
        });
        if ([400, 401, 403, 404, 429].includes(response.status)) return { kind: "refused", status: response.status };
        if (response.status !== 200 || response.headers.get(WORKSPACE_SCOPE_RECEIPT_HEADER) !== WORKSPACE_SCOPE_RECEIPT_V1
          || response.headers.get(recoveryHeader) !== recoveryMode) {
          return { kind: "uncertain" };
        }
        const body: unknown = await response.json();
        if (body === null || typeof body !== "object" || Array.isArray(body) || "refresh_token" in body) return { kind: "uncertain" };
        const { access_token, expires_in, token_type } = body as Record<string, unknown>;
        return typeof access_token === "string" && access_token.length > 0 && access_token.length <= 16384
          && Number.isSafeInteger(expires_in) && (expires_in as number) > 0 && token_type === "Bearer"
          ? { kind: "issued", accessToken: access_token, expiresIn: expires_in as number }
          : { kind: "uncertain" };
      } catch { return { kind: "uncertain" }; }
    },
  };
}
