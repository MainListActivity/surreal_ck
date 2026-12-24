import { scopeDatabaseRole } from "../workspaces/workspace-ticket-role";
import { startupTiming } from "../middleware/startup-timing";
import { lstat } from "node:fs/promises";
import { env } from "../env";
import { verifyOidcToken } from "../oidc/verify";
import { decodeJwt } from "jose";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMemberRecheckReader } from "../workspaces/member-recheck";
import { isWorkspaceScopeTarget } from "../workspaces/workspace-scope-target";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import { OidcUpstreamError } from "../oidc/upstream-fetch";
import type { IdpTokenScopeAdapter } from "../workspaces/idp-scope-adapter";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { readStartupTarget, startWorkspaceSession } from "../workspaces/startup-session";

// Workspace selection is a lookup, never a browser-provided signing policy.
function hasSigningOverrides(body: unknown, allowParticipant: boolean): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const params = body as Record<string, unknown>;
  return ["RL", "rl", "roles", "db", "ns", "claims"].some((key) => key in params)
    || ("ac" in params && !(allowParticipant && params.ac === "participant"));
}

function readWorkspaceTarget(body: unknown): { workspaceSlug?: string; dbName?: string } {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const workspaceSlug = typeof record.workspaceSlug === "string" ? record.workspaceSlug.trim() : undefined;
  const dbName = typeof record.dbName === "string" ? record.dbName.trim() : undefined;
  return {
    ...(workspaceSlug ? { workspaceSlug } : {}),
    ...(dbName ? { dbName } : {}),
  };
}

