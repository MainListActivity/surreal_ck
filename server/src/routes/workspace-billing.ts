import { Hono, type MiddlewareHandler } from "hono";
import { createPaddlePortalSession } from "../billing/paddle-portal";
import {
  authorizeWorkspaceBilling,
  findWorkspaceSubscription,
  readWorkspaceBilling,
  workspacePortalCustomer,
  type BillingSessionFactory,
} from "../billing/workspace-billing";
import { getRootDatabaseSession } from "../db/root-connection";
import { env, type ServerEnv } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { requireOidc } from "../middleware/oidc";

const noStore: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
};

export function createWorkspaceBillingRoutes({
  requireUser = requireOidc,
  getDb = getRootDatabaseSession,
  config = env,
  fetcher,
}: {
  requireUser?: () => MiddlewareHandler<AppBindings>;
  getDb?: BillingSessionFactory;
  config?: Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY">;
  fetcher?: Parameters<typeof createPaddlePortalSession>[1];
} = {}) {
  const { PADDLE_ENVIRONMENT: environment, PADDLE_API_KEY: apiKey } = config;
  const path = "/api/workspaces/:slug/billing";
  return new Hono<AppBindings>()
    .get(path, noStore, requireUser(), async (c) => {
      const { subject } = c.var.user;
      const { system, workspace, isOwner } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), subject);
      const subscription = await findWorkspaceSubscription(system, workspace, environment);
      const [billing, portalCustomer] = await Promise.all([
        readWorkspaceBilling(system, environment, subscription, workspace),
        subscription && environment && workspacePortalCustomer(system, workspace, environment, subscription, subject, isOwner),
      ]);
      return c.json({ ...billing, canManageSubscription: !!portalCustomer });
    })
    .post(`${path}/portal-session`, noStore, requireUser(), async (c) => {
      const { subject } = c.var.user;
      const { system, workspace, isOwner } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), subject);
      if (!environment) {
        throw new HttpError(503, "paddle-portal-not-configured", "Paddle is not configured");
      }
      const subscription = await findWorkspaceSubscription(system, workspace, environment);
      const customerId = subscription && await workspacePortalCustomer(system, workspace, environment, subscription, subject, isOwner);
      if (!customerId) {
        throw new HttpError(403, "paddle-portal-forbidden", "只有工作区所有者或此计费账户的管理员可以管理已绑定的订阅。");
      }
      if (!apiKey) throw new HttpError(503, "paddle-portal-not-configured", "Paddle 尚未配置。");

      const url = await createPaddlePortalSession({ environment, apiKey, customerId, signal: c.req.raw.signal }, fetcher);
      return c.json({ url });
    });
}
