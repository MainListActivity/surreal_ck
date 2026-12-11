import { decodeJwt } from "jose";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import { OidcUpstreamError } from "../oidc/upstream-fetch";
import type { IdpTokenScopeAdapter } from "../workspaces/idp-scope-adapter";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";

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

// 注意：链式 .get().post() 并让返回类型被推导（不要标 `: Hono<AppBindings>`），
// 这样 createApp 链上 hc<AppType> 才能拿到 /api/session/* 的端到端类型。
export function createSessionRoutes(
  workspaceScope: WorkspaceScopeModule,
  idpTokenScopeAdapter: IdpTokenScopeAdapter,
  requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
) {
  return new Hono<AppBindings>()
    .get("/api/session/workspaces", requireUser(), async (c) => {
      const { workspaces, canCreate } = await workspaceScope.listWorkspaces({
        subject: c.var.user.subject,
        email: c.var.user.email,
      });

      return c.json({ workspaces, canCreate });
    })
    .post("/api/session/switch-workspace", requireUser(), async (c) => {
      const body = await c.req.json().catch(() => null);
      const workspaceSlug = typeof body?.workspaceSlug === "string" ? body.workspaceSlug.trim() : undefined;
      const dbName = typeof body?.dbName === "string" ? body.dbName.trim() : undefined;

      if (!workspaceSlug && !dbName) {
        throw new HttpError(400, "switch-workspace-target-required", "workspaceSlug or dbName is required");
      }

      const result = await workspaceScope.switchWorkspace({
        subject: c.var.user.subject,
        email: c.var.user.email,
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
      if (body && typeof body === "object" && "ac" in body && (body as { ac?: unknown }).ac !== "participant") {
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
    .post("/api/session/renew-scope", requireUser(), async (c) => {
      const body = await c.req.json().catch(() => null);
      // 重签是服务端推导的查找，不接受浏览器给的任何签发参数（#789 合并后收敛到同一 helper）。
      if (body && typeof body === "object" && !Array.isArray(body)
          && ["RL", "rl", "roles", "db", "ns", "claims", "ac"].some((key) => key in (body as Record<string, unknown>))) {
        throw new HttpError(400, "workspace-scope-override-invalid", "Workspace scope is server-assigned");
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
        throw scopeExchangeHttpError(error);
      }

      const issued = readIssuedClaims(scopeToken.accessToken);
      if (
        !issued
        || issued.sub !== user.subject
        || issued.db !== result.scope.db
        || issued.ac !== result.scope.ac
        || typeof issued.exp !== "number"
        || issued.exp > currentExp
      ) {
        console.error("[session] idp renewal scope token rejected", { scope: result.scope });
        throw new HttpError(502, "idp-scope-exchange-failed", "IdP token scope exchange failed");
      }

      return c.json({
        ok: true,
        accessToken: scopeToken.accessToken,
        expiresIn: scopeToken.expiresIn,
      });
    });
}