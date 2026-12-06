import { z } from "zod";
import type { DeliveryUpgrade, UpgradeLease } from "./delivery-upgrade";
import type { PullAgentStatus } from "./delivery-pull-agent";

export const PRIVATE_CLOUD_PLANS = ["pc_license_usd", "pc_license_eur", "pc_license_cny"] as const;
export const privateCloudPlan = z.enum(PRIVATE_CLOUD_PLANS);
export const paddleTransactionId = z.string().regex(/^txn_[a-z0-9]{26}$/u);
export const paddleCustomerId = z.string().regex(/^ctm_[a-z0-9]{26}$/u);
export const deliveryLicenseId = z.string().regex(/^lic_[a-f0-9]{64}$/u);
export const deliveryStates = [
  "paid", "credentials_pending", "preflight_failed", "plan_ready", "consent_given",
  "provisioning", "deploying", "handover", "completed", "failed", "rolling_back", "rolled_back",
] as const;
export const deliveryState = z.enum(deliveryStates);
export type DeliveryState = z.infer<typeof deliveryState>;
export const executionStage = z.enum(["provisioning", "deploying", "handover", "rolling_back"]);
export type ExecutionStage = z.infer<typeof executionStage>;
export const terminalDeliveryState = (state: DeliveryState): boolean => state === "completed" || state === "rolled_back";

export const DELIVERY_CONTROL_PATH = "/internal/delivery";
export const DELIVERY_CREDENTIAL_TTL_MS = 72 * 60 * 60_000;
export const DELIVERY_MAX_CIPHERTEXT_BYTES = 16 * 1024;
export const DELIVERY_LEASE_MS = 30_000;

export const cloudProvider = z.enum(["aws", "gcp", "azure", "aliyun", "tencent", "hetzner", "huawei", "digitalocean", "oci", "volcengine"]);
export const cloudRegions = {
  aws: [{ id: "us-east-1", label: "美国东部" }, { id: "eu-central-1", label: "法兰克福" }, { id: "ap-east-1", label: "香港" }],
  gcp: [{ id: "us-central1", label: "美国中部" }, { id: "europe-west3", label: "法兰克福" }, { id: "asia-east2", label: "香港" }],
  azure: [{ id: "eastus", label: "美国东部" }, { id: "germanywestcentral", label: "法兰克福" }, { id: "eastasia", label: "香港" }],
  aliyun: [{ id: "cn-hangzhou", label: "杭州" }, { id: "cn-hongkong", label: "香港" }],
  tencent: [{ id: "ap-guangzhou", label: "广州" }, { id: "ap-hongkong", label: "香港" }],
  hetzner: [{ id: "fsn1", label: "法尔肯施泰因" }, { id: "nbg1", label: "纽伦堡" }],
  huawei: [{ id: "cn-north-4", label: "北京四" }, { id: "ap-southeast-1", label: "香港" }],
  digitalocean: [{ id: "nyc3", label: "纽约" }, { id: "fra1", label: "法兰克福" }],
  oci: [{ id: "us-ashburn-1", label: "阿什本" }, { id: "eu-frankfurt-1", label: "法兰克福" }, { id: "ap-singapore-1", label: "新加坡" }],
  volcengine: [{ id: "cn-beijing", label: "北京" }, { id: "cn-hongkong", label: "香港" }],
} satisfies Record<z.infer<typeof cloudProvider>, readonly { id: string; label: string }[]>;

export const cloudSizes = {
  S: { vcpu: 4, ramGb: 8, diskGb: 100, budgetUsd: [100, 300] },
  M: { vcpu: 8, ramGb: 16, diskGb: 200, budgetUsd: [200, 600] },
  L: { vcpu: 16, ramGb: 32, diskGb: 500, budgetUsd: [400, 1200] },
} as const;

export function isMainlandRegion(region: string): boolean {
  return region === "ap-guangzhou" || (region.startsWith("cn-") && region !== "cn-hongkong");
}

const domainName = z.string().max(253).toLowerCase()
  .regex(/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])$/u);

export const deliveryCloud = z.strictObject({
  provider: cloudProvider,
  region: z.string(),
  size: z.enum(["S", "M", "L"]),
  architecture: z.enum(["amd64", "arm64"]).optional(),
  domain: domainName.optional(),
  icpFiled: z.literal(true).optional(),
}).refine(({ provider, region, architecture, domain, icpFiled }) =>
  cloudRegions[provider].some((entry) => entry.id === region)
    && (provider === "oci" || architecture === undefined)
    && (isMainlandRegion(region) ? Boolean(domain && icpFiled) : icpFiled === undefined),
);

export const resourceKind = z.enum(["network", "firewall", "ssh_key", "server", "public_ip", "disk", "bucket", "tag"]);
const cidr = z.union([z.cidrv4(), z.cidrv6()]);
const portRange = z.strictObject({
  protocol: z.enum(["tcp", "udp"]),
  from: z.number().int().min(1).max(65535),
  to: z.number().int().min(1).max(65535),
  source: cidr,
}).refine(({ protocol, from, to, source }) => to >= from && (
  from > 22 || to < 22 || (from === 22 && to === 22 && protocol === "tcp" && /\/(?:32|128)$/u.test(source)
    && (source.includes(":") ? source.endsWith("/128") : source.endsWith("/32")))
));

