import { createHash } from "node:crypto";
import { env } from "../env";
import type { PlatformSecretStore } from "../platform/secret-store";

export type IdpAdminClientConfig = Readonly<{
  baseUrl: string;
  /** Opaque revocable service principal bearer (ma_hono admin_service_principals). */
  provisionToken: string;
  tenantSlug: string;
}>;

export type IdpUser = Readonly<{
  id: string;
  email: string;
  displayName: string;
  status: string;
}>;

export type IdpEmailDelivery = "sent" | "suppressed" | "failed";

export type EnsureUserResult = Readonly<{
  user: IdpUser;
  /** true = 本次新建（activationUrl 仅此时返回）；false = 幂等复用既有用户。 */
  created: boolean;
  /** 一次性激活链接：仅新建用户返回；复用既有用户恒为 null（不重复签发）。 */
  activationUrl: string | null;
  /** 邀请邮件投递结果；未请求邮件或 IdP 不支持该字段时为空。 */
  emailDelivery?: IdpEmailDelivery;
}>;

export class IdpAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "IdpAdminError";
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
const IDP_ADMIN_TIMEOUT_MS = 30_000;

const normalizeEmail = (email: string) => email.trim().toLowerCase();

async function readJsonOrNull(res: Response, signal?: AbortSignal): Promise<unknown> {
  try {
    return await res.json();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function asUser(value: unknown): IdpUser | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.email !== "string") return null;
  return {
    id: row.id,
    email: row.email,
    displayName: typeof row.display_name === "string" ? row.display_name : "",
    status: typeof row.status === "string" ? row.status : "unknown",
  };
}

/**
 * ma_hono admin API 客户端：使用可吊销 service principal bearer
 *（scopes: tenant.read / user.read / user.provision），不调用 /admin/login，
 * 不缓存人类 admin session，不读取人类 admin 密码。
 *
 * 仅调用租户读取及用户开通、查询、重签发、带凭证的开通撤销。
 * 成员邀请可请求 IdP 发送邀请邮件；邮件能力关闭、限流或投递失败时，
 * admin API 仍返回一次性 activation_url，由邀请方复制转交。该 URL 不写入日志或埋点。
 */
export class HttpIdpAdminClient {
  private tenantId: string | null = null;

