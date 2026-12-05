import { afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudIdentity, type CloudIdentity } from "./cloud/identity";
import { paidDeliveryAuthorization } from "./delivery-authorization";
import { maHonoIdentityMetadata, maHonoIdentityProvisioning } from "./ma-hono-identity";

const orderId = `txn_${"a".repeat(26)}`;
const appDomain = "customer.example.test";
const adminOrigin = "https://idp.example.test";
const administrator = { slug: "example-client", email: "owner@example.test", name: "管理员" };
const metadata = maHonoIdentityMetadata(orderId, appDomain, adminOrigin);
const input = { orderId, appDomain, ...metadata };
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

type Failure = "before" | "after";
async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), "sck-idp-test-"));
  directories.push(stateDir);
  const adminToken = randomBytes(32).toString("base64url");
  const calls: string[] = [];
  const requests = new Map<string, Record<string, unknown>[]>();
  const failures = new Map<string, Failure>();
  let tenant: "active" | "disabled" | undefined;
  let client: Record<string, unknown> | undefined;
  let user: Record<string, unknown> | undefined;
  const creates = { tenant: 0, client: 0, administrator: 0 };

  const fetcher = async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(adminOrigin);
    expect(new Headers(init.headers).get("authorization") === `Bearer ${adminToken}`).toBe(true);
    expect(init.redirect).toBe("error");
    const path = url.pathname.replace(`/admin/self-host-deliveries/${metadata.tenantSlug}`, "");
    const step = init.method === "GET" ? "status" : path.slice(1) || "tenant";
    calls.push(step);
    const body: Record<string, unknown> = typeof init.body === "string" ? JSON.parse(init.body) : {};
    const history = requests.get(step) ?? [];
    history.push(body);
    requests.set(step, history);
    const fail = failures.get(step);
    failures.delete(step);

    const serverError = () => new Response(JSON.stringify({ echo: body, bearer: adminToken }), { status: 503 });
    const conflict = () => new Response(null, { status: 409 });
    if (fail === "before") return serverError();
    if (step === "status" && tenant === undefined) return Response.json({ error: "delivery_not_found" }, { status: 404 });
    if (step === "tenant" && tenant === undefined) {
      tenant = "active";
      creates.tenant++;
    }
    if (step === "tenant" || step === "status") {
      if (fail === "after") return serverError();
      return Response.json({ id: metadata.tenantSlug, slug: metadata.tenantSlug, issuer: metadata.issuer, status: tenant });
    }
    if (tenant !== "active") return conflict();
    if (step === "client") {
      if (client && JSON.stringify(client) !== JSON.stringify(body)) return conflict();
      if (!client) {
        client = body;
        creates.client++;
      }
      if (fail === "after") return serverError();
      return Response.json({ client_id: metadata.clientId });
    }
    if (step === "administrator") {
      if (!client || body.client_secret !== client.client_secret || (user && JSON.stringify(user) !== JSON.stringify(body))) return conflict();
      if (!user) {
        user = body;
        creates.administrator++;
      }
      if (fail === "after") return serverError();
      return Response.json({
        subject: `${metadata.tenantSlug}-admin`,
        activation_url: `${adminOrigin}/activate-account?token=${String(body.activation_token)}`,
      });
    }
    throw new Error("unexpected management API request");
  };
  const adapter = (authorize = async () => true) => maHonoIdentityProvisioning({
    stateDir, adminOrigin, adminToken, provisioning: { administrator, authorize }, fetcher,
  });
  return {
    adapter, stateDir, adminToken, calls, requests, creates, failures, fetcher,
    disable: () => { tenant = "disabled"; },
    file: join(stateDir, orderId, "ma-hono-identity.json"),
  };
}

const cloudLease = {
  orderId, stage: "deploying",
  cloud: { provider: "aws", domain: appDomain, region: "us-east-1", size: "S" },
  consent: { planHash: "a".repeat(64), at: "2026-12-05T00:00:00Z", termsVersion: "fixture", termsHash: "b".repeat(64) },
} satisfies Parameters<CloudIdentity>[1]["lease"];

test("常驻安装自动开通 IdP，使用当前部署租约逐步授权", async () => {
  const f = await fixture();
  const tokenPath = join(f.stateDir, "admin.token");
  await writeFile(tokenPath, f.adminToken + "\n", { mode: 0o600 });
  await writeFile(join(f.stateDir, "administrator.json"), JSON.stringify({ orderId, administrator }), { mode: 0o600 });
  const identity = await cloudIdentity(f.stateDir, {
    DEPLOYER_MA_HONO_ORIGIN: adminOrigin, DEPLOYER_MA_HONO_TOKEN_FILE: tokenPath,
  }, f.fetcher);
  let renewals = 0;
  let allowed = true;
  const adapter = identity(f.stateDir, {
    lease: cloudLease, renewLease: async () => { renewals++; return allowed; }, signal: new AbortController().signal,
  });
  const handoff = await adapter.resolve(input);
  expect(handoff.administrator).toEqual({ ...administrator, subject: `${metadata.tenantSlug}-admin` });
  expect(f.calls).toEqual(["tenant", "client", "administrator", "status"]);
  expect(renewals).toBe(4);

  allowed = false;
  await expect(adapter.resolve(input)).rejects.toThrow("订单无有效的已付款交付租约");
  expect(f.calls).toEqual(["tenant", "client", "administrator", "status"]);
});

