import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { ociOrderPolicy, providerGuides, volcengineRolePolicy } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { cloudSizes, deliveryCloud } from "@surreal-ck/shared/delivery-order";
import { authorization, clouds, customerAccount, grants, orderId, orderNames, otherOrder } from "./fixtures";
import type { CloudIO } from "./io";
import { ociAdapter } from "./oci";
import { approvedInfrastructure, estimateMonthly, instanceType, ociShape, planFor } from "./plan";
import { volcengineAdapter } from "./volcengine";
import { rollbackCloud } from "./worker";

const signal = new AbortController().signal;
const unexpected = async () => { throw new Error("unexpected fixture call"); };
const noDelay = async () => {};
const notFound = () => new Response(null, { status: 404 });
const ok = (body: unknown) => Response.json(body);
const bucketName = orderNames.resource;
const ociLocation = { zone: "test:US-ASHBURN-AD-1", image: "ocid1.image.oc1.iad.fixture" };
const volcLocation = { zone: "cn-hongkong-a", image: "image-fixture" };
const { tenancyId, compartmentId, userId, groupId } = grants.oci;
const administrator = "ocid1.group.oc1..administrators";
const ociVcn = { kind: "network", id: "ocid1.vcn.oc1.iad.fixture" } as const;
const volcServer = { kind: "server", id: "i-fixture" } as const;
const volcDisk = { kind: "disk", id: "vol-fixture" } as const;
const emptyList = { TotalCount: 0 };

function ociFixture(options: { admin?: boolean; tooBroad?: boolean; wrongCompartment?: boolean; soldOut?: boolean;
  wrongArch?: boolean; lowMemory?: boolean; networkFailure?: boolean } = {}) {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 });
  const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const fingerprint = createHash("md5").update(keys.publicKey.export({ format: "der", type: "spki" })).digest("hex").match(/../gu)?.join(":");
  const grant = { ...grants.oci, privateKey };
  const audit: unknown[] = [];
  const current = { exists: true, orderTag: orderId, emptyReads: 0, deletes: 0 };
  const freeformTags = { [ORDER_TAG]: orderId };
  const object = { name: orderNames.resource, compartmentId: tenancyId, freeformTags, lifecycleState: "ACTIVE" };
  const io: CloudIO = { command: unexpected, audit: event => audit.push(event), fetch: async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    expect(auth).toContain('keyId="' + tenancyId + "/" + userId + "/" + fingerprint + '"');
    const signed = auth.match(/headers="([^"]+)"/u)?.[1]?.split(" ") ?? [];
    const signature = auth.match(/signature="([^"]+)"/u)?.[1] ?? "";
    const message = signed.map(key => key === "(request-target)" ? key + ": " + init?.method?.toLowerCase() + " " + url.pathname + url.search
      : key + ": " + headers.get(key)).join("\n");
    expect(verify("RSA-SHA256", Buffer.from(message), keys.publicKey, Buffer.from(signature, "base64"))).toBeTrue();
    if (options.networkFailure) throw new Error(privateKey.slice(100, 180));
    const path = url.pathname;
    if (path.endsWith("/userGroupMemberships")) {
      expect(url.searchParams.get("userId")).toBe(userId);
      return ok((options.admin ? [groupId, administrator] : [groupId]).map(groupId => ({ groupId, userId, lifecycleState: "ACTIVE" })));
    }
    if (path.endsWith("/" + administrator)) return ok({ name: "Administrators" });
    if (path.endsWith("/" + groupId)) return ok({ ...object, id: groupId });
    if (path.endsWith("/" + userId)) return ok({ ...object, id: userId });
    if (path.endsWith("/" + compartmentId)) return ok({ ...object, id: compartmentId, freeformTags: options.wrongCompartment ? {} : freeformTags });
    if (path.endsWith("/regionSubscriptions")) return ok([{ regionName: clouds.oci.region, isHomeRegion: true, status: "READY" }]);
    if (path.endsWith("/policies")) {
      if (url.searchParams.get("compartmentId") === compartmentId) return ok([]);
      return ok([{ statements: [...ociOrderPolicy(groupId, compartmentId),
        ...(options.tooBroad ? ["Allow group id " + groupId + " to manage all-resources in tenancy"] : [])] }]);
    }
    if (path.endsWith("/availabilityDomains")) return ok([{ name: ociLocation.zone }]);
    if (path.endsWith("/images")) {
      expect(url.searchParams.get("shape")).toBe("VM.Standard.A1.Flex");
      return ok([{ id: ociLocation.image, displayName: "Canonical-Ubuntu-24.04-" + (options.wrongArch ? "2026.11.01" : "aarch64-2026.11.01"),
        lifecycleState: "AVAILABLE", operatingSystem: "Canonical Ubuntu", operatingSystemVersion: "24.04" }]);
    }
    if (path.endsWith("/shapes")) return ok([{ shape: "VM.Standard.A1.Flex", ocpuOptions: { min: 1, max: 80 },
      memoryOptions: { minInGBs: 1, maxInGBs: 512, minPerOcpuInGBs: 1, maxPerOcpuInGBs: 64 } }]);
    if (path.endsWith("/computeCapacityReports")) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ compartmentId: tenancyId, availabilityDomain: ociLocation.zone,
        shapeAvailabilities: [{ instanceShape: "VM.Standard.A1.Flex", instanceShapeConfig: { ocpus: 4, memoryInGBs: 8 } }] });
      return ok({ shapeAvailabilities: [{ instanceShape: "VM.Standard.A1.Flex", availabilityStatus: options.soldOut ? "OUT_OF_HOST_CAPACITY" : "AVAILABLE" }] });
    }
    if (path.endsWith("/limitDefinitions")) return ok(url.searchParams.get("serviceName") === "vcn"
      ? [{ name: "public-ips", description: "Reserved public IPv4 addresses", scopeType: "REGION", isResourceAvailabilitySupported: true }]
      : ["core-count", "memory-count"].map(name => ({ name: "standard-a1-" + name,
        description: "", scopeType: "AD", isResourceAvailabilitySupported: true })));
    if (path.endsWith("/resourceAvailability")) {
      expect(url.searchParams.get("compartmentId")).toBe(compartmentId);
      expect(url.searchParams.get("availabilityDomain")).toBe(path.includes("/compute/") ? ociLocation.zone : null);
      return ok({ available: path.includes("/vcn/") ? 1 : path.includes("memory") && options.lowMemory ? 4 : 12 });
    }
    if (path === "/n/") return ok("customer-namespace");
    if (path.endsWith("/b/" + bucketName)) return notFound();
    const vcn = { id: ociVcn.id, compartmentId, freeformTags: { [ORDER_TAG]: current.orderTag } };
    if (path.endsWith("/vcns")) {
      if (!current.exists) current.emptyReads++;
      return ok(current.exists ? [vcn] : []);
    }
    if (path.endsWith("/" + ociVcn.id)) {
      if (init?.method === "DELETE") {
        current.deletes++;
        current.exists = false;
        return new Response(null, { status: 204 });
      }
      return current.exists ? ok(vcn) : notFound();
    }
    if (/\/(?:instances|publicIps|subnets|securityLists|routeTables|internetGateways)$/u.test(path)) return ok([]);
    return unexpected();
  } };
  return { open: () => ociAdapter(io).open({ orderId, cloud: clouds.oci }, grant, signal), current, audit, privateKey };
}