  constructor(
    private readonly config: IdpAdminClientConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async invitationMailAvailable(): Promise<boolean> {
    const slug = encodeURIComponent(this.config.tenantSlug);
    const response = await this.fetchImpl(`${this.config.baseUrl}/t/${slug}/email/invitation/availability`, {
      signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store",
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null && "available" in body && body.available === true;
  }

  private async admin(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${this.config.provisionToken}`);
    if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return this.fetchImpl(`${this.config.baseUrl}${path}`, {
      ...init,
      headers,
    });
  }

  private async resolveTenantId(signal?: AbortSignal): Promise<string> {
    if (this.tenantId) return this.tenantId;
    const res = await this.admin("/admin/tenants", { signal });
    const body = await res.json().catch(() => null) as
      | { tenants?: Array<{ id?: unknown; slug?: unknown }> }
      | null;
    if (!res.ok || !Array.isArray(body?.tenants)) {
      throw new IdpAdminError("idp-admin-tenant-list-failed", `IdP 租户列表不可用（${res.status}）`, res.status);
    }
    const tenant = body.tenants.find((t) => t.slug === this.config.tenantSlug);
    if (!tenant || typeof tenant.id !== "string") {
      throw new IdpAdminError("idp-admin-tenant-missing", `IdP 租户 ${this.config.tenantSlug} 不存在`);
    }
    this.tenantId = tenant.id;
    return tenant.id;
  }

  /** 只读连通性探测：GET /admin/tenants + 租户解析，验证 token 与 tenant.read 可用。 */
  async probe(): Promise<string> {
    return this.resolveTenantId();
  }

  async findUserByEmail(email: string, signal?: AbortSignal): Promise<IdpUser | null> {
    const timeout = AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS);
    return this.findUser(email, signal ? AbortSignal.any([timeout, signal]) : timeout);
  }

  private async findUser(email: string, signal?: AbortSignal): Promise<IdpUser | null> {
    const tenantId = await this.resolveTenantId(signal);
    const res = await this.admin(`/admin/tenants/${tenantId}/users`, { signal });
    const body = res.ok ? await readJsonOrNull(res, signal) as { users?: unknown[] } | null : null;
    if (!Array.isArray(body?.users)) {
      throw new IdpAdminError("idp-admin-user-list-failed", `IdP 用户列表不可用（${res.status}）`, res.status);
    }
    const wanted = normalizeEmail(email);
    for (const raw of body.users) {
      const user = asUser(raw);
      if (user && normalizeEmail(user.email) === wanted) return user;
    }
    return null;
  }

  async ensureUser(input: { email: string; displayName: string; cancellationToken?: string; sendInvitation?: boolean; signal?: AbortSignal }): Promise<EnsureUserResult> {
    // 只有携带凭证的请求才能在响应丢失后安全撤销。
    const timeout = input.cancellationToken ? AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS) : undefined;
    const signal = timeout && input.signal ? AbortSignal.any([timeout, input.signal]) : timeout ?? input.signal;
    const tenantId = await this.resolveTenantId(signal);
    // test-kit 开通（cancellationToken 仅存在于该链路）走专用开户入口：
    // 服务端据路径显式写固定测试标记——普通入口永不打标（dot 复核终版）。
    const path = input.cancellationToken
      ? `/admin/tenants/${tenantId}/users/test-provision`
      : `/admin/tenants/${tenantId}/users`;
    const postUser = async (sendInvitation: boolean) => this.admin(path, {
      method: "POST",
      signal,
      body: JSON.stringify({
        email: input.email.trim(),
        display_name: input.displayName.trim(),
        cancellation_token_hash: input.cancellationToken
          ? createHash("sha256").update(input.cancellationToken).digest("base64url")
          : undefined,
        ...(sendInvitation ? { send_invitation: true } : {}),
      }),
    });
    // test-provision 专用入口没有邮件通道；普通成员邀请先请 IdP 尝试邮件投递。
    // 邮件关闭、租户未启用、限流或旧 IdP 拒绝服务主体发信时都发生在建号前，
    // 因此可安全改用人工复制链接通道，不会制造半开通账号。
    const wantEmail = input.sendInvitation === true && !input.cancellationToken;
    let res = await postUser(wantEmail);
    const readBody = async () => await res.json().catch(() => null) as
      | { user?: unknown; activation_url?: unknown; error?: unknown; cancellable?: unknown; email_delivery?: unknown }
      | null;
    let body = await readBody();
    if (wantEmail && emailDeliveryUnavailable(res, body)) {
      res = await postUser(false);
      body = await readBody();
    }
    if (res.status === 409) {
      const existing = await this.findUser(input.email, signal);
      if (!existing) {
        throw new IdpAdminError("idp-admin-user-conflict-unresolved", "IdP 报邮箱冲突但按邮箱查无此人");
      }
      return { user: existing, created: false, activationUrl: null };
    }
    if (!res.ok) {
      throw new IdpAdminError(
        "idp-admin-provision-failed",
        `IdP 建用户失败（${res.status}${body && typeof body.error === "string" ? `: ${body.error}` : ""}）`,
        res.status,
      );
    }
    const user = asUser(body?.user);
    if (!user) throw new IdpAdminError("idp-admin-user-malformed", "IdP 返回的用户对象不完整");
    if (input.cancellationToken && body?.cancellable !== true) {
      throw new IdpAdminError("idp-admin-cancellation-unavailable", "IdP 未确认开通撤销凭证");
    }
    return {
      user,
      created: true,
      activationUrl: typeof body?.activation_url === "string" ? body.activation_url : null,
      ...(asEmailDelivery(body?.email_delivery) ? { emailDelivery: asEmailDelivery(body?.email_delivery) } : {}),
    };
  }

  /** Exact provenance endpoint for expiry jobs; never uses the generic user writer. */
  async testKitExpiry(userId: string, write = false): Promise<boolean> {
    const signal = AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS);
    const tenant = await this.resolveTenantId(signal);
    const res = await this.admin(`/admin/tenants/${encodeURIComponent(tenant)}/users/${encodeURIComponent(userId)}/test-kit-expiry`,
      {method: write ? "POST" : "GET", signal, redirect:"error"});
    if (!res.ok) throw new Error("idp_test_kit_expiry_unavailable");
    const body = await readJsonOrNull(res, signal) as {eligible?: unknown; disabled?: unknown} | null;
    const value = write ? body?.disabled : body?.eligible;
    if (typeof value !== "boolean") throw new Error("idp_test_kit_expiry_invalid");
    return value;
  }

  /**
   * 禁用用户：先 user.read 列表按 id 核对——已 disabled 幂等成功（无需写权）；
   * active/provisioned 才 PATCH {status:"disabled"}。refresh 路径查账号状态，
   * 禁用后立即拒绝；已签发 access token 最长存活一个 TTL（1h）后自然过期。
   * PATCH 404 user_not_found 幂等视为已不存在（核对与写入之间的删除竞态）。
   * 其他失败抛错——purge 链据此判失败并重试，不静默放过仍然可登录的主体。
   */
  async disableUser(userId: string): Promise<void> {
    const signal = AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS);
    const tenantId = await this.resolveTenantId(signal);
    // 先用已有的 user.read 按 id 精确核对（老板裁决：production provision 主体不授予
    // user.write——它无租户与用户范围，等于能停用任意租户任意用户）。
    // 同租户同 id 且已是 disabled → 幂等成功，不发 PATCH、不需要写权；
    // 查不到、查询失败、状态不明一律拒绝——purge 链 fail closed，不前进。
    const listRes = await this.admin(`/admin/tenants/${tenantId}/users`, { signal });
    const listBody = await listRes.json().catch(() => null) as { users?: unknown[] } | null;
    if (!listRes.ok || !Array.isArray(listBody?.users)) {
      throw new IdpAdminError(
        "idp-admin-disable-precheck-failed",
        `IdP 禁用前核对失败：用户列表不可用（${listRes.status}）——不按已禁用处理`,
        listRes.status,
      );
    }
    const existing = listBody.users.map(asUser).find((u) => u !== null && u.id === userId);
    if (!existing) {
      throw new IdpAdminError(
        "idp-admin-disable-precheck-failed",
        `IdP 禁用前核对失败：同租户按 id 查不到 ${userId}——不按已禁用处理`,
      );
    }
    if (existing.status === "disabled") return;
    if (existing.status !== "active" && existing.status !== "provisioned") {
      throw new IdpAdminError(
        "idp-admin-disable-precheck-failed",
        `IdP 禁用前核对失败：用户 ${userId} 状态不明（${existing.status}）——不按已禁用处理`,
      );
    }
    const res = await this.admin(`/admin/tenants/${tenantId}/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      signal,
      body: JSON.stringify({ status: "disabled" }),
    });
    if (res.status === 404) {
      // 只把明确的 user_not_found 视作「已不存在、无物可禁」；租户级 404（tenant_not_found）
      // 或无法解析的 404 说明路由/租户解析出错，禁用其实没生效——必须抛错而不是吞掉。
      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      if (body?.error === "user_not_found") return;
      throw new IdpAdminError(
        "idp-admin-disable-failed",
        `IdP 禁用用户返回非预期 404（${typeof body?.error === "string" ? body.error : "无错误码"}）——不按已禁用处理`,
        res.status,
      );
    }
    if (!res.ok) {
      throw new IdpAdminError(
        "idp-admin-disable-failed",
        `IdP 禁用用户失败（${res.status}）——若为 403，服务主体缺 user.write scope，需管理员授权后重试`,
        res.status,
      );
    }
  }

  async cancelProvision(cancellationToken: string, expected?: { id: string; email: string }): Promise<void | "disabled"> {
    const signal = AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS);
    const tenantId = await this.resolveTenantId(signal);
    const res = await this.admin(`/admin/tenants/${tenantId}/users/cancel-provision`, {
      method: "POST",
      signal,
      body: JSON.stringify({ cancellation_token: cancellationToken }),
    });
    if (res.status === 204) return;
    if (res.status === 409 && expected) {
      const body = await readJsonOrNull(res, signal) as { error?: unknown } | null;
      if (body?.error === "invalid_state") {
        const user = await this.findUserByEmail(expected.email);
        if (user?.id === expected.id && user.status === "disabled") return "disabled";
      }
    }
    throw new IdpAdminError("idp-admin-cancellation-failed", `IdP 无法撤销未激活开通（${res.status}）`, res.status);
  }

