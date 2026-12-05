import { expect, test } from "bun:test";
import { aliyunRolePolicy, awsAuthorizationTemplate, cloudAuthorization, cloudRevocationCommand } from "@surreal-ck/shared/delivery-cloud-authorization";
import { awsPolicyActions, azurePolicyActions, gcpPolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { aliyunAdapter } from "./aliyun";
import { awsAdapter } from "./aws";
import { azureAdapter } from "./azure";
import { gcpAdapter } from "./gcp";
import {
  aliAccount, authorization, clouds, customerAccount, grants, orderId, orderNames, subscription, tenant,
} from "./fixtures";
import type { CloudIO } from "./io";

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
  expect(await session.quota("c6i.xlarge")).toEqual({ vcpu: 8, ipv4: 4 });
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
  expect(await session.quota("e2-custom-4-8192")).toEqual({ vcpu: 6, ipv4: 1 });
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
  expect(await session.quota("Standard_F4s_v2")).toEqual({ vcpu: 6, ipv4: 3 });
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
  expect(await session.quota("ecs.c7.xlarge")).toEqual({ vcpu: 4, ipv4: 1 });
  unsafePolicy = true;
  expect((await session.permissions()).excess).toBeTrue();
});