test("OCI 核对签名用户、订单 compartment、兼容镜像、A1 库存及 OCPU 和内存余量", async () => {
  const session = await ociFixture().open();
  expect(session.accountId).toBe(compartmentId);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  expect(await session.location(instanceType(clouds.oci))).toEqual(ociLocation);
  expect(await session.quota(instanceType(clouds.oci), ociLocation)).toEqual({ vcpu: 12, ipv4: 1 });
  const limited = await ociFixture({ lowMemory: true }).open();
  expect(await limited.quota(instanceType(clouds.oci), ociLocation)).toEqual({ vcpu: 0, ipv4: 1 });
  for (const option of [{ soldOut: true }, { wrongArch: true }]) {
    const unavailable = await ociFixture(option).open();
    expect(await unavailable.location(instanceType(clouds.oci))).toBeUndefined();
  }
  await expect(ociFixture({ admin: true }).open()).rejects.toMatchObject({ code: "root_credential" });
  await expect(ociFixture({ tooBroad: true }).open()).rejects.toMatchObject({ code: "permission_mismatch", permissions: { excess: true } });
  await expect(ociFixture({ wrongCompartment: true }).open()).rejects.toMatchObject({ code: "permission_mismatch" });
});

test("OCI 回滚保留标签变更的资源，删除后进行两次空读回，签名异常和审计不含私钥", async () => {
  const fixture = ociFixture();
  const session = await fixture.open();
  fixture.current.orderTag = otherOrder;
  await expect(rollbackCloud(session, orderId, [ociVcn], signal, noDelay)).rejects.toThrow("adapter_failed");
  expect(fixture.current.deletes).toBe(0);
  fixture.current.orderTag = orderId;
  await rollbackCloud(session, orderId, [ociVcn], signal, noDelay);
  expect(fixture.current).toMatchObject({ deletes: 1, emptyReads: 2 });
  const failed = ociFixture({ networkFailure: true });
  const error = await failed.open().catch((cause: unknown) => cause);
  expect(String(error)).toEndWith("adapter_failed");
  for (const value of [String(error), JSON.stringify(error), JSON.stringify(failed.audit)]) {
    expect(value).not.toContain(failed.privateKey.slice(100, 124));
  }
});