test("没有配置 ma_hono 管理凭据时常驻安装仍读取原受限交接文件", async () => {
  const f = await fixture();
  const handoff = {
    administrator: { ...administrator, subject: "legacy-admin" },
    clientSecret: randomBytes(32).toString("base64url"),
    hookSecret: randomBytes(32).toString("base64url"),
    activationUrl: `${adminOrigin}/activate-account?token=${randomBytes(32).toString("hex")}`,
  };
  await writeFile(join(f.stateDir, "identity.json"), JSON.stringify({ orderId, issuer: metadata.issuer, handoff }), { mode: 0o600 });
  const identity = await cloudIdentity(f.stateDir, { DEPLOYER_MA_HONO_ORIGIN: adminOrigin }, f.fetcher);
  const adapter = identity(f.stateDir, {
    lease: cloudLease, renewLease: async () => { throw new Error("受限交接文件不额外续约"); }, signal: new AbortController().signal,
  });
  expect(await adapter.resolve(input)).toEqual(handoff);
  expect(f.calls).toEqual([]);
});

test("使用订单派生公开参数，重跑只查状态，不重复创建或改写密钥", async () => {
  const f = await fixture();
  expect(metadata.tenantSlug).toMatch(/^byoc-[a-f0-9]{40}$/u);
  expect(metadata.clientId).toBe(`${metadata.tenantSlug}-web`);
  expect(metadata.audience).toBe(`https://${appDomain}`);
  expect(maHonoIdentityMetadata(orderId, appDomain, adminOrigin)).toEqual(metadata);
  expect(maHonoIdentityMetadata("other-order", appDomain, adminOrigin).tenantSlug).not.toBe(metadata.tenantSlug);

  const handoff = await f.adapter().resolve(input);
  expect((await lstat(f.file)).mode & 0o777).toBe(0o600);
  expect((await lstat(join(f.stateDir, orderId))).mode & 0o777).toBe(0o700);
  expect(handoff.administrator).toEqual({ ...administrator, subject: `${metadata.tenantSlug}-admin` });
  expect(handoff.clientSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(handoff.hookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(handoff.hookSecret === handoff.clientSecret).toBe(false);

  const client = f.requests.get("client")?.[0];
  expect(client?.client_id).toBe(metadata.clientId);
  expect(client?.app_domain).toBe(appDomain);
  expect(client?.client_secret === handoff.clientSecret).toBe(true);
  expect(client?.claim_hook_auth_header_value === `Bearer ${handoff.hookSecret}`).toBe(true);
  expect(client?.access_token_custom_claims).toStrictEqual([
    { claim_name: "ns", source_type: "fixed", fixed_value: "main" },
    { claim_name: "db", source_type: "hook", hook_field: "db" },
    { claim_name: "ac", source_type: "hook", hook_field: "ac" },
    { claim_name: "can_create_workspace", source_type: "hook", hook_field: "can_create_workspace" },
    { claim_name: "RL", source_type: "fixed", fixed_value: '["Owner"]', value_type: "json" },
    { claim_name: "email", source_type: "user_field", user_field: "email" },
  ]);
  const file = await readFile(f.file, "utf8");
  expect(JSON.stringify(await f.adapter().resolve(input)) === JSON.stringify(handoff)).toBe(true);
  expect(await readFile(f.file, "utf8") === file).toBe(true);
  expect(f.calls).toEqual(["tenant", "client", "administrator", "status", "status"]);
  expect(f.creates).toEqual({ tenant: 1, client: 1, administrator: 1 });
});

test("请求已提交但响应丢失时，复用同一交接文件并跳过已确认的步骤", async () => {
  const f = await fixture();
  f.failures.set("client", "after");
  await expect(f.adapter().resolve(input)).rejects.toThrow("ma_hono 注册客户端失败（HTTP 503）");
  const file = await readFile(f.file, "utf8");

  f.failures.set("administrator", "after");
  await expect(f.adapter().resolve(input)).rejects.toThrow("ma_hono 开通首个管理员失败（HTTP 503）");
  expect(await readFile(f.file, "utf8") === file).toBe(true);
  const handoff = await f.adapter().resolve(input);
  expect(f.creates).toEqual({ tenant: 1, client: 1, administrator: 1 });
  expect(f.calls).toEqual(["tenant", "client", "client", "administrator", "administrator", "status"]);
  for (const request of f.requests.get("administrator") ?? []) {
    expect(request.activation_token === new URL(handoff.activationUrl).searchParams.get("token")).toBe(true);
  }
  expect((await readdir(join(f.stateDir, orderId))).sort()).toEqual([
    "ma-hono-administrator.done", "ma-hono-client.done", "ma-hono-identity.json", "ma-hono-tenant.done",
  ]);
});

test("两个进程共用订单目录时，只有一组密钥生效", async () => {
  const f = await fixture();
  const [first, second] = await Promise.all([f.adapter().resolve(input), f.adapter().resolve(input)]);
  expect(JSON.stringify(first) === JSON.stringify(second)).toBe(true);
  expect(f.creates).toEqual({ tenant: 1, client: 1, administrator: 1 });
});

test("远端错误即使回显凭据，异常和日志也只含步骤及状态码", async () => {
  const f = await fixture();
  f.failures.set("administrator", "before");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const failed = await f.adapter().resolve(input).catch((failure: unknown) => String(failure));
    expect(failed).toBe("Error: ma_hono 开通首个管理员失败（HTTP 503）。");
    const request = f.requests.get("administrator")?.[0];
    for (const secret of [f.adminToken, request?.activation_token, request?.client_secret, f.requests.get("client")?.[0]?.claim_hook_auth_header_value]) {
      if (typeof secret !== "string") throw new Error("missing test secret");
      expect(String(failed).includes(secret)).toBe(false);
    }
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    log.mockRestore();
  }
});

test("权限错误、签名绑定不符、退款和丢失的交接文件均阻止后续写入", async () => {
  const f = await fixture();
  await expect(f.adapter().resolve({ ...input, clientId: "foreign-client" })).rejects.toThrow("签名发布清单");
  await expect(f.adapter(async () => false).resolve(input)).rejects.toThrow("无有效的已付款交付租约");
  expect(f.calls).toEqual([]);

  let approvals = 0;
  await expect(f.adapter(async () => ++approvals <= 2).resolve(input)).rejects.toThrow("无有效的已付款交付租约");
  expect(f.calls).toEqual(["tenant"]);
  await chmod(f.file, 0o644);
  await expect(f.adapter().resolve(input)).rejects.toThrow("文件权限为 0600");
  await chmod(f.file, 0o600);
  await rm(f.file);
  await expect(f.adapter().resolve(input)).rejects.toThrow("恢复原交接文件");
  expect(f.calls).toEqual(["tenant"]);
});

test("停用预览只查询，忽略付款状态和本地凭据", async () => {
  const f = await fixture();
  expect(await f.adapter().planDeactivation({ orderId })).toEqual({
    tenantSlug: metadata.tenantSlug, issuer: metadata.issuer, status: "not-found",
  });
  await f.adapter().resolve(input);
  const from = f.calls.length;
  const preview = f.adapter(async () => false);
  expect(await preview.planDeactivation({ orderId })).toEqual({
    tenantSlug: metadata.tenantSlug, tenantId: metadata.tenantSlug, issuer: metadata.issuer, status: "would-disable",
  });
  f.disable();
  expect((await preview.planDeactivation({ orderId })).status).toBe("already-disabled");
  expect(f.calls.slice(from)).toEqual(["status", "status"]);
  await expect(f.adapter().resolve(input)).rejects.toThrow("IdP 租户不可用");
});

test("订单授权仅接受已确认的开通租约，每个阶段重新校验", async () => {
  const leaseId = crypto.randomUUID();
  const validLease = {
    orderId, leaseId, stage: "provisioning", checkpoint: 0, credentialId: crypto.randomUUID(),
    cloud: { provider: "aws", region: "us-east-1", size: "S", domain: appDomain },
    consent: { planHash: "a".repeat(64), termsVersion: "v1", termsHash: "b".repeat(64), at: new Date().toISOString() },
    resources: [],
  } as const;
  const attempts: string[] = [];
  const authorize = paidDeliveryAuthorization({
    claim: async (request) => {
      expect(request).toEqual({ orderId });
      return { ...validLease, resources: [] };
    },
    renew: async (id, lease) => {
      expect({ id, lease }).toEqual({ id: orderId, lease: leaseId });
      attempts.push(lease);
      return attempts.length === 1;
    },
  });
  expect(await authorize(input)).toBe(true);
  expect(await authorize(input)).toBe(false);
  expect(await authorize({ ...input, appDomain: "another.example.test" })).toBe(false);
  expect(attempts).toHaveLength(2);
  const preflight = paidDeliveryAuthorization({
    claim: async () => ({ ...validLease, stage: "preflight", resources: [] }),
    renew: async () => { throw new Error("preflight cannot provision"); },
  });
  expect(await preflight(input)).toBe(false);
});
