import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import type { MemberManager } from "../workspaces/member-manager";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function workspaceErrorToHttp(kind: "forbidden" | "workspace-not-found" | "member-not-found"): HttpError {
  switch (kind) {
    case "forbidden":
      return new HttpError(403, "member-admin-forbidden", "Only a workspace admin can manage members");
    case "workspace-not-found":
      return new HttpError(404, "workspace-not-found", "Workspace does not exist or is not active");
    case "member-not-found":
      return new HttpError(404, "member-not-found", "Member does not exist in this workspace");
  }
}

export function createMemberRoutes(
  memberManager: MemberManager,
  requireUser: () => MiddlewareHandler<AppBindings> = requireOidc,
): Hono<AppBindings> {
  const routes = new Hono<AppBindings>();

  routes.post("/api/workspaces/:slug/members", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const body = await c.req.json().catch(() => null);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : undefined;
    const isAdmin = body?.isAdmin === true;

    if (!EMAIL_PATTERN.test(email)) {
      throw new HttpError(400, "member-email-invalid", "A valid email is required");
    }

    const result = await memberManager.addMember({
      callerSubject: c.var.user.subject,
      slug,
      email,
      ...(displayName ? { displayName } : {}),
      isAdmin,
    });

    if (result.kind === "seat-limit-reached") {
      const message = result.seatLimit === 0
        ? "工作区的付费席位已到期。现有成员可保留，续费后可添加成员。"
        : `当前有 ${result.memberCount} 位成员，付费席位上限为 ${result.seatLimit}。现有成员可保留，请增加席位或移除成员后再邀请。`;
      throw new HttpError(409, "member-seat-limit-reached", message, {
        seatLimit: result.seatLimit, memberCount: result.memberCount,
      });
    }
    if (result.kind === "idp-unavailable") {
      throw new HttpError(503, "member-idp-unavailable", "身份服务暂时不可用，未创建邀请");
    }
    if (result.kind === "idp-user-disabled") {
      throw new HttpError(409, "member-invitee-disabled", "该邮箱对应的账号已停用，不能通过邀请链接激活");
    }
    if (result.kind === "forbidden" || result.kind === "workspace-not-found") {
      throw workspaceErrorToHttp(result.kind);
    }
    if (result.kind !== "added") {
      throw new HttpError(500, "member-add-failed", "成员邀请未能完成");
    }

    if (result.activationUrl) {
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true, activation_url: result.activationUrl });
    }
    return c.json({ ok: true });
  });

  routes.post("/api/workspaces/:slug/members/:userId/resend-activation", requireUser(), async (c) => {
    const result = await memberManager.resendActivation({
      callerSubject: c.var.user.subject, slug: c.req.param("slug"), userId: c.req.param("userId"),
    });
    c.header("Cache-Control", "no-store");
    if (result.kind === "forbidden" || result.kind === "workspace-not-found") throw workspaceErrorToHttp(result.kind);
    if (result.kind === "unavailable") throw new HttpError(503, "member-mail-unavailable", "Invitation service unavailable");
    return c.json({ accepted: true }, 202);
  });

  routes.patch("/api/workspaces/:slug/members/:userId", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const userId = c.req.param("userId");
    const body = await c.req.json().catch(() => null);

    if (typeof body?.isAdmin !== "boolean") {
      throw new HttpError(400, "member-role-invalid", "isAdmin must be a boolean");
    }

    const result = await memberManager.updateMemberRole({
      callerSubject: c.var.user.subject,
      slug,
      userId,
      isAdmin: body.isAdmin,
    });

    if (result.kind !== "updated") {
      throw workspaceErrorToHttp(result.kind);
    }

    return c.json({ ok: true, ...(result.recheckRevision ? { recheckRevision: result.recheckRevision } : {}) });
  });

  routes.delete("/api/workspaces/:slug/members/:userId", requireUser(), async (c) => {
    const slug = c.req.param("slug");
    const userId = c.req.param("userId");

    const result = await memberManager.removeMember({
      callerSubject: c.var.user.subject,
      slug,
      userId,
    });

    if (result.kind === "idp-unavailable") {
      throw new HttpError(503, "member-idp-unavailable", "身份服务暂时不可用，无法确认邀请链接已撤销");
    }
    if (result.kind === "forbidden" || result.kind === "workspace-not-found" || result.kind === "member-not-found") {
      throw workspaceErrorToHttp(result.kind);
    }
    if (result.kind !== "removed") {
      throw new HttpError(500, "member-remove-failed", "成员移除未能完成");
    }

    return c.json({ ok: true, ...(result.recheckRevision ? { recheckRevision: result.recheckRevision } : {}) });
  });

  return routes;
}