  /** 按 user id 撤销未激活开通；409 invalid_state 表示已激活/不可按邀请撤销。 */
  async cancelProvisionedUser(userId: string): Promise<"cancelled" | "not_provisioned"> {
    const signal = AbortSignal.timeout(IDP_ADMIN_TIMEOUT_MS);
    const tenantId = await this.resolveTenantId(signal);
    const res = await this.admin(`/admin/tenants/${tenantId}/users/cancel-provision`, {
      method: "POST",
      signal,
      body: JSON.stringify({ user_id: userId }),
    });
    if (res.status === 204) return "cancelled";
    if (res.status === 409) return "not_provisioned";
    throw new IdpAdminError("idp-admin-cancellation-failed", `IdP 无法撤销未激活开通（${res.status}）`, res.status);
  }

  /**
   * 重签发激活链接（POST .../users/:userId/reissue-activation）：仅 provisioned
   * 用户可用；IdP 作废旧未消耗 token 并签发新 24h token，一次性返回
   * activation_url。404=用户不存在，409=已激活/已停用（调用方各自映射）。
   */
  async reissueActivation(userId: string, options: { sendInvitation?: boolean; requireEmail?: boolean } = {}): Promise<{ user: IdpUser; activationUrl: string | null; emailDelivery?: IdpEmailDelivery }> {
    const tenantId = await this.resolveTenantId();
    const postReissue = async (sendInvitation: boolean) => this.admin(
      `/admin/tenants/${tenantId}/users/${encodeURIComponent(userId)}/reissue-activation`,
      {
        method: "POST",
        ...(sendInvitation ? { body: JSON.stringify({ send_invitation: true, ...(options.requireEmail ? { require_email: true } : {}) }) } : {}),
      },
    );
    let res = await postReissue(options.sendInvitation === true);
    const readBody = async () => await res.json().catch(() => null) as
      | { user?: unknown; activation_url?: unknown; error?: unknown; email_delivery?: unknown }
      | null;
    let body = await readBody();
    if (options.requireEmail && emailDeliveryUnavailable(res, body)) {
      throw new IdpAdminError("idp-admin-mail-unavailable", "Invitation email unavailable", res.status);
    }
    if (options.sendInvitation === true && emailDeliveryUnavailable(res, body)) {
      res = await postReissue(false);
      body = await readBody();
    }
    if (res.status === 404) {
      throw new IdpAdminError("idp-admin-user-not-found", `IdP 查无用户 ${userId}`, res.status);
    }
    if (res.status === 409) {
      throw new IdpAdminError("idp-admin-user-not-provisioned", `用户 ${userId} 已激活或已停用，不可重签发激活链接`, res.status);
    }
    if (!res.ok) {
      throw new IdpAdminError(
        "idp-admin-reissue-failed",
        `IdP 重签发激活链接失败（${res.status}${body && typeof body.error === "string" ? `: ${body.error}` : ""}）`,
        res.status,
      );
    }
    const user = asUser(body?.user);
    if (!user) throw new IdpAdminError("idp-admin-user-malformed", "IdP 返回的用户对象不完整");
    return {
      user,
      activationUrl: typeof body?.activation_url === "string" ? body.activation_url : null,
      ...(asEmailDelivery(body?.email_delivery) ? { emailDelivery: asEmailDelivery(body?.email_delivery) } : {}),
    };
  }
}

