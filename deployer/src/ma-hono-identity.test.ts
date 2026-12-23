import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
  let oldMa = false;
  let client: Record<string, unknown> | undefined;
  let user: Record<string, unknown> | undefined;
  const creates = { tenant: 0, client: 0, administrator: 0 };

  const fetcher = async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(adminOrigin);
    expect(new Headers(init.headers).get("authorization") === `Bearer ${adminToken}`).toBe(true);
    expect(init.redirect).toBe("error");
    const [slug, operation] = url.pathname.replace("/admin/self-host-deliveries/", "").split("/");
    const step = slug === "capabilities" ? "capabilities" : init.method === "GET" ? "status" : operation || "tenant";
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
    if (step === "capabilities") return oldMa
      ? Response.json({ error: "invalid_request" }, { status: 400 })
      : Response.json({ installation_audience: true });
    if (step === "status" && tenant === undefined) return Response.json({ error: "delivery_not_found" }, { status: 404 });
    if (step === "tenant" && tenant === undefined) {
      tenant = "active";
      creates.tenant++;
    }
    if (step === "tenant" || step === "status") {
      if (fail === "after") return serverError();
      return Response.json({ id: slug, slug, issuer: adminOrigin + "/t/" + slug, status: tenant });
    }
    if (tenant !== "active") return conflict();
    if (step === "client") {
      if (client && JSON.stringify(client) !== JSON.stringify(body)) return conflict();
      if (!client) {
        client = body;
        creates.client++;
      }
      if (fail === "after") return serverError();
      return Response.json({ client_id: slug + "-web" });
    }
    if (step === "administrator") {
      if (!client || body.client_secret !== client.client_secret || (user && JSON.stringify(user) !== JSON.stringify(body))) return conflict();
      if (!user) {
        user = body;
        creates.administrator++;
      }
      if (fail === "after") return serverError();
      return Response.json({
        subject: `${slug}-admin`,
        activation_url: `${adminOrigin}/activate-account?token=${String(body.activation_token)}`,
      });
    }
    throw new Error("unexpected management API request");
  };
  const payment = { orderId, environment: "sandbox" as const, licensee: "ctm_" + "a".repeat(26), paidAt: "2026-12-05T00:00:00Z" };
  const adapter = (authorize = async () => true, directory = stateDir) => maHonoIdentityProvisioning({
    stateDir: directory, adminOrigin, adminToken, provisioning: { administrator, authorize },
    licensePayment: async id => { expect(id).toBe(orderId); return payment; }, fetcher,
  });
  return {
    adapter, stateDir, adminToken, calls, requests, creates, failures, fetcher, payment,
    asOldMa: () => { oldMa = true; },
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

function licenseId(environment: "sandbox" | "production", id = orderId): string {
  return "lic_" + createHash("sha256").update(JSON.stringify([environment, id])).digest("hex");
}

test("安装身份按可信付款环境和订单区分，恢复原交接材料后可迁新主机", async () => {
  const f = await fixture();
  const paid = { licenseId: licenseId("sandbox") };
  const fixed = maHonoIdentityMetadata(orderId, appDomain, adminOrigin, paid);
  expect(fixed).toEqual(maHonoIdentityMetadata(orderId, "other.example.test", adminOrigin, paid));
  expect(fixed.installationId).not.toBe(metadata.tenantSlug);
  expect(fixed.installationId).toMatch(/^byoc-i1-[a-f0-9]{48}$/);
  expect(fixed.audience).toBe("urn:surreal-ck:installation:" + fixed.installationId);
  expect(fixed.audience).not.toContain(orderId);
  expect(maHonoIdentityMetadata(orderId, appDomain, adminOrigin, { licenseId: licenseId("production") }).audience).not.toBe(fixed.audience);
  const second = "txn_" + "b".repeat(26);
  expect(maHonoIdentityMetadata(second, appDomain, adminOrigin, { licenseId: licenseId("sandbox", second) }).audience).not.toBe(fixed.audience);

  const stableInput = { orderId, appDomain, ...fixed };
  f.failures.set("client", "after");
  await expect(f.adapter().resolve(stableInput)).rejects.toThrow("HTTP 503");
  const saved = await readFile(f.file, "utf8");
  const handoff = await f.adapter().resolve(stableInput);
  expect(await f.adapter().resolve(stableInput)).toEqual(handoff);
  const restored = await mkdtemp(join(tmpdir(), "sck-idp-restore-"));
  directories.push(restored);
  await cp(join(f.stateDir, orderId), join(restored, orderId), { recursive: true });
  await chmod(join(restored, orderId), 0o700);
  expect(await f.adapter(undefined, restored).resolve(stableInput)).toEqual(handoff);
  expect(await readFile(join(restored, orderId, "ma-hono-identity.json"), "utf8")).toBe(saved);
  expect(await readFile(f.file, "utf8")).toBe(saved);
  expect(f.creates).toEqual({ tenant: 1, client: 1, administrator: 1 });
  const clientWrites = f.requests.get("client") ?? [];
  expect(clientWrites).toHaveLength(2);
  for (const body of clientWrites) expect(body.installation_audience).toBe(fixed.audience);
  await expect(f.adapter().resolve({ ...stableInput, appDomain: "other.example.test" })).rejects.toThrow();
  await expect(f.adapter().resolve(input)).rejects.toThrow();
  const foreign = maHonoIdentityMetadata(orderId, appDomain, adminOrigin, { licenseId: licenseId("production") });
  await expect(f.adapter().resolve({ orderId, appDomain, ...foreign })).rejects.toThrow("订单不匹配");
  expect(f.creates).toEqual({ tenant: 1, client: 1, administrator: 1 });
  expect(await readFile(f.file, "utf8")).toBe(saved);
});

test("旧 ma_hono 在领取、目录创建或 IdP 写入前明确拒绝新安装；旧安装仍可原值重跑和恢复", async () => {
  const f = await fixture();
  f.asOldMa();
  let claimed = 0;
  const current = maHonoIdentityMetadata(orderId, appDomain, adminOrigin, { licenseId: licenseId("sandbox") });
  const adapter = f.adapter(async () => { claimed++; return true; });
  await expect(adapter.resolve({ orderId, appDomain, ...current })).rejects.toThrow("ma_hono 不支持固定安装身份");
  expect(claimed).toBe(0);
  expect(await readdir(f.stateDir)).toEqual([]);
  expect(f.calls).toEqual(["capabilities"]);
  const legacy = await adapter.resolve(input);
  const snapshot = await readFile(f.file, "utf8");
  expect(JSON.parse(snapshot).audience).toBe("https://" + appDomain);
  const restored = await mkdtemp(join(tmpdir(), "sck-legacy-idp-restore-"));
  directories.push(restored);
  await cp(join(f.stateDir, orderId), join(restored, orderId), { recursive: true });
  await chmod(join(restored, orderId), 0o700);
  expect(await f.adapter(undefined, restored).resolve(input)).toEqual(legacy);
  expect(await readFile(join(restored, orderId, "ma-hono-identity.json"), "utf8")).toBe(snapshot);
  expect(f.requests.get("client")?.[0]).not.toHaveProperty("installation_audience");
});

test.skipIf(process.platform !== "linux")("旧 ma_hono 阻止实际 CLI 与常驻进程在领取、签发、开资源及 SSH 前启动", async () => {
  const root = await mkdtemp(join(tmpdir(), "sck-old-ma-hono-"));
  directories.push(root);
  const privateDir = join(root, "not-created");
  const tlsKey = join(root, "local.key");
  const tlsCert = join(root, "local.pem");
  const token = randomBytes(32).toString("base64url");
  const tokenFile = join(root, "idp.token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  const cert = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", tlsKey, "-out", tlsCert], { stderr: "ignore" });
  expect(cert.exitCode).toBe(0);

  const idpCalls: string[] = [];
  const controlCalls: string[] = [];
  const idp = Bun.serve({
    hostname: "127.0.0.1", port: 0, tls: { key: Bun.file(tlsKey), cert: Bun.file(tlsCert) },
    fetch(request) {
      expect(request.headers.get("authorization") === "Bearer " + token).toBe(true);
      idpCalls.push(request.method + " " + new URL(request.url).pathname);
      // Exact response from the pre-capability self-host route.
      return Response.json({ error: "invalid_request" }, { status: 400 });
    },
  });
  const control = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      controlCalls.push(request.method + " " + new URL(request.url).pathname);
      return new Response(null, { status: 500 });
    },
  });
  try {
    const env = {
      PATH: process.env.PATH, HOME: root, NODE_EXTRA_CA_CERTS: tlsCert,
      DEPLOYER_MA_HONO_ORIGIN: idp.url.origin, DEPLOYER_MA_HONO_TOKEN_FILE: tokenFile,
      DELIVERY_STATE_DIR: privateDir, DELIVERY_CONTROL_URL: control.url.href,
      DELIVERY_CONTROL_TOKEN: token, DELIVERY_SSH_CIDR: "203.0.113.8/32", DELIVERY_CLOUD_AUTHORIZATION: "{}",
    };
    const run = async (script: string, args: string[]) => {
      const child = Bun.spawn([process.execPath, "--no-env-file", new URL(script, import.meta.url).pathname, ...args], {
        env, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(4000),
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/ma_hono 不支持固定安装身份/);
      expect(stderr.includes(token)).toBe(false);
    };
    await run("./cloud-service.ts", ["--once"]);
    await run("./cli.ts", ["--order", orderId, "--host", "192.0.2.50", "--preflight",
      "--state-dir", privateDir, "--new-installation-identity"]);
    await run("./cli.ts", ["--order", orderId, "--issue-license", "--state-dir", privateDir, "--new-installation-identity"]);
    expect(controlCalls).toEqual([]);
    expect(idpCalls).toEqual(Array(3).fill("GET /admin/self-host-deliveries/capabilities"));
    expect(await lstat(privateDir).then(() => true, () => false)).toBe(false);
  } finally {
    await Promise.all([idp.stop(true), control.stop(true)]);
  }
}, 15_000);
