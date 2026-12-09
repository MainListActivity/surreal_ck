import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Surreal } from "surrealdb";
import { z } from "zod";
import { OBSERVER_ROLES, OBSERVER_TOKEN_ID_PATTERN, OBSERVER_TOKEN_PATTERN } from "@surreal-ck/shared/observer-portal";
import { createCallerSession } from "../ai/caller-session";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";
import { ObserverAccess, ObserverLockoutError, observerDenied } from "../observer-portal/access";
import { publishObserverSnapshot } from "../observer-portal/publication";
import { publicClientIp } from "../public-entry/protection";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";
import { closeSurrealBounded } from "../db/surreal-close";

const publicPath = "/api/observer-portal/:slug";
const adminPath = "/api/workspaces/:slug/observer-portal";
const inputIssue = z.strictObject({
  label: z.string().trim().min(1).max(120), role: z.enum(OBSERVER_ROLES), expires_at: z.iso.datetime(),
});
const inputOpen = z.strictObject({
  token: z.string().regex(OBSERVER_TOKEN_PATTERN), access_code: z.string().trim().max(128),
});

export function createObserverPortalRoutes(options: {
  access: ObserverAccess;
  workspaceScope: Pick<WorkspaceScopeModule, "hasCurrentAdminScope">;
  requireUser?: () => MiddlewareHandler<AppBindings>;
  openCaller?: (token: string) => Promise<Pick<Surreal, "query" | "close">>;
  source?: typeof publicClientIp;
  assertWorkspaceWritable?: (database: string) => Promise<void>;
}) {
  const routes = new Hono<AppBindings>();
  const authenticate = (options.requireUser ?? requireOidc)();
  const openCaller = options.openCaller ?? ((token) => createCallerSession(token, { logQueries: false }));
  const source = options.source ?? publicClientIp;

  const noStore: MiddlewareHandler<AppBindings> = async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  };
  routes.use(`${publicPath}/*`, noStore);
  routes.use(`${adminPath}/*`, noStore);

  const denied = (c: Context<AppBindings>) => {
    const error = observerDenied();
    return c.json({ error: { code: error.code, message: error.message } }, 401);
  };
  async function publicAccess<T>(c: Context<AppBindings>, run: () => Promise<T>) {
    try {
      return c.json(await run());
    } catch (error) {
      if (error instanceof ObserverLockoutError) {
        c.header("Retry-After", String(error.retryAfterSeconds));
        return c.json({ error: {
          code: error.code, message: error.message, details: { retryAfterSeconds: error.retryAfterSeconds },
        } }, 429);
      }
      if (error instanceof HttpError && error.code === "observer-access-denied") return denied(c);
      throw error;
    }
  }

  routes.post(`${publicPath}/session`, bodyLimit({ maxSize: 2048, onError: denied }), async (c) => {
    const input = inputOpen.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return denied(c);
    return publicAccess(c, () => options.access.open({
      slug: c.req.param("slug"), token: input.data.token, code: input.data.access_code, source: source(c),
    }));
  });

  routes.get(`${publicPath}/snapshot`, async (c) => {
    const token = c.req.header("x-observer-token") ?? "";
    const session = c.req.header("authorization")?.match(/^Bearer (\S+)$/iu)?.[1];
    if (!OBSERVER_TOKEN_PATTERN.test(token) || !session) return denied(c);
    return publicAccess(c, () => options.access.read({ slug: c.req.param("slug"), token, session }));
  });

  async function withAdmin<T>(c: Context<AppBindings>, slug: string, run: (db: Pick<Surreal, "query">) => Promise<T>) {
    const user = c.var.user;
    const { db, ac, RL } = user.raw;
    if (typeof db !== "string" || ac !== "admin" || !Array.isArray(RL) || !RL.includes("Owner") ||
      !await options.workspaceScope.hasCurrentAdminScope({ subject: user.subject, workspaceSlug: slug, dbName: db })) {
      throw new HttpError(403, "observer-admin-required", "需要本案的工作区管理员权限");
    }
    await options.assertWorkspaceWritable?.(db);
    const session = await openCaller(user.rawToken);
    try {
      return await run(session);
    } finally {
      await closeSurrealBounded(session);
    }
  }

  routes.post(`${adminPath}/tokens`, authenticate, bodyLimit({ maxSize: 2048 }), async (c) => {
    const input = inputIssue.safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HttpError(400, "observer-invalid-issue", "请检查查看者标签、角色和到期时间");
    const issued = await withAdmin(c, c.req.param("slug"), (db) => options.access.issue(db, { ...input.data, actor: c.var.user.subject }));
    return c.json(issued, 201);
  });

  routes.delete(`${adminPath}/tokens/:id`, authenticate, async (c) => {
    const id = c.req.param("id");
    if (!OBSERVER_TOKEN_ID_PATTERN.test(id)) throw new HttpError(400, "observer-invalid-token-id", "查看链接编号无效");
    await withAdmin(c, c.req.param("slug"), (db) => options.access.revoke(db, id, c.var.user.subject));
    return c.body(null, 204);
  });

  routes.post(`${adminPath}/publish`, authenticate, async (c) => {
    const result = await withAdmin(c, c.req.param("slug"), (db) => publishObserverSnapshot(db));
    return c.json(result);
  });
  return routes;
}
