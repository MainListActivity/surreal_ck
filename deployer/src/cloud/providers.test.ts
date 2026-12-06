import { expect, test } from "bun:test";
import {
  aliyunRolePolicy, awsAuthorizationTemplate, cloudAuthorization, cloudRevocationCommand, huaweiAgencyPolicy, ociOrderPolicy,
  tencentRolePolicy, volcengineRolePolicy,
} from "@surreal-ck/shared/delivery-cloud-authorization";
import { awsPolicyActions, azurePolicyActions, digitalOceanScopes, gcpPolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { aliyunAdapter } from "./aliyun";
import { awsAdapter } from "./aws";
import { azureAdapter } from "./azure";
import { gcpAdapter } from "./gcp";
import { hetznerAdapter } from "./hetzner";
import { tencentAdapter } from "./tencent";
import {
  aliAccount, authorization, clouds, customerAccount, grants, orderId, orderNames, otherOrder, subscription, tenant,
} from "./fixtures";
import type { CloudIO } from "./io";
import { rollbackCloud } from "./worker";

const signal = new AbortController().signal;
const unused = async () => { throw new Error("unexpected fixture request"); };
const ok = (payload: unknown) => ({ code: 0, stdout: JSON.stringify(payload), stderr: "" });

test("授权和撤销材料从同一份最小策略生成，可被 Bash 解析", async () => {
  expect(await Bun.file(new URL("../../authorization/aws-cloudformation.json", import.meta.url)).json()).toEqual(awsAuthorizationTemplate());
  for (const grant of Object.values(grants)) {
    const cloud = clouds[grant.provider];
    const guide = cloudAuthorization(authorization, orderId, cloud, grant);
    expect(guide?.steps.length).toBeGreaterThan(0);
    if (grant.provider === "aws") {
      expect(guide?.url).toContain("param_OrderId=" + orderId);
      expect(guide?.url).toContain("#/stacks/create/review?");
    }
    const revoke = cloudRevocationCommand(authorization, orderId, cloud, grant);
    if (grant.provider === "oci") {
      expect(guide?.script).toBe(ociOrderPolicy(grant.groupId, grant.compartmentId).join("\n"));
      expect(revoke).toContain(orderNames.resource);
      expect(JSON.stringify({ guide, revoke })).not.toContain(grant.privateKey.slice(0, 24));
      continue;
    }
    if (grant.provider === "volcengine") {
      const [trust, policy] = guide?.script?.split("\n\n") ?? [];
      expect(JSON.parse(trust ?? "")).toEqual({ Statement: [{ Effect: "Allow", Action: ["sts:AssumeRole"], Principal: { IAM: [authorization.volcengine] } }] });
      expect(JSON.parse(policy ?? "")).toEqual(volcengineRolePolicy(orderId, cloud.region));
      expect(revoke).toContain(orderNames.resource);
      continue;
    }
    if (grant.provider === "huawei" || grant.provider === "digitalocean") {
      expect(revoke).toContain(orderNames.resource);
      if (grant.provider === "huawei") {
        const [trust, policy] = guide?.script?.split("\n\n") ?? [];
        expect(JSON.parse(trust ?? "")).toMatchObject({ Statement: [{ Principal: { IAM: [authorization.huawei] },
          Condition: { StringEquals: { "sts:ExternalId": orderNames.externalId } } }] });
        expect(JSON.parse(policy ?? "")).toEqual(huaweiAgencyPolicy(orderId, cloud.region));
      } else {
        expect(guide?.script).toBe(digitalOceanScopes.join("\n"));
        expect(revoke).not.toContain(grant.apiToken);
      }
      continue;
    }
    if (grant.provider === "tencent" || grant.provider === "hetzner") {
      expect(revoke).toContain(orderNames.resource);
      if (grant.provider === "tencent") {
        expect(JSON.parse(guide?.script ?? "")).toEqual(tencentRolePolicy(orderId, cloud.region, grant.appId));
      }
      continue;
    }
    for (const script of [guide?.script, revoke]) {
      if (!script) continue;
      const check = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(script), stderr: "ignore", stdout: "ignore" });
      expect(check.success).toBeTrue();
      expect(script).not.toMatch(/--client-secret|--access-key-secret|keys create/iu);
    }
  }
});

