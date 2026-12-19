import { createHash, timingSafeEqual } from "node:crypto";
import { providerGuides, type CloudAuthorizationConfig } from "@surreal-ck/shared/delivery-cloud-authorization";
import {
  DELIVERY_AUTHORIZATION_TERMS, DELIVERY_CONTROL_PATH, DELIVERY_ORDER_API, deliveryBindRequest, deliveryCheckpointRequest,
  deliveryClaimRequest, deliveryConfigureRequest, deliveryConsent, deliveryRecoverRequest, deliveryRenewRequest,
  deliveryRetainRequest, deliveryUploadRequest, deliveryFinishLicenseRenewal, deliveryLicenseRenewalRef, paddleTransactionId,
  type DeliveryControlResponses, type DeliveryOrderView, type DeliveryUploadTicket,
} from "@surreal-ck/shared/delivery-order";
import { maintenanceOffer, pullUpgradeCheckpoint, upgradeBooking, upgradeCheckpoint, upgradeConfirmation, upgradeRecoveryConfirmation } from "@surreal-ck/shared/delivery-upgrade";
import { DELIVERY_PULL_AGENT_API, pullAgentCheck, pullAgentRegistration, pullAgentToken } from "@surreal-ck/shared/delivery-pull-agent";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { DeliveryOrderStore } from "../delivery/order-store";
import { env } from "../env";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { markEmptyDeliveryClaim } from "../middleware/logger";
import { requireOidc } from "../middleware/oidc";
import { isDatabaseUnavailable } from "../db/database-unavailable";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const deliveryTerms: DeliveryOrderView["terms"] = {
  ...DELIVERY_AUTHORIZATION_TERMS, hash: sha256(DELIVERY_AUTHORIZATION_TERMS.text),
};

type Store = Pick<DeliveryOrderStore,
  "get" | "view" | "readForAccount" | "bind" | "configure" | "issueUpload" | "confirm" | "recover"
  | "hasActiveLease" | "claim" | "renew" | "checkpoint" | "licensePayment" | "claimLicenseRenewal" | "finishLicenseRenewal"
  | "authorizeUpload" | "acceptUpload" | "retainCredential"
  | "offerUpgrade" | "bookUpgrade" | "confirmUpgrade" | "claimUpgrade" | "renewUpgrade" | "finishUpgrade" | "confirmUpgradeRecovery"
  | "configurePullAgent" | "pulsePullAgent" | "claimPullUpgrade">;
const licensePaymentRequest = z.strictObject({ renewal: deliveryLicenseRenewalRef.optional() });

export type DeliveryRouteOptions = {
  store?: Store;
  uploadUrl?: string;
  controlTokenSha256?: string;
  authorization?: CloudAuthorizationConfig;
  requireUser?: () => MiddlewareHandler<AppBindings>;
};

function orderId(c: Context<AppBindings>): string {
  const { data } = paddleTransactionId.safeParse(c.req.param("id"));
  if (!data) throw new HttpError(404, "delivery-order-not-found", "交付订单不存在");
  return data;
}

async function body<T extends z.ZodType>(c: Context<AppBindings>, schema: T): Promise<z.infer<T>> {
  const { data } = schema.safeParse(await c.req.json().catch(() => undefined));
  if (data === undefined) throw new HttpError(400, "delivery-invalid-request", "请求内容不符合交付订单契约");
  return data;
}

function changed<T>(value: T | undefined): T {
  if (!value) throw new HttpError(409, "delivery-order-conflict", "交付订单当前状态不允许此操作，请刷新后重试");
  return value;
}

function pullAgentFingerprint(c: Context<AppBindings>): string {
  const token = /^Bearer ([a-f0-9]{64})$/u.exec(c.req.header("Authorization") ?? "")?.[1];
  if (!pullAgentToken.safeParse(token).success || !token) throw new HttpError(401, "delivery-agent-unauthorized", "拉取代理凭证无效");
  c.header("Cache-Control", "no-store");
  return `sha256:${sha256(token)}`;
}