/** 只读解码 IdP 刚签发的 token 做防御性比对；验签由数据库 / 客户端 JWKS 完成。 */
function readIssuedClaims(token: string): Record<string, unknown> | null {
  try {
    return decodeJwt(token) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function scopeExchangeHttpError(error: unknown): HttpError {
  return new HttpError(
    502,
    "idp-scope-exchange-failed",
    "IdP token scope exchange failed",
    error instanceof OidcUpstreamError ? error.details : undefined,
  );
}

// Owner-controlled marker outside release dirs; missing/unreadable/unsafe always means off.
// No content (and no secret) is read. Both endpoints recheck on every request.
export async function renewalEnabled(): Promise<boolean> {
  try {
    const flag = await lstat("/etc/surreal-ck/silent-renew.enabled");
    return flag.isFile() && flag.uid === 0 && (flag.mode & 0o022) === 0 && flag.size === 0;
  } catch { return false; }
}
type RenewalOptions = {
  enabled?: () => Promise<boolean>;
  verify?: (token: string) => Promise<Record<string, unknown>>;
};
function renewalExchangeError(error: unknown): HttpError {
  const details = error instanceof OidcUpstreamError ? error.details : undefined;
  if (details?.reason === "timeout") return new HttpError(504, "renewal-upstream-timeout", "Renewal timed out");
  if (details?.reason === "upstream_status") {
    if (details.upstreamStatus === 429) return new HttpError(429, "renewal-rate-limited", "Renewal rate limited");
    if ([400,401,403].includes(details.upstreamStatus)) return new HttpError(403, "renewal-rejected", "Renewal refused");
  }
  return new HttpError(503, "renewal-upstream-unavailable", "Renewal temporarily unavailable");
}

// 注意：链式 .get().post() 并让返回类型被推导（不要标 `: Hono<AppBindings>`），
// 这样 createApp 链上 hc<AppType> 才能拿到 /api/session/* 的端到端类型。
export function createSessionRoutes(
  workspaceScope: WorkspaceScopeModule,
  idpTokenScopeAdapter: IdpTokenScopeAdapter,
  requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
  renewal: RenewalOptions = {},
  readMemberRecheck = createMemberRecheckReader(),
) {
  const enabled = renewal.enabled ?? renewalEnabled;
  const verify = renewal.verify ?? (async (token: string) => (await verifyOidcToken(token)).raw);
  return new Hono<AppBindings>()
    .post("/api/session/startup-workspace", startupTiming, async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    }, requireUser(), bodyLimit({ maxSize: 256 }), async (c) => {
      if (new URL(c.req.url).search) throw new HttpError(400, "workspace-startup-target-invalid", "Query parameters are not accepted");
      const target = readStartupTarget(await c.req.json().catch(() => null));
      return c.json(await startWorkspaceSession({ user: c.var.user, ...target }, {
        workspaceScope, idp: idpTokenScopeAdapter, verifyIssued: verify, readMember: readMemberRecheck,
      }));
    })
    .get("/api/session/workspace-membership", requireUser(), async (c) => {
      // Deliberately no user-supplied subject, namespace, or workspace override.
      const { user } = c.var;
      const { db, ns, ac } = user.raw;
      c.header("Cache-Control", "no-store");
      if (ns !== env.SURREAL_NS || !isWorkspaceScopeTarget(db) || (ac !== "admin" && ac !== "participant")) {
        return c.json({ state: "unknown" as const }, 403);
      }
      try {
        return c.json({ state: await readMemberRecheck({ subject: user.subject, dbName: db, namespace: ns }) });
      } catch {
        console.warn("[workspace-member-recheck] reason=membership-read-unavailable");
        return c.json({ state: "unknown" as const }, 503);
      }
    })
    .get("/api/session/workspaces", startupTiming, requireUser(), async (c) => {
      const { workspaces, canCreate } = await workspaceScope.listWorkspaces({
        subject: c.var.user.subject,
        email: c.var.user.raw.email_verified === true ? c.var.user.email : undefined,
      });

      return c.json({ workspaces, canCreate });
    })
    .post("/api/session/switch-workspace", startupTiming, requireUser(), async (c) => {
      c.header("Cache-Control", "private, no-store");
      const body = await c.req.json().catch(() => null);
      if (hasSigningOverrides(body, false)) throw new HttpError(400, "workspace-scope-override-invalid", "Workspace scope is server-assigned");
      const workspaceSlug = typeof body?.workspaceSlug === "string" ? body.workspaceSlug.trim() : undefined;
      const dbName = typeof body?.dbName === "string" ? body.dbName.trim() : undefined;

      if (!workspaceSlug && !dbName) {
        throw new HttpError(400, "switch-workspace-target-required", "workspaceSlug or dbName is required");
      }

      const result = await workspaceScope.switchWorkspace({
        subject: c.var.user.subject,
        email: c.var.user.email,
        emailVerified: c.var.user.raw.email_verified === true,
        ...(workspaceSlug ? { workspaceSlug } : {}),
        ...(dbName ? { dbName } : {}),
      });

      if (result.kind === "forbidden") {
        throw new HttpError(403, "workspace-forbidden", "Workspace is not accessible");
      }

      if (result.kind === "drift") {
        throw new HttpError(409, "workspace-user-drift", "Workspace user drift detected");
      }

      let scopeToken;
      try {
        scopeToken = await idpTokenScopeAdapter.updateUserScope({
          subjectToken: c.var.user.rawToken,
          scope: result.scope,
        });
      } catch (error) {
        throw scopeExchangeHttpError(error);
      }

      if (result.scope.viewerPolicy === true) {
        const issued = await verify(scopeToken.accessToken).catch(() => null);
        const actor = c.var.user;
        if (!issued || issued.sub !== actor.subject || issued.iss !== actor.raw.iss || issued.ns !== env.SURREAL_NS
          || issued.db !== result.scope.db || issued.ac !== result.scope.ac
          || !Array.isArray(issued.RL) || issued.RL.length !== 1 || issued.RL[0] !== scopeDatabaseRole(result.scope)
          || typeof actor.raw.exp !== "number" || typeof issued.exp !== "number"
          || !Number.isFinite(issued.exp) || issued.exp <= Date.now() / 1_000 || issued.exp > actor.raw.exp) {
          throw new HttpError(502, "idp-scope-exchange-failed", "IdP token scope exchange failed");
        }
        const latest = await workspaceScope.resolveRenewalScope({ subject: actor.subject, dbName: result.scope.db });
        if (latest.kind !== "active" || latest.scope.ac !== result.scope.ac
          || scopeDatabaseRole(latest.scope) !== scopeDatabaseRole(result.scope)) {
          throw new HttpError(403, "renewal-membership-changed", "Workspace membership changed during exchange");
        }
      }
      return c.json({
        ok: true,
        accessToken: scopeToken.accessToken,
        expiresIn: scopeToken.expiresIn,
      });
    })
    // 客户端协作专用：把当前主体在同一 workspace 内降为 participant RECORD 会话，
    // 让信令 `sender = $auth.id` 绑定到其本人 user 行。不是通用「申请任意 ac」接口，
    // 也不改变 switch-workspace 对管理员仍签 admin 的默认行为。
    .post("/api/session/collaboration-scope", requireUser(), async (c) => {
      const body = await c.req.json().catch(() => null);
      if (hasSigningOverrides(body, true)) {
        throw new HttpError(400, "collaboration-scope-access-invalid", "Only participant collaboration scope is available");
      }
      const target = readWorkspaceTarget(body);
      if (!target.workspaceSlug && !target.dbName) {
        throw new HttpError(400, "collaboration-scope-target-required", "workspaceSlug or dbName is required");
      }

      const user = c.var.user;
      const currentAc = user.raw.ac;
      const currentDb = user.raw.db;
      const currentExp = user.raw.exp;
      if ((currentAc !== "admin" && currentAc !== "participant") || typeof currentDb !== "string") {
        throw new HttpError(403, "collaboration-scope-workspace-not-selected", "Select the workspace before requesting collaboration scope");
      }
      if (typeof currentExp !== "number" || !Number.isFinite(currentExp)) {
        throw new HttpError(401, "oidc-claim-invalid", "Bearer token claims are invalid");
      }

      const result = await workspaceScope.resolveCollaborationScope({
        subject: user.subject,
        ...target,
      });
      if (result.kind === "forbidden") {
        throw new HttpError(403, "workspace-forbidden", "Workspace is not accessible");
      }
      if (result.kind === "member-missing") {
        throw new HttpError(409, "collaboration-member-missing", "No active human member record for this subject");
      }
      // 只降级当前已选 workspace；不允许借此跨库换票。
      if (result.scope.db !== currentDb) {
        throw new HttpError(403, "collaboration-scope-workspace-not-selected", "Select the workspace before requesting collaboration scope");
      }

      let scopeToken;
      try {
        scopeToken = await idpTokenScopeAdapter.updateUserScope({
          subjectToken: user.rawToken,
          scope: result.scope,
        });
      } catch (error) {
        throw scopeExchangeHttpError(error);
      }

      const issued = readIssuedClaims(scopeToken.accessToken);
      if (
        !issued
        || issued.sub !== user.subject
        || issued.db !== result.scope.db
        || issued.ac !== "participant"
        || typeof issued.exp !== "number"
        || issued.exp > currentExp
      ) {
        console.error("[session] idp collaboration scope token rejected", { scope: result.scope });
        throw new HttpError(502, "idp-scope-exchange-failed", "IdP token scope exchange failed");
      }

      return c.json({
        ok: true,
        accessToken: scopeToken.accessToken,
        expiresIn: scopeToken.expiresIn,
      });
    })

    // 静默续期专用只读重签：保角色、零写入（不写 last_selected_at/membership），
    // 签发前服务端先核对票据声明——客户端仍须独立复验后才准落地。
    .get("/api/session/renewal-config", async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ enabled: await enabled() });
    })
    .post("/api/session/renew-scope", async (c, next) => {
      c.header("Cache-Control", "no-store");
      if (!(await enabled())) throw new HttpError(403, "renewal-disabled", "Silent renewal is disabled");
      await next();
    }, requireUser === requireOidc ? requireOidc({ classifyUnavailable: true }) : requireUser(), async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "dbName")) {
        throw new HttpError(400, "workspace-scope-override-invalid", "Only dbName is accepted");
      }
      const dbName = body && typeof body === "object" && typeof (body as { dbName?: unknown }).dbName === "string"
        ? (body as { dbName: string }).dbName.trim() : "";
      if (!dbName) throw new HttpError(400, "renew-scope-target-required", "dbName is required");

      const user = c.var.user;
      const currentExp = user.raw.exp;
      if (typeof currentExp !== "number" || !Number.isFinite(currentExp)) {
        throw new HttpError(401, "oidc-claim-invalid", "Bearer token claims are invalid");
      }

      const result = await workspaceScope.resolveRenewalScope({ subject: user.subject, dbName });
      if (result.kind === "forbidden") {
        throw new HttpError(403, "workspace-forbidden", "Workspace is not accessible");
      }
      if (result.kind === "member-missing") {
        throw new HttpError(409, "renewal-member-missing", "No active human member record for this subject");
      }

      let scopeToken;
      try {
        scopeToken = await idpTokenScopeAdapter.updateUserScope({
          subjectToken: user.rawToken,
          scope: result.scope,
        });
      } catch (error) {
        throw renewalExchangeError(error);
      }

      let issued: Record<string, unknown>;
      try { issued = await verify(scopeToken.accessToken); }
      catch (error) {
        if (error instanceof OidcUpstreamError) throw renewalExchangeError(error);
        throw new HttpError(502, "renewal-token-invalid", "Invalid scoped token");
      }
      if (
        !issued
        || issued.sub !== user.subject
        || issued.iss !== user.raw.iss || issued.ns !== env.SURREAL_NS
        || !Array.isArray(issued.RL) || issued.RL.length !== 1
        || issued.RL[0] !== scopeDatabaseRole(result.scope)
        || dbName !== result.scope.db
        || issued.db !== result.scope.db
        || issued.ac !== result.scope.ac
        || typeof issued.exp !== "number"
        || !Number.isFinite(issued.exp) || issued.exp <= Date.now() / 1000 || issued.exp > currentExp
      ) {
        console.error("[session] idp renewal scope token rejected", { scope: result.scope });
        throw new HttpError(502, "idp-scope-exchange-failed", "IdP token scope exchange failed");
      }

      // The external exchange can take seconds. Do not hand out its result
      // when membership drifted during the exchange.
      const latest = await workspaceScope.resolveRenewalScope({ subject: user.subject, dbName });
      if (latest.kind !== "active" || latest.scope.db !== result.scope.db || latest.scope.ac !== result.scope.ac || scopeDatabaseRole(latest.scope) !== scopeDatabaseRole(result.scope)) {
        throw new HttpError(403, "renewal-membership-changed", "Workspace membership changed during renewal");
      }
      if (!(await enabled())) throw new HttpError(403, "renewal-disabled", "Silent renewal is disabled");
      return c.json({
        ok: true,
        accessToken: scopeToken.accessToken,
        expiresIn: scopeToken.expiresIn,
      });
    });
}