export const deliveryPlan = z.strictObject({
  resources: z.array(z.strictObject({ kind: resourceKind, quantity: z.number().int().min(1).max(100) })).min(1).max(30),
  inbound: z.array(portRange).max(30),
  monthlyCost: z.strictObject({
    currency: z.enum(["USD", "CNY", "EUR"]),
    minorUnits: z.number().int().min(0).max(100_000_000),
  }),
  warnings: z.array(z.enum([
    "hetzner_project_token", "hetzner_quota_manual", "digitalocean_scope_manual", "digitalocean_spaces_team",
  ])).max(2).optional(),
  // 老订单的计划可以缺少此字段。云开通只执行带有完整模块输入的计划。
  provisioning: z.strictObject({
    zone: z.string().regex(/^(?:[a-z\d-]{1,40}|[A-Za-z\d-]{1,40}:[A-Z\d-]{1,39})$/u),
    image: z.string().regex(/^[a-zA-Z\d][a-zA-Z\d./:_-]{0,255}$/u),
    instanceType: z.string().regex(/^[a-zA-Z\d_.-]{1,64}$/u),
    diskGb: z.number().int().min(100).max(500),
    architecture: z.enum(["amd64", "arm64"]).optional(),
    moduleDigest: z.string().regex(/^[a-f\d]{64}$/u),
    revokeCommand: z.string().min(1).max(4096),
  }).optional(),
});
export type DeliveryPlan = z.infer<typeof deliveryPlan>;

export const deliveryResource = z.strictObject({
  kind: resourceKind,
  id: z.string().regex(/^\/?[a-zA-Z\d][a-zA-Z\d_./:-]{0,510}$/u),
});

export const deliveryFailureCode = z.enum([
  "adapter_unavailable", "adapter_failed", "credentials_unavailable", "credentials_invalid",
  "root_credential", "permission_mismatch", "quota_insufficient", "region_unavailable",
]);
export const deliveryPermissionDetails = z.strictObject({
  missing: z.array(z.string().regex(/^[a-zA-Z\d*.:_/-]{1,160}$/u)).max(128),
  excess: z.boolean(),
});
export const checkpointResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), plan: deliveryPlan }),
  z.strictObject({ kind: z.literal("failed"), code: deliveryFailureCode, permissions: deliveryPermissionDetails.optional() }),
  z.strictObject({ kind: z.enum(["progress", "advance"]), resources: z.array(deliveryResource).max(100).optional() }),
]);
export type CheckpointResult = z.infer<typeof checkpointResult>;

export const deliveryId = z.uuid();
export const uploadToken = z.string().regex(/^[a-f\d]{64}$/u);
export const deliveryConsent = z.strictObject({
  planHash: z.string().regex(/^[a-f\d]{64}$/u),
  termsVersion: z.string().regex(/^[a-zA-Z\d][a-zA-Z\d._-]{0,63}$/u),
  termsHash: z.string().regex(/^[a-f\d]{64}$/u),
});
export const deliveryLease = z.strictObject({
  orderId: paddleTransactionId,
  leaseId: deliveryId,
  stage: z.union([z.literal("preflight"), executionStage]),
  checkpoint: z.number().int().nonnegative(),
  credentialId: deliveryId,
  cloud: deliveryCloud,
  plan: deliveryPlan.optional(),
  consent: deliveryConsent.extend({ at: z.iso.datetime({ offset: true }) }).optional(),
  resources: z.array(deliveryResource),
});
export type DeliveryLease = z.infer<typeof deliveryLease>;

export type DeliveryOrderView = {
  id: string;
  state: DeliveryState;
  billingCountry: string;
  legalSet: "us" | "eu" | "cn";
  paymentStatus: "paid" | "reversed";
  cloud?: z.infer<typeof deliveryCloud>;
  preflightPending: boolean;
  credentialsExpired: boolean;
  credentialsDeadline?: string;
  plan?: DeliveryPlan;
  planHash?: string;
  consent?: z.infer<typeof deliveryConsent> & { at: string };
  terms: { version: string; hash: string; text: string };
  failure?: z.infer<typeof deliveryFailureCode>;
  permissions?: z.infer<typeof deliveryPermissionDetails>;
  authorization?: import("./delivery-cloud-authorization").CloudAuthorizationConfig;
  canRecover: boolean;
  upgrade?: DeliveryUpgrade;
  pullAgent?: PullAgentStatus;
};


export type DeliveryUploadTicket = { url: string; orderId: string; credentialId: string; token: string };

/** 交付授权条款。版本或正文变化时同步修改版本号，客户确认记录版本与正文哈希。 */
export const DELIVERY_AUTHORIZATION_TERMS = {
  version: "2026-12-04",
  text: [
    "客户授权我方在其云账户内，按本次确认的开通计划代为创建和配置资源，授权范围仅限计划所列资源和入站规则。",
    "授权仅在本订单的交付窗口内有效。交付完成或订单结束后，我方撤回访问并擦除所提交的凭证，客户应同时撤销授权。",
    "云资源费用由客户与云服务商直接结算。选择中国大陆地域时，客户负责应用域名的 ICP 备案。",
  ].join("\n"),
} as const;