const upgradeRenew = deliveryRenewRequest.extend({ execute: z.boolean() });
const pullPulse = z.strictObject({ check: pullAgentCheck.optional() });

const DELIVERY_DB_RETRY_AFTER_SECONDS = 5;

function deliveryDatabaseUnavailable(c: Context<AppBindings>): Response {
  c.header("Cache-Control", "no-store");
  c.header("Retry-After", String(DELIVERY_DB_RETRY_AFTER_SECONDS));
  return c.json({
    error: {
      code: "delivery-database-unavailable",
      message: "交付数据库暂时不可用，请稍后重试",
    },
  }, 503);
}

async function withDeliveryDatabase<T>(
  c: Context<AppBindings>,
  operation: () => Promise<T>,
): Promise<T | Response> {
  try {
    return await operation();
  } catch (error) {
    if (!isDatabaseUnavailable(error)) throw error;
    return deliveryDatabaseUnavailable(c);
  }
}

/** 客户交付向导接口与交付服务内部订单控制面。两者都只经此进程读写 _system.delivery_order。 */
export function createDeliveryOrderRoutes(options: DeliveryRouteOptions = {}): Hono<AppBindings> {
  const routes = new Hono<AppBindings>();
  const environment = env.PADDLE_ENVIRONMENT;
  const store = options.store ?? (environment && new DeliveryOrderStore(environment));
  const uploadUrl = options.uploadUrl ?? env.DELIVERY_UPLOAD_URL;
  const controlTokenSha256 = options.controlTokenSha256 ?? env.DELIVERY_CONTROL_TOKEN_SHA256;
  const requireUser = options.requireUser ?? requireOidc;
  if (!store || !uploadUrl || !controlTokenSha256) return routes;

  const owned = async (c: Context<AppBindings>) => {
    const order = await store.readForAccount(orderId(c), c.get("user").subject);
    if (!order) throw new HttpError(404, "delivery-order-not-found", "交付订单不存在");
    return order;
  };
  const authorization = options.authorization ?? env.DELIVERY_CLOUD_AUTHORIZATION;
  const view = (order: NonNullable<Awaited<ReturnType<Store["get"]>>>) => ({
    ...store.view(order, deliveryTerms), authorization,
  } satisfies DeliveryOrderView);

  routes.get(`${DELIVERY_ORDER_API}/:id`, requireUser(), async (c) => c.json(view(await owned(c))));
  routes.post(`${DELIVERY_ORDER_API}/:id/claim`, requireUser(), async (c) => {
    const { country } = await body(c, deliveryBindRequest);
    const order = await store.get(orderId(c));
    if (!order) throw new HttpError(404, "delivery-order-not-found", "交付订单不存在");
    const claimable = changed(order.payment_status === "paid" ? order : undefined);
    const billingCountry = claimable.billing_country ?? country;
    if (!billingCountry) throw new HttpError(400, "delivery-country-required", "请选择账单国家或地区");
    const bound = await store.bind(claimable, c.get("user").subject, billingCountry);
    if (!bound) throw new HttpError(404, "delivery-order-not-found", "交付订单不存在");
    return c.json(view(bound));
  });
  routes.put(`${DELIVERY_ORDER_API}/:id/cloud`, requireUser(), async (c) => {
    const { cloud } = await body(c, deliveryConfigureRequest);
    const order = await owned(c);
    if (providerGuides[cloud.provider].comingSoon && !authorization?.[cloud.provider]) {
      throw new HttpError(400, "delivery-cloud-unavailable", "该云即将推出，暂未开放自动开通");
    }
    return c.json(view(changed(await store.configure(order, cloud))));
  });
  routes.post(`${DELIVERY_ORDER_API}/:id/upload`, requireUser(), async (c) => {
    const order = await owned(c);
    const ticket = changed(await store.issueUpload(order));
    return c.json({ url: uploadUrl, orderId: order.provider_order_id, ...ticket } satisfies DeliveryUploadTicket);
  });
  routes.post(`${DELIVERY_ORDER_API}/:id/consent`, requireUser(), async (c) => {
    const consent = await body(c, deliveryConsent);
    return c.json(view(changed(await store.confirm(await owned(c), consent, deliveryTerms))));
  });
  routes.post(`${DELIVERY_ORDER_API}/:id/recover`, requireUser(), async (c) => {
    const { mode } = await body(c, deliveryRecoverRequest);
    return c.json(view(changed(await store.recover(await owned(c), mode))));
  });
  routes.post(`${DELIVERY_ORDER_API}/:id/upgrade/book`, requireUser(), async (c) =>
    c.json(view(changed(await store.bookUpgrade(await owned(c), await body(c, upgradeBooking))))));
  routes.post(`${DELIVERY_ORDER_API}/:id/upgrade/confirm`, requireUser(), async (c) =>
    c.json(view(changed(await store.confirmUpgrade(await owned(c), await body(c, upgradeConfirmation))))));
  routes.put(`${DELIVERY_ORDER_API}/:id/upgrade/agent`, requireUser(), async (c) => {
    const order = await owned(c);
    const registration = await body(c, pullAgentRegistration);
    return c.json(view(changed(await store.configurePullAgent(order, registration))));
  });
  routes.delete(`${DELIVERY_ORDER_API}/:id/upgrade/agent`, requireUser(), async (c) =>
    c.json(view(changed(await store.configurePullAgent(await owned(c), undefined)))));

  const agentPath = `${DELIVERY_PULL_AGENT_API}/:id`;
  routes.post(`${agentPath}/pulse`, async (c) => {
    const fingerprint = pullAgentFingerprint(c);
    const { check } = await body(c, pullPulse);
    const status = await store.pulsePullAgent(orderId(c), fingerprint, check);
    if (!status) throw new HttpError(401, "delivery-agent-unauthorized", "拉取代理凭证无效或已撤销");
    return c.json(status);
  });
  routes.post(`${agentPath}/claim`, async (c) => {
    const fingerprint = pullAgentFingerprint(c);
    return c.json({ lease: await store.claimPullUpgrade(orderId(c), fingerprint) ?? null });
  });
  routes.post(`${agentPath}/renew`, async (c) => {
    const fingerprint = pullAgentFingerprint(c);
    const { leaseId, execute } = await body(c, upgradeRenew);
    return c.json({ renewed: await store.renewUpgrade(orderId(c), leaseId, execute, fingerprint) });
  });
  routes.post(`${agentPath}/checkpoint`, async (c) => {
    const fingerprint = pullAgentFingerprint(c);
    const { leaseId, id, report } = await body(c, pullUpgradeCheckpoint);
    return c.json({ saved: await store.finishUpgrade(orderId(c), leaseId, id, report, fingerprint) });
  });

  const expected = Buffer.from(controlTokenSha256, "hex");
  const control = new Hono<AppBindings>();
  control.use("*", async (c, next) => {
    const token = /^Bearer (\S{32,512})$/u.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!token || !timingSafeEqual(Buffer.from(sha256(token), "hex"), expected)) {
      return c.json({ error: { code: "delivery-control-unauthorized", message: "交付应用凭证无效" } }, 401);
    }
    await next();
  });
  control.post("/activity", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ active: await store.hasActiveLease() } satisfies DeliveryControlResponses["activity"]);
  });
  control.post("/claim", async (c) => {
    const { preflightOnly, orderId: id } = await body(c, deliveryClaimRequest);
    const result = await withDeliveryDatabase(c, () => store.claim(preflightOnly, id));
    if (result instanceof Response) return result;
    const lease = result ?? null;
    const response = c.json({ lease } satisfies DeliveryControlResponses["claim"]);
    if (lease === null) markEmptyDeliveryClaim(c.req.raw);
    return response;
  });
  control.post("/upgrade/claim", async (c) => {
    const { orderId: id } = await body(c, deliveryClaimRequest);
    const result = await withDeliveryDatabase(c, () => store.claimUpgrade(id));
    if (result instanceof Response) return result;
    const lease = result ?? null;
    const response = c.json({ lease });
    if (lease === null) markEmptyDeliveryClaim(c.req.raw);
    return response;
  });
  control.post("/orders/:id/upgrade/offer", async (c) =>
    c.json({ upgrade: changed(await store.offerUpgrade(orderId(c), await body(c, maintenanceOffer))) }));
  control.post("/orders/:id/upgrade/renew", async (c) => {
    const { leaseId, execute } = await body(c, upgradeRenew);
    return c.json({ renewed: await store.renewUpgrade(orderId(c), leaseId, execute) });
  });
  control.post("/orders/:id/upgrade/checkpoint", async (c) => {
    const { leaseId, id, report } = await body(c, upgradeCheckpoint);
    return c.json({ saved: await store.finishUpgrade(orderId(c), leaseId, id, report) });
  });
  control.post("/orders/:id/upgrade/confirm-recovery", async (c) =>
    c.json({ upgrade: changed(await store.confirmUpgradeRecovery(orderId(c), await body(c, upgradeRecoveryConfirmation))) }));
  control.post("/orders/:id/renew", async (c) => {
    const { leaseId } = await body(c, deliveryRenewRequest);
    return c.json({ renewed: await store.renew(orderId(c), leaseId) } satisfies DeliveryControlResponses["renew"]);
  });
  control.post("/orders/:id/checkpoint", async (c) => {
    const { leaseId, result } = await body(c, deliveryCheckpointRequest);
    const state = await store.checkpoint(orderId(c), leaseId, result);
    return c.json({ state: state ?? null } satisfies DeliveryControlResponses["checkpoint"]);
  });
  control.post("/orders/:id/license-payment", async (c) => {
    c.header("Cache-Control", "no-store");
    const renewal = c.req.raw.body === null ? undefined : (await body(c, licensePaymentRequest)).renewal;
    return c.json({ payment: await store.licensePayment(orderId(c), renewal) ?? null } satisfies DeliveryControlResponses["licensePayment"]);
  });
  control.post("/license-renewals/claim", async (c) => {
    c.header("Cache-Control", "no-store");
    const result = await withDeliveryDatabase(c, () => store.claimLicenseRenewal());
    if (result instanceof Response) return result;
    return c.json({ renewal: result ?? null } satisfies DeliveryControlResponses["claimLicenseRenewal"]);
  });
  control.post("/license-renewals/finish", async (c) => {
    const result = await body(c, deliveryFinishLicenseRenewal);
    return c.json({ finished: await store.finishLicenseRenewal(result) } satisfies DeliveryControlResponses["finishLicenseRenewal"]);
  });
  control.post("/orders/:id/uploads/authorize", async (c) => {
    const { credentialId, token } = await body(c, deliveryUploadRequest);
    const entry = await store.authorizeUpload(orderId(c), credentialId, token);
    return c.json({ deadline: entry ? new Date(entry.deadline).toISOString() : null } satisfies DeliveryControlResponses["authorizeUpload"]);
  });
  control.post("/orders/:id/uploads/accept", async (c) => {
    const { credentialId, token } = await body(c, deliveryUploadRequest);
    return c.json({ accepted: await store.acceptUpload(orderId(c), credentialId, token) } satisfies DeliveryControlResponses["acceptUpload"]);
  });
  control.post("/orders/:id/credentials/retain", async (c) => {
    const { credentialId } = await body(c, deliveryRetainRequest);
    return c.json({ retain: await store.retainCredential(orderId(c), credentialId) } satisfies DeliveryControlResponses["retainCredential"]);
  });
  return routes.route(DELIVERY_CONTROL_PATH, control);
}
