import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { selfHostedAdmin } from "@surreal-ck/shared/self-host-license";
import { z } from "zod";
import { identityHandoff, type IdentityDeactivationPlan, type IdentityProvisioningAdapter, type IdentityProvisioningInput } from "./identity";
import { fileMissing, orderDirectory, privatePath } from "./order";
import { publishPrivateFile, readPrivateFile, syncPrivateDirectory } from "./private-state";
import { DeliveryError } from "./ssh";

const credential = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const activationToken = z.string().regex(/^[a-f0-9]{64}$/u);
const domain = z.string().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);

const administratorInput = selfHostedAdmin.omit({ subject: true }).extend({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
});
const handoffRecord = z.strictObject({
  version: z.literal(1),
  orderId: z.string(),
  issuer: z.url(),
  clientId: z.string(),
  audience: z.string(),
  handoff: identityHandoff.extend({ clientSecret: credential, hookSecret: credential }),
});

const accessTokenCustomClaims = [
  { claim_name: "ns", source_type: "fixed", fixed_value: "main" },
  { claim_name: "db", source_type: "hook", hook_field: "db" },
  { claim_name: "ac", source_type: "hook", hook_field: "ac" },
  { claim_name: "can_create_workspace", source_type: "hook", hook_field: "can_create_workspace" },
  { claim_name: "RL", source_type: "fixed", fixed_value: '["Owner"]', value_type: "json" },
  { claim_name: "email", source_type: "user_field", user_field: "email" },
] as const;

const checkpoints = ["tenant", "client", "administrator"] as const;
type Fetch = (url: URL, init: RequestInit) => Promise<Response>;
type Step = "读取租户" | "开通租户" | "注册客户端" | "开通首个管理员";

async function hasPrivateFile(path: string): Promise<boolean> {
  try {
    await privatePath(path, "file");
    return true;
  } catch (error) {
    if (fileMissing(error)) return false;
    throw error;
  }
}

export function httpsOrigin(value: string): string {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new DeliveryError("交付服务地址须为 HTTPS origin。");
  }
  return url.origin;
}

function tenantSlugForOrder(orderId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(orderId)) throw new DeliveryError("订单 ID 格式无效。");
  return `byoc-${createHash("sha256").update(orderId).digest("hex").slice(0, 40)}`;
}

export function maHonoIdentityMetadata(orderId: string, appDomain: string, adminOrigin: string) {
  if (!domain.safeParse(appDomain).success) throw new DeliveryError("客户应用域名格式无效。");
  const tenantSlug = tenantSlugForOrder(orderId);
  return {
    tenantSlug,
    issuer: `${httpsOrigin(adminOrigin)}/t/${tenantSlug}`,
    clientId: `${tenantSlug}-web`,
    audience: `https://${appDomain}`,
  };
}

export async function readOrderAdministrator(path: string, orderId: string): Promise<z.infer<typeof administratorInput>> {
  try {
    const { administrator } = z.strictObject({
      orderId: z.literal(orderId),
      administrator: administratorInput,
    }).parse(JSON.parse(await readPrivateFile(path)));
    return administrator;
  } catch {
    throw new DeliveryError("首个管理员文件的权限、订单或字段无效。");
  }
}

type IdentityOptions = {
  stateDir: string;
  adminOrigin: string;
  adminToken: string;
  provisioning?: {
    administrator: z.input<typeof administratorInput>;
    authorize: (input: IdentityProvisioningInput) => Promise<boolean>;
  };
  fetcher?: Fetch;
  signal?: AbortSignal;
};