const roleId = "555555:" + bucketName;
const roleTrn = "trn:sts::" + customerAccount + ":assumed-role/" + bucketName + "/" + bucketName;
const volcSource = { accessKey: "FakeVolcCompanyAK", secretKey: "FakeVolcCompanySK" };
const fakeSts = { AccessKeyId: "FakeVolcRoleAccess", SecretAccessKey: "FakeVolcRoleSecret", SessionToken: "FakeVolcRoleToken" };

function volcFixture(options: { root?: boolean; wrongRole?: boolean; denied?: boolean; soldOut?: boolean } = {}) {
  const current = { exists: true, stopped: false, orderTag: orderId, emptyReads: 0, deletes: 0, sts: 0 };
  const audit: unknown[] = [];
  const io: CloudIO = { command: unexpected, audit: event => audit.push(event), fetch: async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const { searchParams: params } = url;
    const action = params.get("Action");
    const result = (Result: unknown) => ok({ ResponseMetadata: {}, Result });
    const signs = (key: string) => expect(headers.get("authorization")).toContain("Credential=" + key + "/");
    if (action === "AssumeRole") {
      current.sts++;
      signs(volcSource.accessKey);
      expect(params.get("RoleTrn")).toBe(grants.volcengine.roleTrn);
      expect(params.get("DurationSeconds")).toBe("3600");
      expect(JSON.parse(params.get("Policy") ?? "")).toEqual(volcengineRolePolicy(orderId, clouds.volcengine.region));
      if (options.denied) return Response.json({ ResponseMetadata: { Error: { Code: "AccessDenied",
        Message: Object.values(volcSource).join(" ") + JSON.stringify(fakeSts) } } }, { status: 403 });
      return result({ Credentials: { ...fakeSts, ExpiredTime: new Date(Date.now() + 3600_000).toISOString() },
        AssumedRoleUser: { Trn: roleTrn, AssumedRoleId: roleId } });
    }
    if (action === "GetCallerIdentity" && !headers.has("x-security-token")) {
      signs(volcSource.accessKey);
      return result({ AccountId: 1111111111, IdentityType: options.root ? "Account" : "User", IdentityId: "1111111111",
        Trn: options.root ? "trn:iam::1111111111:root" : authorization.volcengine });
    }
    signs(fakeSts.AccessKeyId);
    if (url.hostname.includes(".tos-")) {
      expect(headers.get("x-tos-security-token")).toBe(fakeSts.SessionToken);
      return notFound();
    }
    expect(headers.get("x-security-token")).toBe(fakeSts.SessionToken);
    switch (action) {
      case "GetCallerIdentity": return result({ AccountId: Number(customerAccount), Trn: roleTrn, IdentityType: "Role",
        IdentityId: options.wrongRole ? "0:" + bucketName : roleId });
      case "DescribeAvailableResource": return result({ AvailableZones: [{ ZoneId: volcLocation.zone, AvailableResources: [{
        SupportedResources: [{ Value: "ecs.c3i.xlarge", Status: options.soldOut ? "SoldOut" : "Available" }],
      }] }] });
      case "DescribeImages":
        expect(params.get("Visibility")).toBe("public");
        return result({ Images: [{ ImageId: volcLocation.image, OsName: "Ubuntu 24.04 64 bit", Status: "available",
          Architecture: "amd64", Visibility: "public", IsSupportCloudInit: true }] });
      case "ListProductQuotas": {
        const scope = [{ Name: "region_code", Value: clouds.volcengine.region }];
        const quota = (QuotaCode: string, TotalQuota: number, Dimensions = scope) =>
          ({ QuotaCode, TotalQuota, Dimensions, TotalUsage: { Value: 1 } });
        return result({ Quotas: params.get("ProviderCode") === "vpc" ? [quota("eip", 2)] : ["vcpu", "general_vcpu"].map((code, i) =>
          quota(code, 33 - i * 16, [...scope, { Name: "zone_id", Value: volcLocation.zone }, { Name: "charge_type", Value: "PostPaid" }])) });
      }
      case "DescribeInstances": {
        const filtered = params.has("TagFilters.1.Key");
        if (filtered && !current.exists) current.emptyReads++;
        if (!current.exists || (filtered && current.orderTag !== orderId)) return result(emptyList);
        return result({ Instances: [{ InstanceId: volcServer.id, Status: current.stopped ? "STOPPED" : "RUNNING",
          Tags: [{ Key: ORDER_TAG, Value: current.orderTag }] }] });
      }
      case "DescribeVolumes": return result(current.exists ? { Volumes: [{ VolumeId: volcDisk.id, InstanceId: volcServer.id,
        Kind: "system", DeleteWithInstance: true }] } : emptyList);
      case "StopInstance": current.stopped = true; return result({});
      case "DeleteInstance":
        expect(current.stopped).toBeTrue();
        current.exists = false;
        current.deletes++;
        return result({});
      case "DescribeVpcs": case "DescribeSubnets": case "DescribeEipAddresses": case "DescribeSecurityGroups": return result(emptyList);
      default: return unexpected();
    }
  } };
  const principal = authorization.volcengine ?? "fixture";
  return { open: () => volcengineAdapter(io, volcSource, principal).open({ orderId, cloud: clouds.volcengine }, grants.volcengine, signal), current, audit };
}

