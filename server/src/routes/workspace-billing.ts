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
      const { system, workspace } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), c.var.user.subject);
      const subscription = await findWorkspaceSubscription(system, workspace, environment);
      return c.json(await readWorkspaceBilling(system, environment, subscription));
    })
    .post(`${path}/portal-session`, noStore, requireUser(), async (c) => {
      const { system, workspace } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), c.var.user.subject);
      if (!environment || !apiKey) {
        throw new HttpError(503, "paddle-portal-not-configured", "Paddle is not configured");
      }
      const subscription = await findWorkspaceSubscription(system, workspace, environment);
      const customerId = subscription && await workspacePortalCustomer(system, workspace, environment, subscription);
      if (!customerId) {
        throw new HttpError(409, "paddle-portal-unavailable", "The customer portal cannot be scoped to this workspace");
      }

      const url = await createPaddlePortalSession({ environment, apiKey, customerId, signal: c.req.raw.signal }, fetcher);
      return c.json({ url });
    });
}
