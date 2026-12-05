import {
  cloudSizes, DELIVERY_ORDER_API, type DeliveryOrderView, type DeliveryUploadTicket,
} from "@surreal-ck/shared/delivery-order";
export { DeliveryUploadError, encryptCredential, submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { authFetch as defaultAuthFetch } from "../api";

export type Provider = NonNullable<DeliveryOrderView["cloud"]>["provider"];
export type Cloud = NonNullable<DeliveryOrderView["cloud"]>;
type Field = { key: string; label: string; secret: boolean; multiline?: boolean };

/** 各云的最小授权指引与凭证字段。只授予计划所需权限，交付结束后客户自行撤销。 */
export const providerGuides: Record<Provider, { name: string; steps: string[]; fields: Field[] }> = {
  aws: {
    name: "AWS",
    steps: [
      "在 IAM 新建专用用户（不要使用 root 账户），附加 EC2、VPC 与 S3 的最小权限策略。",
      "为该用户创建访问密钥，交付完成后在 IAM 中删除。",
    ],
    fields: [
      { key: "access_key_id", label: "Access key ID", secret: false },
      { key: "secret_access_key", label: "Secret access key", secret: true },
    ],
  },
  gcp: {
    name: "Google Cloud",
    steps: [
      "新建专用服务账号，授予 Compute Admin 与 Storage Admin 角色（仅限目标项目）。",
      "为服务账号创建 JSON 密钥，交付完成后删除该密钥。",
    ],
    fields: [{ key: "service_account_json", label: "服务账号 JSON 密钥", secret: true, multiline: true }],
  },
  azure: {
    name: "Azure",
    steps: [
      "在 Entra ID 注册应用并创建客户端密码，在目标订阅的资源组上授予 Contributor 角色。",
      "交付完成后删除该客户端密码或应用注册。",
    ],
    fields: [
      { key: "tenant_id", label: "Tenant ID", secret: false },
      { key: "subscription_id", label: "Subscription ID", secret: false },
      { key: "client_id", label: "Client ID", secret: false },
      { key: "client_secret", label: "Client secret", secret: true },
    ],
  },
  aliyun: {
    name: "阿里云",
    steps: [
      "在 RAM 新建子用户（不要使用主账号 AccessKey），授予 ECS、VPC 与 OSS 的管理权限。",
      "创建 AccessKey，交付完成后在 RAM 中禁用并删除。",
    ],
    fields: [
      { key: "access_key_id", label: "AccessKey ID", secret: false },
      { key: "access_key_secret", label: "AccessKey Secret", secret: true },
    ],
  },
};

export function estimateMonthlyUsd(size: Cloud["size"]): string {
  const [low, high] = cloudSizes[size].budgetUsd;
  return `约 $${low}–$${high} / 月（云费用由您与云服务商直接结算，以预检计划为准）`;
}

export class DeliveryApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

type AuthFetch = (path: `/api/${string}`, init?: RequestInit) => Promise<Response>;

async function call<T>(authFetch: AuthFetch, path: `/api/${string}`, method: string, body?: unknown): Promise<T> {
  const response = await authFetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok) return response.json() as Promise<T>;
  const payload = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
  throw new DeliveryApiError(response.status, payload?.error?.code ?? "delivery-request-failed", payload?.error?.message ?? "交付订单请求失败，请稍后重试");
}

export function createDeliveryClient(authFetch: AuthFetch = defaultAuthFetch) {
  const base = (id: string) => `${DELIVERY_ORDER_API}/${encodeURIComponent(id)}` as `/api/${string}`;
  return {
    load: (id: string) => call<DeliveryOrderView>(authFetch, base(id), "GET"),
    claim: (id: string, country?: string) => call<DeliveryOrderView>(authFetch, `${base(id)}/claim`, "POST", { country }),
    configure: (id: string, cloud: Cloud) => call<DeliveryOrderView>(authFetch, `${base(id)}/cloud`, "PUT", { cloud }),
    issueUpload: (id: string) => call<DeliveryUploadTicket>(authFetch, `${base(id)}/upload`, "POST"),
    consent: (id: string, input: { planHash: string; termsVersion: string; termsHash: string }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/consent`, "POST", input),
    recover: (id: string, mode: "retry" | "rollback") => call<DeliveryOrderView>(authFetch, `${base(id)}/recover`, "POST", { mode }),
  };
}

export const stateLabels: Record<DeliveryOrderView["state"], string> = {
  paid: "已付款，待选择云环境",
  credentials_pending: "待提交云凭证",
  preflight_failed: "预检未通过",
  plan_ready: "开通计划待确认",
  consent_given: "已确认，等待开通",
  provisioning: "正在开通云资源",
  deploying: "正在部署",
  handover: "正在交接",
  completed: "交付完成",
  failed: "交付失败",
  rolling_back: "正在回滚",
  rolled_back: "已回滚",
};

export const failureLabels: Record<NonNullable<DeliveryOrderView["failure"]>, string> = {
  adapter_unavailable: "该云暂未开放自动开通",
  adapter_failed: "云接口调用失败",
  credentials_unavailable: "凭证已过期或已擦除，请重新提交",
  credentials_invalid: "凭证无效",
  root_credential: "检测到主账号 / root 凭证，请改用专用子账号",
  permission_mismatch: "凭证权限与计划不符",
  quota_insufficient: "云账户配额不足",
  region_unavailable: "所选地域不可用",
};