test("火山引擎核对订单角色与 STS 会话、规格库存和配额，拒绝主账号及厂商错误中的凭证回显", async () => {
  const session = await volcFixture().open();
  expect(session.accountId).toBe(customerAccount);
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  const type = instanceType(clouds.volcengine);
  expect(await session.location(type)).toEqual(volcLocation);
  expect(await session.quota(type, volcLocation)).toEqual({ vcpu: 16, ipv4: 1 });
  expect(await (await volcFixture({ soldOut: true }).open()).location(type)).toBeUndefined();
  const root = volcFixture({ root: true });
  await expect(root.open()).rejects.toMatchObject({ code: "root_credential" });
  expect(root.current.sts).toBe(0);
  await expect(volcFixture({ wrongRole: true }).open()).rejects.toMatchObject({ code: "permission_mismatch" });
  const denied = volcFixture({ denied: true });
  const error = await denied.open().catch((cause: unknown) => cause);
  expect(String(error)).toEndWith("permission_mismatch");
  const serialized = String(error) + JSON.stringify({ error, audit: denied.audit });
  for (const credential of [...Object.values(volcSource), ...Object.values(fakeSts)]) {
    expect(serialized).not.toContain(credential.slice(-10));
  }
});

test("火山引擎只回滚标签仍匹配的实例，跟踪系统盘并对已知资源空读回两次", async () => {
  const fixture = volcFixture();
  const session = await fixture.open();
  fixture.current.orderTag = otherOrder;
  await expect(rollbackCloud(session, orderId, [volcServer], signal, noDelay)).rejects.toThrow("adapter_failed");
  expect(fixture.current.deletes).toBe(0);
  fixture.current.orderTag = orderId;
  expect((await session.inventory()).map(({ id }) => id)).toEqual([volcServer.id, volcDisk.id]);
  await rollbackCloud(session, orderId, [volcServer], signal, noDelay);
  expect(fixture.current).toMatchObject({ deletes: 1, emptyReads: 2 });
});

test("两家沿用三档、月费和即将推出状态，OCI 锁定已确认架构，火山引擎境内沿用 ICP 二选一", () => {
  for (const size of ["S", "M", "L"] as const) {
    expect(ociShape({ ...clouds.oci, size })).toMatchObject({ ocpus: cloudSizes[size].vcpu, memory: cloudSizes[size].ramGb });
    expect(ociShape({ ...clouds.oci, size, architecture: "amd64" }).ocpus).toBe(cloudSizes[size].vcpu / 2);
  }
  expect(estimateMonthly(clouds.oci).minorUnits).toBeLessThan(estimateMonthly({ ...clouds.oci, architecture: "amd64" }).minorUnits);
  const mainland = { ...clouds.volcengine, region: "cn-beijing" };
  expect(deliveryCloud.safeParse(mainland).success).toBeFalse();
  expect(deliveryCloud.safeParse({ ...mainland, domain: "app.example.cn", icpFiled: true }).success).toBeTrue();
  expect(deliveryCloud.parse(clouds.volcengine)).toEqual(clouds.volcengine);
  expect(estimateMonthly(mainland).currency).toBe("CNY");
  expect(estimateMonthly(clouds.volcengine).currency).toBe("USD");
  expect(providerGuides.oci.comingSoon && providerGuides.volcengine.comingSoon).toBeTrue();
  const digest = "a".repeat(64);
  const cidr = "203.0.113.4/32";
  const approved = planFor(clouds.oci, ociLocation, digest, cidr, "fixture");
  expect(approvedInfrastructure(clouds.oci, approved, digest, cidr).architecture).toBe("arm64");
  expect(() => approvedInfrastructure({ ...clouds.oci, architecture: "amd64" }, approved, digest, cidr)).toThrow("adapter_failed");
});
