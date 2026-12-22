import { Hono, type MiddlewareHandler } from "hono";
import { createSandboxSubscriptionChanges, sandboxChangeConfigured, sandboxChangeConfirm } from "../billing/paddle-subscription-change";
import { createPaddlePeriodEndChanges, periodEndChangeRequest } from "../billing/paddle-period-end-change";
import { sandboxChangeRequest } from "../billing/paddle-subscription-change-plan";
import { readCheckoutPaymentReturn } from "../billing/paddle-checkout-return";
import { checkoutReturnProbeConfig, queueCheckoutReturnProbe } from "../billing/paddle-checkout-return-probe";
import { createPaddlePortalSession } from "../billing/paddle-portal";
import { readRevokedRenewalNotice } from "../billing/paddle-revoked-renewal";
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
  config?: Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY">
    & Partial<Pick<ServerEnv, "PADDLE_SANDBOX_CHANGE_QA_SCOPE" | "TEST_KIT_PROTECTED_EMAILS" | "PADDLE_WEBHOOK_SECRET"
      | "PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL" | "PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID" | "PADDLE_LIVE_AUTO_PROVISION">>;
  fetcher?: Parameters<typeof createPaddlePortalSession>[1];
} = {}) {
  const { PADDLE_ENVIRONMENT: environment, PADDLE_API_KEY: apiKey } = config;
  const path = "/api/workspaces/:slug/billing";
  const returnProbe = checkoutReturnProbeConfig(config);
  const changeConfig = { ...config, PADDLE_SANDBOX_CHANGE_QA_SCOPE: config.PADDLE_SANDBOX_CHANGE_QA_SCOPE ?? "off",
    TEST_KIT_PROTECTED_EMAILS: config.TEST_KIT_PROTECTED_EMAILS ?? [] };
  const changes = createSandboxSubscriptionChanges({ config: changeConfig, getDb, fetcher });
  const periodEndChanges = createPaddlePeriodEndChanges({ config: changeConfig, getDb, fetcher });
  return new Hono<AppBindings>()
    .get(path, noStore, requireUser(), async (c) => {
      const { subject } = c.var.user;
      const { system, workspace, isOwner } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), subject);
      const subscription = await findWorkspaceSubscription(system, workspace, environment);
      const [billing, portalCustomer] = await Promise.all([
        readWorkspaceBilling(system, environment, subscription, workspace),
        subscription && environment && workspacePortalCustomer(system, workspace, environment, subscription, subject, isOwner),
      ]);
      const canChangeSandboxSubscription = isOwner && !!portalCustomer && billing.subscription?.status === "active"
        && !billing.subscription.scheduledCancellation && sandboxChangeConfigured(changeConfig, c.req.param("slug"), c.var.user);
      const revokedRenewal = subscription && environment && subscription.customer_id
        ? await readRevokedRenewalNotice(system, environment, {
          workspace, subscription_id: subscription.subscription_id, status: subscription.status,
          customer_id: subscription.customer_id, snapshotAt: subscription.occurred_at,
        }, !!portalCustomer) : undefined;
      return c.json({ ...billing, canManageSubscription: !!portalCustomer,
        ...(revokedRenewal ? { revokedRenewal } : {}),
        ...(canChangeSandboxSubscription ? { canChangeSandboxSubscription: true as const, canScheduleSandboxPeriodEndChange: true as const } : {}),
      });
    })
    .get(`${path}/checkout-return`, noStore, requireUser(), async (c) => {
      const { subject } = c.var.user;
      const { system, workspace } = await authorizeWorkspaceBilling(getDb, c.req.param("slug"), subject);
      const [reference, ...extraRefs] = c.req.queries("reference") ?? [];
      const [transaction, ...extraTransactions] = c.req.queries("transaction") ?? [];
      if (!reference || !transaction || extraRefs.length || extraTransactions.length) {
        return c.json({ kind: "none" as const });
      }
      return c.json(await readCheckoutPaymentReturn({
        system, workspace, subject, environment, apiKey, reference, transaction, signal: c.req.raw.signal,
        enqueueRecovery: returnProbe ? (input) => queueCheckoutReturnProbe(system, input, AbortSignal.timeout(2_000)) : undefined,
      }, fetcher));
    })
    .get(`${path}/sandbox-change`, noStore, requireUser(), async (c) =>
      c.json(await changes.state(c.req.param("slug"), c.var.user, c.req.raw.signal)))
    .post(`${path}/sandbox-change/preview`, noStore, requireUser(), async (c) => {
      const { data: requested } = sandboxChangeRequest.safeParse(await c.req.json().catch(() => null));
      if (!requested) throw new HttpError(400, "paddle-change-invalid-request", "每次只能选择一个套餐或调整席位数。");
      return c.json(await changes.preview(c.req.param("slug"), c.var.user, requested, c.req.raw.signal));
    })
    .post(`${path}/sandbox-change/confirm`, noStore, requireUser(), async (c) => {
      const { data: confirmation } = sandboxChangeConfirm.safeParse(await c.req.json().catch(() => null));
      if (!confirmation) throw new HttpError(400, "paddle-change-invalid-request", "请先核对金额再确认。");
      return c.json(await changes.confirm(c.req.param("slug"), c.var.user, confirmation.quoteId, c.req.raw.signal));
    })
    .get(`${path}/sandbox-change/period-end`, noStore, requireUser(), async (c) =>
      c.json(await periodEndChanges.state(c.req.param("slug"), c.var.user, c.req.raw.signal)))
    .post(`${path}/sandbox-change/period-end/schedule`, noStore, requireUser(), async (c) => {
      const { data: requested } = periodEndChangeRequest.safeParse(await c.req.json().catch(() => null));
      if (!requested) throw new HttpError(400, "paddle-change-invalid-request", "每次只能预约一个套餐或调整席位数。");
      return c.json(await periodEndChanges.schedule(c.req.param("slug"), c.var.user, requested, c.req.raw.signal));
    })
    .delete(`${path}/sandbox-change/period-end`, noStore, requireUser(), async (c) =>
      c.json(await periodEndChanges.cancel(c.req.param("slug"), c.var.user, c.req.raw.signal)))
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