test("AWS 模拟全部策略操作，使用 External ID 和当前账户配额", async () => {
  let calls = 0;
  const evaluated: string[] = [];
  const io: CloudIO = { fetch: unused, command: async ({ argv, env }) => {
    switch (argv[6] + "." + argv[7]) {
      case "sts.get-caller-identity":
        calls++;
        return ok(calls === 1 ? { Account: "111111111111", Arn: "arn:aws:sts::111111111111:assumed-role/fixture/source" }
          : { Account: customerAccount, Arn: "arn:aws:sts::" + customerAccount + ":assumed-role/" + orderNames.awsRole + "/" + orderId });
      case "sts.assume-role":
        expect(argv[argv.indexOf("--external-id") + 1]).toBe(orderNames.externalId);
        return ok({ Credentials: { AccessKeyId: "fixture-access", SecretAccessKey: "fixture-secret", SessionToken: "fixture-token" } });
      case "iam.simulate-principal-policy": {
        expect(env.AWS_SESSION_TOKEN).toBe("fixture-token");
        const actions = argv.slice(argv.indexOf("--action-names") + 1, argv.indexOf("--resource-arns"));
        evaluated.push(...actions);
        return ok({
          EvaluationResults: actions.map(action => ({ EvalActionName: action,
            EvalDecision: [...awsPolicyActions.regional, ...awsPolicyActions.role, ...awsPolicyActions.bucket].includes(action) ? "allowed" : "implicitDeny" })),
        });
      }
      case "iam.list-attached-role-policies": return ok({ AttachedPolicies: [] });
      case "iam.list-role-policies": return ok({ PolicyNames: ["maplayer-delivery"] });
      case "ec2.describe-availability-zones": return ok({ AvailabilityZones: [{ ZoneName: "us-east-1a", State: "available", ZoneType: "availability-zone" }] });
      case "ec2.describe-instance-type-offerings": return ok({ InstanceTypeOfferings: [{ Location: "us-east-1a" }] });
      case "ec2.describe-images": return ok({ Images: [{ ImageId: "ami-abcd", CreationDate: "2026-11-04T00:00:00Z" }] });
      case "service-quotas.get-service-quota": return ok({ Quota: { Value: argv.at(-1) === "L-1216C47A" ? 16 : 5 } });
      case "ec2.describe-addresses": return ok({ Addresses: [{ AllocationId: "already-used" }] });
      case "ec2.describe-instances": return ok({ Reservations: [{ Instances: [{ InstanceId: "i-existing", InstanceType: "c6i.xlarge", State: { Name: "running" } }] }] });
      case "ec2.describe-instance-types": return ok({ InstanceTypes: [{ InstanceType: "c6i.xlarge", VCpuInfo: { DefaultVCpus: 4 } }] });
      case "ec2.describe-capacity-reservations": return ok({ CapacityReservations: [{ InstanceType: "c6i.xlarge", AvailableInstanceCount: 1 }] });
      default: throw new Error("missing fixture for " + argv[7]);
    }
  } };
  const session = await awsAdapter(io).open({ orderId, cloud: clouds.aws }, grants.aws, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(evaluated).toEqual(expect.arrayContaining([...awsPolicyActions.regional, ...awsPolicyActions.role, ...awsPolicyActions.bucket]));
  expect(await session.location("c6i.xlarge")).toEqual({ zone: "us-east-1a", image: "ami-abcd" });
  expect(await session.quota("c6i.xlarge", { zone: "", image: "" })).toEqual({ vcpu: 8, ipv4: 4 });
});

test("AWS 拒绝根身份后停止调用 AssumeRole", async () => {
  const adapter = awsAdapter({ fetch: unused, command: async ({ argv }) => {
    expect(argv[7]).toBe("get-caller-identity");
    return ok({ Account: customerAccount, Arn: "arn:aws:iam::" + customerAccount + ":root" });
  } });
  await expect(adapter.open({ orderId, cloud: clouds.aws }, grants.aws, signal)).rejects.toMatchObject({ code: "root_credential" });
});

test("GCP 使用短期服务账号模拟并核对上限最紧的 CPU/IP 配额", async () => {
  const location = "us-central1";
  const zone = location + "-a";
  const io: CloudIO = {
    command: unused,
    fetch: async (input, init) => {
      const url = new URL(input);
      const path = url.pathname;
      if (url.hostname === "iamcredentials.googleapis.com") {
        expect(path).toContain(orderNames.resource + "@" + grants.gcp.projectId);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.lifetime).toBe("3600s");
        return Response.json({ accessToken: "fixture-temporary-token" });
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-temporary-token");
      if (path.endsWith(":testIamPermissions")) {
        const body = JSON.parse(String(init?.body)) as { permissions: string[] };
        expect(body.permissions).toEqual(expect.arrayContaining([...gcpPolicyActions]));
        return Response.json({ permissions: gcpPolicyActions });
      }
      if (path.endsWith("/regions/" + location)) return Response.json({
        status: "UP", zones: ["https://compute.googleapis.com/compute/v1/projects/customer-fixture/zones/" + zone],
        quotas: [{ metric: "CPUS", limit: 64, usage: 3 }, { metric: "STATIC_ADDRESSES", limit: 3, usage: 1 },
          { metric: "IN_USE_ADDRESSES", limit: 1, usage: 0 }],
      });
      if (path.endsWith("/zones/" + zone)) return Response.json({ status: "UP" });
      if (path.includes("/machineTypes/")) {
        expect(path).toEndWith("/machineTypes/e2-standard-4");
        return Response.json({ name: "e2-standard-4" });
      }
      if (path.includes("/global/images/family/")) return Response.json({ name: "ubuntu-2404-noble-amd64-vfixture", status: "READY" });
      if (path.endsWith("/projects/" + grants.gcp.projectId)) return Response.json({ quotas: [{ metric: "CPUS_ALL_REGIONS", limit: 10, usage: 4 }] });
      throw new Error("unexpected path");
    },
  };
  const session = await gcpAdapter(io, async () => "fixture-company-token").open({ orderId, cloud: clouds.gcp }, grants.gcp, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(await session.location("e2-custom-4-8192")).toEqual({ zone, image: "projects/ubuntu-os-cloud/global/images/ubuntu-2404-noble-amd64-vfixture" });
  expect(await session.quota("e2-custom-4-8192", { zone: "", image: "" })).toEqual({ vcpu: 6, ipv4: 1 });
});

test("Azure 验证多租户应用主体、资源组标签和两个权限作用域", async () => {
  const clientId = authorization.azure!;
  const fixtureJwt = "fixture." + Buffer.from(JSON.stringify({ tid: tenant, appid: clientId })).toString("base64url") + ".fixture";
  let overbroad = false;
  const io: CloudIO = {
    command: unused,
    fetch: async (input, init) => {
      const url = new URL(input);
      const path = url.pathname;
      if (url.hostname === "login.microsoftonline.com") {
        expect(path).toContain(tenant);
        expect(new URLSearchParams(String(init?.body)).get("client_id")).toBe(clientId);
        return Response.json({ access_token: fixtureJwt });
      }
      expect(path).toContain(subscription);
      if (path.endsWith(orderNames.resource)) return Response.json({ tags: { [ORDER_TAG]: orderId }, location: "eastus" });
      if (path.endsWith("/permissions")) return Response.json({ value: [{
        actions: path.includes("/resourceGroups/") ? azurePolicyActions.group : overbroad ? ["*"] : azurePolicyActions.subscription,
        notActions: [], dataActions: [],
      }] });
      if (path.endsWith("/skus")) return Response.json({
        value: [{ name: "Standard_F4s_v2", resourceType: "virtualMachines", locations: ["eastus"], restrictions: [] }],
      });
      if (path.endsWith("/versions")) return Response.json([{ name: "24.04.20261101" }]);
      const quota = (name: string, currentValue: number, limit: number) => ({ name: { value: name }, currentValue, limit });
      if (path.includes("Microsoft.Compute") && path.endsWith("/usages")) return Response.json({
        value: [quota("cores", 4, 20), quota("standardFSv2Family", 2, 8)],
      });
      if (path.includes("Microsoft.Network") && path.endsWith("/usages")) return Response.json({ value: [quota("StandardSkuPublicIpAddresses", 1, 4)] });
      throw new Error("unexpected path");
    },
  };
  const session = await azureAdapter(io, { clientId, credential: "fixture-application-credential" })
    .open({ orderId, cloud: clouds.azure }, grants.azure, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(await session.location("Standard_F4s_v2")).toEqual({ zone: "regional", image: "24.04.20261101" });
  expect(await session.quota("Standard_F4s_v2", { zone: "", image: "" })).toEqual({ vcpu: 6, ipv4: 3 });
  overbroad = true;
  expect((await session.permissions()).excess).toBeTrue();
});

test("阿里云 RAM 校验逐项策略、可用区库存和全账户 EIP 配额", async () => {
  let unsafePolicy = false;
  const io: CloudIO = {
    command: unused,
    fetch: async (_input, init) => {
      const params = new URLSearchParams(String(init?.body));
      expect(params.get("Signature")).toBeTruthy();
      switch (params.get("Action")) {
        case "GetCallerIdentity":
          return params.has("SecurityToken")
            ? Response.json({ AccountId: aliAccount, Arn: "acs:ram::" + aliAccount + ":assumed-role/" + orderNames.resource + "/" + orderNames.resource, IdentityType: "AssumedRoleUser" })
            : Response.json({ AccountId: "1111111111111111", Arn: authorization.aliyun, IdentityType: "RAMUser" });
        case "AssumeRole":
          expect(params.get("RoleArn")).toBe(grants.aliyun.roleArn);
          expect(params.get("ExternalId")).toBe(orderNames.externalId);
          return Response.json({ Credentials: { AccessKeyId: "fixture-role-key", AccessKeySecret: "fixture-role-secret", SecurityToken: "fixture-sts-token" } });
        case "ListPoliciesForRole":
          return Response.json({ Policies: { Policy: [{ PolicyName: orderNames.resource, PolicyType: "Custom" }] } });
        case "GetPolicy": {
          const policy = aliyunRolePolicy(orderId);
          return Response.json({ DefaultPolicyVersion: { PolicyDocument: JSON.stringify(unsafePolicy
            ? { Statement: [...policy.Statement, { Effect: "Allow", Action: "*", Resource: "*" }] } : policy) } });
        }
        case "DescribeAvailableResource":
          return Response.json({ AvailableZones: { AvailableZone: [{
            ZoneId: "cn-hongkong-b",
            AvailableResources: { AvailableResource: [{ SupportedResources: {
              SupportedResource: [{ Value: "ecs.c7.xlarge", StatusCategory: "WithStock" }],
            } }] },
          }] } });
        case "DescribeImages":
          return Response.json({ Images: { Image: [{ ImageId: "ubuntu_24_04_x64_fixture", Status: "Available", CreationTime: "2026-11-01T00:00:00Z" }] } });
        case "DescribeAccountAttributes":
          return Response.json({ AccountAttributeItems: { AccountAttributeItem: [
            { AttributeName: "max-postpaid-instance-vcpu-count", AttributeValues: { ValueItem: [{ Value: "20" }] } },
            { AttributeName: "used-postpaid-instance-vcpu-count", AttributeValues: { ValueItem: [{ Value: "16" }] } },
          ] } });
        case "GetProductQuota":
          expect(params.get("QuotaActionCode")).toBe("eip_quota_instances_num");
          return Response.json({ Quota: { TotalQuota: 20, TotalUsage: 19 } });
        default: throw new Error("unexpected fixture action");
      }
    },
  };
  const session = await aliyunAdapter(io, { AccessKeyId: "fixture-company-key", AccessKeySecret: "fixture-company-secret" })
    .open({ orderId, cloud: clouds.aliyun }, grants.aliyun, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(await session.location("ecs.c7.xlarge")).toEqual({ zone: "cn-hongkong-b", image: "ubuntu_24_04_x64_fixture" });
  expect(await session.quota("ecs.c7.xlarge", { zone: "", image: "" })).toEqual({ vcpu: 4, ipv4: 1 });
  unsafePolicy = true;
  expect((await session.permissions()).excess).toBeTrue();
});

const tencentSource = { secretId: "FAKE-TENCENT-SOURCE-ID", secretKey: "FAKE-TENCENT-SOURCE-KEY" };
const tencentTemporary = { TmpSecretId: "FAKE-TENCENT-STS-ID", TmpSecretKey: "FAKE-TENCENT-STS-KEY", Token: "FAKE-TENCENT-STS-TOKEN" };
const tencentPrincipal = authorization.tencent!;
const tencentOrder = { orderId, cloud: clouds.tencent };
const tencentSessionIdentity = { Type: "CAMRole", AccountId: customerAccount, UserId: "1234567890123456789:" + orderNames.resource };
const tencentSourceIdentity = { Type: "CAMUser", AccountId: "111111111111", UserId: "111111111112" };

function tencentFixture(reply: (action: string, body: Record<string, unknown>) => unknown, options: { root?: boolean } = {}) {
  const audit: unknown[] = [];
  const operations: string[] = [];
  const io: CloudIO = {
    command: unused,
    audit: event => audit.push(event),
    async fetch(url, init) {
      const host = new URL(url).hostname;
      const headers = new Headers(init?.headers);
      if (host.endsWith(".myqcloud.com")) {
        expect(headers.get("x-cos-security-token")).toBe(tencentTemporary.Token);
        return new Response(null, { status: 404 });
      }
      const action = headers.get("X-TC-Action") ?? "";
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const token = headers.get("X-TC-Token");
      expect(init?.redirect).toBe("error");
      operations.push(action);
      if (action === "GetCallerIdentity") {
        return Response.json({ Response: token ? tencentSessionIdentity
          : options.root ? { ...tencentSourceIdentity, UserId: tencentSourceIdentity.AccountId } : tencentSourceIdentity });
      }
      if (action === "AssumeRole") {
        expect(token).toBeNull();
        expect(body).toMatchObject({ DurationSeconds: 3600, RoleArn: grants.tencent.roleArn,
          RoleSessionName: orderNames.resource, ExternalId: orderNames.externalId });
        expect(decodeURIComponent(String(body.Policy))).toBe(JSON.stringify(tencentRolePolicy(orderId, clouds.tencent.region, grants.tencent.appId)));
        return Response.json({ Response: { Credentials: tencentTemporary } });
      }
      expect(token).toBe(tencentTemporary.Token);
      return Response.json({ Response: reply(action, body) });
    },
  };
  return { audit, operations, adapter: tencentAdapter(io, tencentSource, tencentPrincipal) };
}

test("腾讯云使用短期 CAM 会话并核验策略、可用区、镜像与剩余配额", async () => {
  const zone = "ap-hongkong-2";
  const image = "img-ubuntu2404";
  const sku = "S5.LARGE8";
  const policy = tencentRolePolicy(orderId, clouds.tencent.region, grants.tencent.appId);
  let total = 1;
  let document = policy;
  const remote = tencentFixture((action) => {
    switch (action) {
      case "ListAttachedRolePolicies":
        return { TotalNum: total, List: [{ PolicyId: 1, PolicyName: orderNames.resource, PolicyType: "User" }] };
      case "GetPolicy": return { Type: 1, PolicyDocument: JSON.stringify(document) };
      case "DescribeZoneInstanceConfigInfos":
        return { InstanceTypeQuotaSet: [{ Zone: zone, InstanceType: sku, InstanceChargeType: "POSTPAID_BY_HOUR", Status: "SELL" }] };
      case "DescribeImages":
        return { ImageSet: [{ ImageId: image, OsName: "Ubuntu Server 24.04 LTS 64bit", ImageType: "PUBLIC_IMAGE",
          Architecture: "x86_64", ImageState: "NORMAL", CreatedTime: "2026-06-01T00:00:00Z" }] };
      case "DescribeAccountQuota":
        return { AppId: Number(grants.tencent.appId), AccountQuotaOverview: { AccountQuota: { PostPaidQuotaSet: [{ Zone: zone, RemainingQuota: 2 }] } } };
      case "DescribeAddressQuota":
        return { QuotaSet: [{ QuotaId: "TOTAL_EIP_QUOTA", QuotaCurrent: 1, QuotaLimit: 2 }] };
      default: throw new Error("腾讯云假接口缺少响应");
    }
  });
  const session = await remote.adapter.open(tencentOrder, grants.tencent, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(await session.location(sku)).toEqual({ zone, image });
  expect(await session.quota(sku, { zone, image })).toEqual({ vcpu: 8, ipv4: 1 });
  expect(session.environment.TENCENTCLOUD_SECURITY_TOKEN).toBe(tencentTemporary.Token);

  total = 2;
  expect(await session.permissions()).toEqual({ missing: [], excess: true });
  total = 1;
  document = { ...policy, statement: [...policy.statement, { effect: "allow", resource: ["*"], action: ["*"] }] };
  expect(await session.permissions()).toEqual({ missing: [], excess: true });
  expect(JSON.stringify(remote.audit)).not.toContain("FAKE-TENCENT");
});

test("腾讯云拦截主账号和厂商回显凭证的错误", async () => {
  const root = tencentFixture(() => ({}), { root: true });
  await expect(root.adapter.open(tencentOrder, grants.tencent, signal)).rejects.toMatchObject({ code: "root_credential" });
  expect(root.operations).toEqual(["GetCallerIdentity"]);

  const remote = tencentFixture(() => ({
    Error: { Code: "UnauthorizedOperation", Message: tencentTemporary.TmpSecretKey + tencentTemporary.Token },
  }));
  const session = await remote.adapter.open(tencentOrder, grants.tencent, signal);
  await expect(session.permissions()).rejects.toThrow("云接口返回失败");
  const failure: unknown = await session.permissions().catch((error: unknown) => error);
  expect([String(failure), JSON.stringify(failure), JSON.stringify(remote.audit)].join("\n")).not.toContain("FAKE-TENCENT");
});

test("腾讯云回滚回读标签变化及已有资源，保留其他订单", async () => {
  const instance = "ins-order";
  const qcs = `qcs::cvm:${clouds.tencent.region}:uin/${customerAccount}:instance/${instance}`;
  let currentTag = orderId;
  let exists = true;
  const deleted: unknown[] = [];
  const remote = tencentFixture((action, body) => {
    switch (action) {
      case "GetResources": return { PaginationToken: "", ResourceTagMappingList: exists && (body.ResourceList || currentTag === orderId)
        ? [{ Resource: qcs, Tags: [{ TagKey: ORDER_TAG, TagValue: currentTag }] }] : [] };
      case "DescribeInstances":
        return { InstanceSet: exists ? [{ InstanceId: instance }] : [] };
      case "TerminateInstances": deleted.push(body.InstanceIds); exists = false; return {};
      default: throw new Error("腾讯云假接口缺少响应");
    }
  });
  const session = await remote.adapter.open(tencentOrder, grants.tencent, signal);
  const known = [{ id: instance, kind: "server" as const }];
  const stale = await session.inventory();
  currentTag = otherOrder;
  await expect(stale[0]?.remove()).rejects.toThrow("adapter_failed");
  await expect(rollbackCloud(session, orderId, known, signal, async () => {})).rejects.toThrow("adapter_failed");
  expect(deleted).toEqual([]);
  currentTag = orderId;
  await rollbackCloud(session, orderId, known, signal, async () => {});
  expect(deleted).toEqual([[instance]]);
  expect(await session.inventory(known)).toEqual([]);
});

test("Hetzner 只读预检专用项目，回滚按标签与桶名核验范围", async () => {
  const token = grants.hetzner.apiToken;
  const label = { [ORDER_TAG]: orderId };
  const deleted: string[] = [];
  const audit: unknown[] = [];
  let servers: { id: number; labels: Record<string, string> }[] = [];
  let buckets: { Name: string }[] = [];
  let failed = false;
  const io: CloudIO = {
    audit: event => audit.push(event),
    async fetch(input, init) {
      const url = new URL(input);
      expect(url.origin).toBe("https://api.hetzner.cloud");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
      expect(init?.redirect).toBe("error");
      const [, , resource, target] = url.pathname.split("/");
      if (failed) return new Response("echo " + token, { status: 403 });
      if (resource === "server_types") return Response.json({ server_types: [{
        name: "cpx32", architecture: "x86", cores: 4, memory: 8, disk: 160, locations: [{ name: "fsn1", available: true }],
      }] });
      if (resource === "images") return Response.json({ images: [{ id: 99, name: "ubuntu-24.04", architecture: "x86", type: "system" }] });
      if (resource === "servers" && target) {
        const server = servers.find(row => String(row.id) === target);
        if (!server) return new Response(null, { status: 404 });
        if (init?.method === "DELETE") {
          deleted.push(target);
          servers = servers.filter(row => row !== server);
          return Response.json({});
        }
        return Response.json({ server });
      }
      if (!resource || init?.method !== "GET") throw new Error("Hetzner 假接口拒绝意外写操作");
      const selector = url.searchParams.get("label_selector");
      return Response.json({ [resource]: resource === "servers"
        ? servers.filter(row => !selector || row.labels[ORDER_TAG] === orderId) : [],
        meta: { pagination: { next_page: null } } });
    },
    async command({ argv, env }) {
      expect(argv.join(" ")).not.toContain("FakeS3");
      expect(env.AWS_SECRET_ACCESS_KEY).toBe(grants.hetzner.s3SecretKey);
      expect(argv).toContain("https://fsn1.your-objectstorage.com");
      if (argv.includes("delete-bucket")) {
        expect(argv.at(-1)).toBe(orderNames.resource);
        deleted.push(argv.at(-1)!);
        buckets = buckets.filter(bucket => bucket.Name !== orderNames.resource);
      }
      return ok({ Buckets: buckets });
    },
  };
  const session = await hetznerAdapter(io).open({ orderId, cloud: clouds.hetzner }, grants.hetzner, signal);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(deleted).toEqual([]);
  const location = { zone: "fsn1", image: "99" };
  expect(await session.location("cpx32")).toEqual(location);
  expect(await session.quota("cpx32", location)).toBeUndefined();
  servers = [{ id: 42, labels: label }, { id: 43, labels: { [ORDER_TAG]: otherOrder } }];
  buckets = [{ Name: orderNames.resource }, { Name: "foreign-bucket" }];
  expect(await session.permissions()).toEqual({ missing: [], excess: true });
  const known = [{ id: "42", kind: "server" as const }];
  servers[0]!.labels = {};
  await expect(rollbackCloud(session, orderId, known, signal, async () => {})).rejects.toThrow("adapter_failed");
  expect(deleted).toEqual([]);
  servers[0]!.labels = label;
  await rollbackCloud(session, orderId, known, signal, async () => {});
  expect(deleted).toEqual(["42", orderNames.resource]);
  expect(servers.map(row => row.id)).toEqual([43]);
  expect(buckets.map(row => row.Name)).toEqual(["foreign-bucket"]);

  failed = true;
  const failure: unknown = await session.permissions().catch((error: unknown) => error);
  expect(JSON.stringify({ audit, failure: String(failure) })).not.toMatch(/FakeHetzner|FakeS3/u);
});