export function maHonoIdentityProvisioning(options: IdentityOptions):
  IdentityProvisioningAdapter & Required<Pick<IdentityProvisioningAdapter, "planDeactivation">> {
  const origin = httpsOrigin(options.adminOrigin);
  if (!/^[A-Za-z0-9_-]{32,512}$/u.test(options.adminToken)) throw new DeliveryError("ma_hono 管理凭据格式无效。");

  async function request(step: Step, path: string, body?: object): Promise<Response> {
    const timeout = AbortSignal.timeout(10_000);
    try {
      return await (options.fetcher ?? fetch)(new URL(`/admin/self-host-deliveries/${path}`, origin), {
        method: step === "读取租户" ? "GET" : "PUT",
        headers: { authorization: `Bearer ${options.adminToken}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch {
      throw new DeliveryError(`ma_hono ${step}失败，请重试。`);
    }
  }

  async function decode<T>(step: Step, response: Response, schema: z.ZodType<T>): Promise<T> {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new DeliveryError(`ma_hono ${step}失败（HTTP ${response.status}）。`);
    }
    const { data } = schema.safeParse(await response.json().catch(() => undefined));
    if (data === undefined) throw new DeliveryError(`ma_hono ${step}响应与本订单不一致。`);
    return data;
  }

  function tenantResponse(tenantSlug: string) {
    return z.object({
      id: z.literal(tenantSlug),
      slug: z.literal(tenantSlug),
      issuer: z.literal(`${origin}/t/${tenantSlug}`),
      status: z.enum(["active", "disabled"]),
    });
  }

  async function planDeactivation({ orderId }: { orderId: string }): Promise<IdentityDeactivationPlan> {
    const tenantSlug = tenantSlugForOrder(orderId);
    const issuer = `${origin}/t/${tenantSlug}`;
    const response = await request("读取租户", tenantSlug);
    if (response.status === 404) {
      const body = z.object({ error: z.literal("delivery_not_found") }).safeParse(await response.json().catch(() => undefined));
      if (body.success) return { tenantSlug, issuer, status: "not-found" };
    }
    const tenant = await decode("读取租户", response, tenantResponse(tenantSlug));
    return {
      tenantSlug,
      tenantId: tenant.id,
      issuer,
      status: tenant.status === "active" ? "would-disable" : "already-disabled",
    };
  }

  return {
    async resolve(input) {
      const { provisioning } = options;
      const { tenantSlug, issuer, clientId, audience } = maHonoIdentityMetadata(input.orderId, input.appDomain, origin);
      if (input.issuer !== issuer || input.clientId !== clientId || input.audience !== audience) {
        throw new DeliveryError("签名发布清单的 IdP 配置与本订单不匹配。");
      }
      const { data: administrator } = administratorInput.safeParse(provisioning?.administrator);
      if (!provisioning || !administrator) throw new DeliveryError("缺少 IdP 开通所需的首个管理员或订单授权。");

      const authorize = async () => {
        try {
          if (await provisioning.authorize(input)) return;
        } catch {
          // 控制面错误可能携带请求上下文，只抛出固定说明。
        }
        throw new DeliveryError("订单无有效的已付款交付租约，无法开通 IdP。");
      };
      await authorize();

      try {
        const directory = orderDirectory(options.stateDir, input.orderId);
        const base = resolve(options.stateDir);
        await mkdir(base, { recursive: true, mode: 0o700 });
        await privatePath(base, "directory");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await privatePath(directory, "directory");

        const path = join(directory, "ma-hono-identity.json");
        const checkpointPath = (name: typeof checkpoints[number]) => join(directory, `ma-hono-${name}.done`);
        if (!await hasPrivateFile(path)) {
          const existingMarkers = await Promise.all(checkpoints.map(name => hasPrivateFile(checkpointPath(name))));
          if (existingMarkers.some(Boolean) && !await hasPrivateFile(path)) {
            throw new DeliveryError("本单已有 IdP 检查点，请恢复原交接文件后重试。");
          }
          const activation = new URL("/activate-account", origin);
          activation.searchParams.set("token", randomBytes(32).toString("hex"));
          const record: z.infer<typeof handoffRecord> = {
            version: 1,
            orderId: input.orderId,
            issuer,
            clientId,
            audience,
            handoff: {
              administrator: { subject: `${tenantSlug}-admin`, ...administrator },
              clientSecret: randomBytes(32).toString("base64url"),
              hookSecret: randomBytes(32).toString("base64url"),
              activationUrl: activation.toString(),
            },
          };
          await publishPrivateFile(path, JSON.stringify(record)).catch((publishError: unknown) => {
            if (!(publishError instanceof Error && "code" in publishError && publishError.code === "EEXIST")) throw publishError;
          });
        }

        const record = handoffRecord.parse(JSON.parse(await readPrivateFile(path)));
        const { handoff } = record;
        const savedAdmin = handoff.administrator;
        const token = activationToken.parse(new URL(handoff.activationUrl).searchParams.get("token"));
        if (record.orderId !== input.orderId || record.issuer !== issuer || record.clientId !== clientId || record.audience !== audience
          || savedAdmin.subject !== `${tenantSlug}-admin` || savedAdmin.email !== administrator.email
          || savedAdmin.name !== administrator.name || savedAdmin.slug !== administrator.slug
          || handoff.activationUrl !== `${origin}/activate-account?token=${token}`) {
          throw new DeliveryError("IdP 检查点与订单配置不一致。");
        }
        // 文件和目录项都须在第一次远端写入前落盘。
        await syncPrivateDirectory(base);
        await syncPrivateDirectory(directory);

        const checkpoint = async (name: typeof checkpoints[number], run: () => Promise<void>) => {
          const mark = checkpointPath(name);
          if (await hasPrivateFile(mark)) return;
          await authorize();
          await run();
          await writeFile(mark, "", { flag: "wx", mode: 0o600 }).catch(async (error: unknown) => {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
            await privatePath(mark, "file");
          });
          await syncPrivateDirectory(directory);
        };

        await checkpoint("tenant", async () => {
          const response = await decode("开通租户", await request("开通租户", tenantSlug), tenantResponse(tenantSlug));
          if (response.status !== "active") throw new DeliveryError("本订单 IdP 租户已停用。");
        });
        await checkpoint("client", async () => {
          await decode("注册客户端", await request("注册客户端", `${tenantSlug}/client`, {
            app_domain: input.appDomain,
            client_id: clientId,
            client_secret: handoff.clientSecret,
            claim_hook_auth_header_value: `Bearer ${handoff.hookSecret}`,
            access_token_custom_claims: accessTokenCustomClaims,
          }), z.object({ client_id: z.literal(clientId) }));
        });
        await checkpoint("administrator", async () => {
          await decode("开通首个管理员", await request("开通首个管理员", `${tenantSlug}/administrator`, {
            email: savedAdmin.email,
            display_name: savedAdmin.name,
            client_secret: handoff.clientSecret,
            activation_token: token,
          }), z.object({ subject: z.literal(savedAdmin.subject), activation_url: z.literal(handoff.activationUrl) }));
        });
        const status = await planDeactivation({ orderId: input.orderId });
        if (status.status !== "would-disable") throw new DeliveryError("本订单 IdP 租户不可用。");
        return handoff;
      } catch (error) {
        if (error instanceof DeliveryError) throw error;
        throw new DeliveryError("无法读取或保存受限 IdP 交接文件与检查点。");
      }
    },
    planDeactivation,
  };
}