function asEmailDelivery(value: unknown): IdpEmailDelivery | undefined {
  return value === "sent" || value === "suppressed" || value === "failed" ? value : undefined;
}

function emailDeliveryUnavailable(
  res: Response,
  body: { error?: unknown } | null,
): boolean {
  return (res.status === 409 && body?.error === "email_delivery_disabled")
    || (res.status === 429 && body?.error === "email_rate_limited")
    || (res.status === 403 && body?.error === "forbidden");
}

export const IDP_PROVISION_TOKEN_SECRET_NAME = "idp_provision_token";

export type ResolvedProvisionToken = Readonly<{
  token: string;
  /** store = 密封密钥仓（轮换后的现行值）；env = IDP_PROVISION_TOKEN 兜底/初始装配。 */
  source: "store" | "env";
}>;

/**
 * 每次调用解析一次有效 provision token：
 * 1. _system.platform_secret:idp_provision_token 存在 → 解封即现行值（轮换结果）。
 * 2. 无密封行 → 回退环境变量 IDP_PROVISION_TOKEN（bootstrap / 应急兜底）。
 * 3. 两者皆无 → null（调用方 fail closed）。
 *
 * 密封行存在但解封失败（密钥错配/密文损坏）时向上抛错，不静默回退 env，
 * 避免已被轮换顶替的旧值复活。密封行中已被 IdP 吊销的 token 同样不回退：
 * IdP 返回 403 即由正常错误路径暴露，运营须再次轮换。
 */