// 交付服务调用的 Bun 内部订单控制面。交付服务没有数据库账号，只持可吊销的交付应用凭证（Bearer）。
export const deliveryControlPaths = {
  activity: `${DELIVERY_CONTROL_PATH}/activity`,
  claim: `${DELIVERY_CONTROL_PATH}/claim`,
  renew: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/renew`,
  checkpoint: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/checkpoint`,
  licensePayment: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/license-payment`,
  claimLicenseRenewal: `${DELIVERY_CONTROL_PATH}/license-renewals/claim`,
  finishLicenseRenewal: `${DELIVERY_CONTROL_PATH}/license-renewals/finish`,
  upgradeClaim: `${DELIVERY_CONTROL_PATH}/upgrade/claim`,
  upgrade: (orderId: string, action: "offer" | "renew" | "checkpoint" | "confirm-recovery") =>
    `${DELIVERY_CONTROL_PATH}/orders/${orderId}/upgrade/${action}`,
  authorizeUpload: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/uploads/authorize`,
  acceptUpload: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/uploads/accept`,
  retainCredential: (orderId: string) => `${DELIVERY_CONTROL_PATH}/orders/${orderId}/credentials/retain`,
} as const;

export const deliveryClaimRequest = z.strictObject({
  preflightOnly: z.boolean().default(false),
  orderId: paddleTransactionId.optional(),
});
export const deliveryRenewRequest = z.strictObject({ leaseId: deliveryId });
export const deliveryCheckpointRequest = z.strictObject({ leaseId: deliveryId, result: checkpointResult });
export const deliveryUploadRequest = z.strictObject({ credentialId: deliveryId, token: uploadToken });
export const deliveryRetainRequest = z.strictObject({ credentialId: deliveryId });
export const deliveryActivityResponse = z.strictObject({ active: z.boolean() });

/** 仅在许可订单的付款仍有效时返回签发所需事实。 */
export const deliveryLicensePayment = z.strictObject({
  orderId: paddleTransactionId,
  environment: z.enum(["sandbox", "production"]),
  licensee: paddleCustomerId,
  paidAt: z.iso.datetime({ offset: true }),
});
export type DeliveryLicensePayment = z.infer<typeof deliveryLicensePayment>;
export const deliveryLicensePaymentResponse = z.strictObject({ payment: deliveryLicensePayment.nullable() });
export const deliveryLicenseRenewalRef = z.strictObject({
  transactionId: paddleTransactionId,
  updatesUntil: z.iso.date(),
});
export const deliveryLicenseRenewal = deliveryLicenseRenewalRef.extend({
  orderId: paddleTransactionId,
  licenseId: deliveryLicenseId,
});
export type DeliveryLicenseRenewalRef = z.infer<typeof deliveryLicenseRenewalRef>;
export type DeliveryLicenseRenewal = z.infer<typeof deliveryLicenseRenewal>;
export const deliveryLicenseRenewalResponse = z.strictObject({ renewal: deliveryLicenseRenewal.nullable() });
export const deliveryFinishLicenseRenewal = deliveryLicenseRenewalRef.extend({ signed: z.boolean() });

export type DeliveryControlResponses = {
  activity: z.infer<typeof deliveryActivityResponse>;
  claim: { lease: DeliveryLease | null };
  renew: { renewed: boolean };
  checkpoint: { state: DeliveryState | null };
  licensePayment: z.infer<typeof deliveryLicensePaymentResponse>;
  claimLicenseRenewal: z.infer<typeof deliveryLicenseRenewalResponse>;
  finishLicenseRenewal: { finished: boolean };
  authorizeUpload: { deadline: string } | { deadline: null };
  acceptUpload: { accepted: boolean };
  retainCredential: { retain: boolean };
  offerUpgrade: { upgrade: DeliveryUpgrade };
  claimUpgrade: { lease: UpgradeLease | null };
  renewUpgrade: { renewed: boolean };
  finishUpgrade: { saved: boolean };
  confirmUpgradeRecovery: { upgrade: DeliveryUpgrade };
};

// Web 交付向导调用的客户接口（登录用户）。
export const DELIVERY_ORDER_API = "/api/delivery/orders";
export const deliveryBindRequest = z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/u).optional() });
export const deliveryConfigureRequest = z.strictObject({ cloud: deliveryCloud });
export const deliveryRecoverRequest = z.strictObject({ mode: z.enum(["retry", "rollback"]) });

/** 交付服务的凭证上传入口，浏览器直接提交 age 密文，主应用不经手。 */
export const deliveryUploadPaths = {
  recipient: (orderId: string, credentialId: string) => `/credentials/${orderId}/${credentialId}/recipient`,
  ciphertext: (orderId: string, credentialId: string) => `/credentials/${orderId}/${credentialId}`,
} as const;
export const AGE_HEADER = "age-encryption.org/v1\n";
