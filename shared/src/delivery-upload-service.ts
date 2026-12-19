import type { DeliveryCredentialVault } from "./delivery-credential-vault";
import { API_CSP_REPORT_ONLY, BASELINE_SECURITY_HEADERS, CSP_REPORT_GROUP, cspWithReporting } from "./security-headers";
import { deliveryUpgrade, upgradeLease, type DeliveryUpgrade, type PullUpgradeOffer, type UpgradeLease, type UpgradeOffer, type UpgradeReport } from "./delivery-upgrade";
import {
  DELIVERY_MAX_CIPHERTEXT_BYTES, deliveryActivityResponse, deliveryControlPaths, deliveryId, deliveryLicensePaymentResponse,
  deliveryLicenseRenewalResponse, paddleTransactionId, uploadToken,
  type CheckpointResult, type DeliveryControlResponses, type DeliveryLease, type DeliveryLicensePayment,
  type DeliveryLicenseRenewal, type DeliveryLicenseRenewalRef, type DeliveryState,
} from "./delivery-order";

/** 交付服务调用的订单控制面客户端；交付服务只持 Bearer 交付应用凭证，没有数据库账号。 */
export class DeliveryControlUnavailableError extends Error {
  readonly status = 503;
  readonly retryAfterMs: number;

  constructor(retryAfter: string | null) {
    super("订单控制面暂时不可用");
    this.name = "DeliveryControlUnavailableError";
    const seconds = Number(retryAfter);
    this.retryAfterMs = Number.isFinite(seconds) && seconds >= 0
      ? Math.min(120_000, Math.max(1_000, Math.round(seconds * 1_000)))
      : 5_000;
  }
}

export type DeliveryControlClient = {
  hasActiveLease(): Promise<boolean>;
  claim(input?: { preflightOnly?: boolean; orderId?: string }): Promise<DeliveryLease | null>;
  renew(orderId: string, leaseId: string): Promise<boolean>;
  checkpoint(orderId: string, leaseId: string, result: CheckpointResult): Promise<DeliveryState | null>;
  licensePayment(orderId: string, renewal?: DeliveryLicenseRenewalRef): Promise<DeliveryLicensePayment | null>;
  claimLicenseRenewal(): Promise<DeliveryLicenseRenewal | null>;
  finishLicenseRenewal(renewal: DeliveryLicenseRenewalRef, signed: boolean): Promise<boolean>;
  authorizeUpload(orderId: string, credentialId: string, token: string): Promise<string | null>;
  acceptUpload(orderId: string, credentialId: string, token: string): Promise<boolean>;
  retainCredential(orderId: string, credentialId: string): Promise<boolean>;
  offerUpgrade(orderId: string, offer: UpgradeOffer | PullUpgradeOffer): Promise<DeliveryUpgrade>;
  claimUpgrade(orderId?: string): Promise<UpgradeLease | null>;
  renewUpgrade(orderId: string, leaseId: string, execute: boolean): Promise<boolean>;
  finishUpgrade(orderId: string, leaseId: string, id: string, report: UpgradeReport): Promise<boolean>;
  confirmUpgradeRecovery(orderId: string, id: string, backupDigest?: string): Promise<DeliveryUpgrade>;
};

