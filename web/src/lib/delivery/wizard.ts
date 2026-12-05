import {
  cloudSizes, DELIVERY_ORDER_API, type DeliveryOrderView, type DeliveryPlan, type DeliveryUploadTicket,
} from "@surreal-ck/shared/delivery-order";
import type { MaintenanceWindow } from "@surreal-ck/shared/delivery-upgrade";
import type { PullAgentRegistration } from "@surreal-ck/shared/delivery-pull-agent";
export { DeliveryUploadError, encryptCredential, submitCredential } from "@surreal-ck/shared/delivery-credential-upload";
import { authFetch as defaultAuthFetch } from "../api";

export type Provider = NonNullable<DeliveryOrderView["cloud"]>["provider"];
export type Cloud = NonNullable<DeliveryOrderView["cloud"]>;
export { providerGuides } from "@surreal-ck/shared/delivery-cloud-authorization";

export function estimateMonthlyUsd(size: Cloud["size"]): string {
  const [low, high] = cloudSizes[size].budgetUsd;
  return `约 $${low}–$${high} / 月（以云账单为准）`;
}

export const preflightWarningLabels: Record<NonNullable<DeliveryPlan["warnings"]>[number], string> = {
  hetzner_project_token: "Hetzner 的读写 token 覆盖整个项目，无法按资源或操作收窄。请确认这是本单专用项目，并在交付后撤销 token 和 S3 凭证。",
  hetzner_quota_manual: "请在 Hetzner 控制台核对服务器、固定 IPv4 和对象存储配额，并确认 token 具有 Read & Write 权限。预检已核验读取权限和规格可用性。",
  digitalocean_scope_manual: "预检已比对控制台作用域清单并核验读取权限。请确认控制台中写入权限与本单清单一致。",
  digitalocean_spaces_team: "创建 Space 需要团队级 Full Access 密钥。请在交付或回滚后撤销本单 token 和 Spaces 密钥。",
};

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
    bookUpgrade: (id: string, input: { id: string; manifest: string; window: MaintenanceWindow }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/book`, "POST", input),
    confirmUpgrade: (id: string, input: { id: string; window: MaintenanceWindow }) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/confirm`, "POST", input),
    configurePullAgent: (id: string, registration?: PullAgentRegistration) =>
      call<DeliveryOrderView>(authFetch, `${base(id)}/upgrade/agent`, registration ? "PUT" : "DELETE", registration),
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
  root_credential: "检测到主账号 / root 凭证，请按指引创建本单授权",
  permission_mismatch: "凭证权限与计划不符",
  quota_insufficient: "云账户配额不足",
  region_unavailable: "所选地域不可用",
};
