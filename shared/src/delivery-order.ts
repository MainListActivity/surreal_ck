import { z } from "zod";

export const PRIVATE_CLOUD_PLANS = ["pc_license_usd", "pc_license_eur", "pc_license_cny"] as const;
export const privateCloudPlan = z.enum(PRIVATE_CLOUD_PLANS);
export const paddleTransactionId = z.string().regex(/^txn_[a-z0-9]{26}$/u);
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

export const cloudProvider = z.enum(["aws", "gcp", "azure", "aliyun"]);
export const cloudRegions = {
  aws: [{ id: "us-east-1", label: "美国东部" }, { id: "eu-central-1", label: "法兰克福" }, { id: "ap-east-1", label: "香港" }],
  gcp: [{ id: "us-central1", label: "美国中部" }, { id: "europe-west3", label: "法兰克福" }, { id: "asia-east2", label: "香港" }],
  azure: [{ id: "eastus", label: "美国东部" }, { id: "germanywestcentral", label: "法兰克福" }, { id: "eastasia", label: "香港" }],
  aliyun: [{ id: "cn-hangzhou", label: "杭州" }, { id: "cn-hongkong", label: "香港" }],
} satisfies Record<z.infer<typeof cloudProvider>, readonly { id: string; label: string }[]>;

export const cloudSizes = {
  S: { vcpu: 4, ramGb: 8, diskGb: 100, budgetUsd: [100, 300] },
  M: { vcpu: 8, ramGb: 16, diskGb: 200, budgetUsd: [200, 600] },
  L: { vcpu: 16, ramGb: 32, diskGb: 500, budgetUsd: [400, 1200] },
} as const;

export function isMainlandRegion(region: string): boolean {
  return region.startsWith("cn-") && region !== "cn-hongkong";
}

const domainName = z.string().max(253).toLowerCase()
  .regex(/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])$/u);

export const deliveryCloud = z.strictObject({
  provider: cloudProvider,
  region: z.string(),
  size: z.enum(["S", "M", "L"]),
  domain: domainName.optional(),
  icpFiled: z.literal(true).optional(),
}).refine(({ provider, region, domain, icpFiled }) =>
  cloudRegions[provider].some((entry) => entry.id === region)
    && (isMainlandRegion(region) ? Boolean(domain && icpFiled) : icpFiled === undefined),
);

export const resourceKind = z.enum(["network", "firewall", "ssh_key", "server", "public_ip", "disk", "bucket"]);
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
});
export type DeliveryPlan = z.infer<typeof deliveryPlan>;

export const deliveryResource = z.strictObject({
  kind: resourceKind,
  id: z.string().regex(/^[a-zA-Z\d][a-zA-Z\d_./:-]{0,511}$/u),
});

export const deliveryFailureCode = z.enum([
  "adapter_unavailable", "adapter_failed", "credentials_unavailable", "credentials_invalid",
  "root_credential", "permission_mismatch", "quota_insufficient", "region_unavailable",
]);
export const checkpointResult = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), plan: deliveryPlan }),
  z.strictObject({ kind: z.literal("failed"), code: deliveryFailureCode }),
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
  canRecover: boolean;
};

export type DeliveryUploadTicket = { url: string; token: string };