export function createDeliveryControlClient(options: {
  baseUrl: string;
  token: string;
  fetch?: (input: URL, init: RequestInit) => Promise<Response>;
}): DeliveryControlClient {
  const send = async <K extends keyof DeliveryControlResponses>(path: string, body: unknown): Promise<DeliveryControlResponses[K]> => {
    const response = await (options.fetch ?? fetch)(new URL(path, options.baseUrl), {
      method: "POST",
      headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 503) throw new DeliveryControlUnavailableError(response.headers.get("Retry-After"));\n    if (!response.ok) throw new Error(`订单控制面返回 ${response.status}`);
    return response.json() as Promise<DeliveryControlResponses[K]>;
  };
  return {
    hasActiveLease: async () => deliveryActivityResponse.parse(
      await send<"activity">(deliveryControlPaths.activity, {}),
    ).active,
    claim: async (input = {}) => (await send<"claim">(deliveryControlPaths.claim, input)).lease,
    renew: async (orderId, leaseId) => (await send<"renew">(deliveryControlPaths.renew(orderId), { leaseId })).renewed,
    checkpoint: async (orderId, leaseId, result) =>
      (await send<"checkpoint">(deliveryControlPaths.checkpoint(orderId), { leaseId, result })).state,
    licensePayment: async (orderId, renewal) => deliveryLicensePaymentResponse.parse(
      await send<"licensePayment">(deliveryControlPaths.licensePayment(paddleTransactionId.parse(orderId)), { renewal }),
    ).payment,
    claimLicenseRenewal: async () => deliveryLicenseRenewalResponse.parse(
      await send<"claimLicenseRenewal">(deliveryControlPaths.claimLicenseRenewal, {}),
    ).renewal,
    finishLicenseRenewal: async (renewal, signed) =>
      (await send<"finishLicenseRenewal">(deliveryControlPaths.finishLicenseRenewal, { ...renewal, signed })).finished,
    authorizeUpload: async (orderId, credentialId, token) =>
      (await send<"authorizeUpload">(deliveryControlPaths.authorizeUpload(orderId), { credentialId, token })).deadline,
    acceptUpload: async (orderId, credentialId, token) =>
      (await send<"acceptUpload">(deliveryControlPaths.acceptUpload(orderId), { credentialId, token })).accepted,
    retainCredential: async (orderId, credentialId) =>
      (await send<"retainCredential">(deliveryControlPaths.retainCredential(orderId), { credentialId })).retain,
    offerUpgrade: async (orderId, offer) => deliveryUpgrade.parse(
      (await send<"offerUpgrade">(deliveryControlPaths.upgrade(orderId, "offer"), offer)).upgrade),
    claimUpgrade: async orderId => upgradeLease.nullable().parse(
      (await send<"claimUpgrade">(deliveryControlPaths.upgradeClaim, { orderId })).lease),
    renewUpgrade: async (orderId, leaseId, execute) =>
      (await send<"renewUpgrade">(deliveryControlPaths.upgrade(orderId, "renew"), { leaseId, execute })).renewed,
    finishUpgrade: async (orderId, leaseId, id, report) =>
      (await send<"finishUpgrade">(deliveryControlPaths.upgrade(orderId, "checkpoint"), { leaseId, id, report })).saved,
    confirmUpgradeRecovery: async (orderId, id, backupDigest) => deliveryUpgrade.parse(
      (await send<"confirmUpgradeRecovery">(deliveryControlPaths.upgrade(orderId, "confirm-recovery"), { id, backupDigest })).upgrade),
  };
}

const ROUTE = /^\/credentials\/(txn_[a-z0-9]{26})\/([0-9a-f-]{36})(\/recipient)?$/u;

async function readCiphertext(request: Request): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const ciphertext = new Uint8Array(DELIVERY_MAX_CIPHERTEXT_BYTES);
  const reader = request.body?.getReader();
  if (!reader) return ciphertext.subarray(0, 0);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return ciphertext.subarray(0, offset);
      if (value.byteLength > ciphertext.length - offset) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      ciphertext.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 交付服务的凭证上传入口（标准 fetch handler，交付服务进程挂载）。浏览器先取收件人公钥，
 * 本地用 age 加密后 PUT 密文；上传令牌由订单控制面核验，本服务不记录请求体。
 */
export function createDeliveryUploadHandler(options: {
  vault: DeliveryCredentialVault;
  control: Pick<DeliveryControlClient, "authorizeUpload" | "acceptUpload">;
  allowedOrigin: string;
  allowRequest?: (request: Request) => boolean;
}): (request: Request) => Promise<Response> {
  const reportEndpoint = `${new URL(options.allowedOrigin).origin}/api/public/csp-report`;
  const responseHeaders = {
    ...BASELINE_SECURITY_HEADERS,
    "content-security-policy-report-only": cspWithReporting(API_CSP_REPORT_ONLY, reportEndpoint),
    "reporting-endpoints": `${CSP_REPORT_GROUP}="${reportEndpoint}"`,
    Vary: "Origin",
    "Cache-Control": "no-store",
  };
  const cors = {
    ...responseHeaders,
    "Access-Control-Allow-Origin": options.allowedOrigin,
    "Access-Control-Allow-Methods": "POST, PUT",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
  };

  return async (request) => {
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== options.allowedOrigin) {
      return new Response(null, { status: 403, headers: responseHeaders });
    }
    const headers = origin === options.allowedOrigin ? cors : responseHeaders;
    const reply = (status: number, body?: unknown) => body === undefined
      ? new Response(null, { status, headers })
      : Response.json(body, { status, headers });
    const tooLarge = () => new Response(null, { status: 413, headers: { ...headers, Connection: "close" } });
    const match = ROUTE.exec(new URL(request.url).pathname);
    if (!match) return reply(404);
    if (options.allowRequest && !options.allowRequest(request)) return reply(429);
    if (request.method === "OPTIONS") return reply(204);
    const [, order, credential, recipientPath] = match;
    if (request.method !== (recipientPath ? "POST" : "PUT")) return reply(405);
    if (Number(request.headers.get("Content-Length") ?? 0) > DELIVERY_MAX_CIPHERTEXT_BYTES) return tooLarge();
    const orderId = paddleTransactionId.safeParse(order).data;
    const credentialId = deliveryId.safeParse(credential).data;
    const token = /^Bearer (\S+)$/u.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!orderId || !credentialId || !token || !uploadToken.safeParse(token).success) return reply(401);
    const ciphertext = await readCiphertext(request);
    if (!ciphertext) return tooLarge();
    const deadline = await options.control.authorizeUpload(orderId, credentialId, token);
    if (!deadline || !(Date.parse(deadline) > Date.now())) return reply(401);

    if (recipientPath) {
      return reply(200, { recipient: await options.vault.recipient(orderId, credentialId, deadline) });
    }
    if (!await options.vault.store(orderId, credentialId, ciphertext)) return reply(400);
    if (await options.control.acceptUpload(orderId, credentialId, token)) return reply(204);
    return reply(409);
  };
}