export type ProvisionTokenSource = () => Promise<ResolvedProvisionToken | null>;

export function createProvisionTokenSource(input: {
  secretStore: Pick<PlatformSecretStore, "get"> | null;
  envToken?: string;
}): ProvisionTokenSource {
  return async () => {
    if (input.secretStore) {
      const stored = await input.secretStore.get(IDP_PROVISION_TOKEN_SECRET_NAME);
      if (stored) return { token: stored.value, source: "store" };
    }
    if (input.envToken) return { token: input.envToken, source: "env" };
    return null;
  };
}

/** 懒装配的 IdP admin 客户端来源：每次调用按现行 token 新建，轮换即刻生效。 */
export type IdpAdminClientSource = () => Promise<HttpIdpAdminClient | null>;

export function createIdpProvisionCancellation(source: IdpAdminClientSource) {
  return async (cancellationToken: string, expected?: { id: string; email: string }): Promise<void | "disabled"> => {
    const idp = await source();
    if (!idp) throw new IdpAdminError("idp-admin-not-configured", "IdP provision token 未配置");
    return idp.cancelProvision(cancellationToken, expected);
  };
}

/** 由客户端来源装配禁用器；token 缺失时抛错（调用方 purge 链 fail closed）。 */
export function createIdpDisableUser(source: IdpAdminClientSource) {
  return async (userId: string): Promise<void> => {
    const idp = await source();
    if (!idp) throw new IdpAdminError("idp-admin-not-configured", "IdP provision token 未配置");
    await idp.disableUser(userId);
  };
}

export function createIdpAdminClientSource(input: {
  tokenSource: ProvisionTokenSource;
  baseUrl?: string;
  tenantSlug?: string;
  fetchImpl?: FetchLike;
}): IdpAdminClientSource {
  return async () => {
    const resolved = await input.tokenSource();
    if (!resolved) return null;
    const baseUrl = input.baseUrl ?? env.IDP_ADMIN_BASE_URL ?? new URL(env.OIDC_ISSUER).origin;
    const tenantSlug = input.tenantSlug ?? env.IDP_ADMIN_TENANT
      ?? env.OIDC_ISSUER.replace(/\/+$/, "").split("/").pop()
      ?? "ck";
    return new HttpIdpAdminClient({
      baseUrl: baseUrl.replace(/\/+$/, ""),
      provisionToken: resolved.token,
      tenantSlug,
    }, input.fetchImpl);
  };
}

/** 由环境装配 token 源 + 客户端来源；token 缺失时解析为 null，invite 服务据此 fail closed。 */
export function createIdpAdminClientFromEnv(input: {
  secretStore?: Pick<PlatformSecretStore, "get"> | null;
} = {}): IdpAdminClientSource {
  return createIdpAdminClientSource({
    tokenSource: createProvisionTokenSource({
      secretStore: input.secretStore ?? null,
      envToken: env.IDP_PROVISION_TOKEN,
    }),
  });
}
