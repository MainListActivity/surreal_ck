import { expect, test } from "bun:test";
import { cloudOrderNames, huaweiAgencyPolicy, providerGuides } from "@surreal-ck/shared/delivery-cloud-authorization";
import { digitalOceanScopes, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { deliveryCloud } from "@surreal-ck/shared/delivery-order";
import { digitalOceanAdapter } from "./digitalocean";
import { authorization, clouds, grants, huaweiAccount, huaweiCompany, huaweiProject, orderId, orderNames, otherOrder } from "./fixtures";
import { huaweiAdapter } from "./huawei";
import type { CloudIO } from "./io";
import { CloudOrderFiles } from "./local";
import { estimateMonthly, instanceType, planFor } from "./plan";
import { verifyPlan } from "./tofu";
import type { OrderCloud } from "./types";
import { rollbackCloud } from "./worker";

const signal = new AbortController().signal;
const none = async (): Promise<never> => { throw new Error("unexpected fixture call"); };
const marker = ORDER_TAG + "=" + orderId;
const validUuid = (suffix: string) => "00000000-0000-4000-8000-00000000000" + suffix;
const order = (cloud: OrderCloud["cloud"]) => ({ orderId, cloud, plan: undefined });

const source = { accessKey: "FAKEHWCOMPANYAK", secretKey: "FakeHuaweiCompanySecret", token: "FakeHuaweiCompanyToken" };
const sessionCredentials = { access_key_id: "FAKEHWSESSIONAK", secret_access_key: "FakeHuaweiSessionSecret", security_token: "FakeHuaweiSessionToken",
  expiration: "2099-01-01T00:00:00Z" };
const fakeImage = validUuid("1");
const fakeServer = validUuid("2");
const fakeDisk = validUuid("3");
const fakeEip = validUuid("4");
const fakeVPC = validUuid("5");

function fakeHuawei() {
  const state = {
    root: false, invalidProject: false, wrongAssumedIdentity: false, available: true, quota: 20, ipQuota: 2,
    bucket: false, bucketTag: orderId, fail: false,
  };
  const audit: unknown[] = [];
  const deletions: string[] = [];
  const taggedRows = new Map<string, { id: string; label: string }[]>([
    ["cloudservers", []], ["publicips", []], ["security-groups", []], ["subnets", []], ["vpcs", []],
  ]);
  const volumeIds = new Set<string>();
  const urlOf = (input: string | URL) => new URL(input);
  const io: CloudIO = {
    audit: event => audit.push(event),
    command: none,
    fetch: async (input, init) => {
      const url = urlOf(input);
      const path = url.pathname;
      const headers = new Headers(init?.headers);
      const token = headers.get("x-security-token");
      const method = init?.method ?? "GET";
      const stsUrn = "sts::" + huaweiAccount + ":assumed-agency:" + orderNames.resource + "/" + orderNames.resource;
      const assumedId = "fixture-agency:" + orderNames.resource;
      if (state.fail) throw new Error(Object.values(source).concat(Object.values(sessionCredentials)).join(" "));
      if (url.hostname.includes(".obs.")) {
        expect(headers.get("x-obs-security-token")).toBe(sessionCredentials.security_token);
        expect(headers.get("authorization")).toMatch(/^OBS FAKEHWSESSIONAK:[A-Za-z\d+/]+=*$/u);
        if (!state.bucket) return new Response(null, { status: 404 });
        if (method === "HEAD") return new Response(null);
        if (method === "DELETE") {
          state.bucket = false;
          deletions.push("bucket");
          return new Response(null, { status: 204 });
        }
        expect(url.search).toBe("?tagging");
        return new Response("<Tagging><TagSet><Tag><Key>" + ORDER_TAG + "</Key><Value>" + state.bucketTag + "</Value></Tag></TagSet></Tagging>");
      }
      expect(headers.get("x-sdk-date")).toMatch(/^\d{8}T\d{6}Z$/u);
      if (path === "/v5/caller-identity") {
        expect(headers.get("authorization")).toContain("Access=" + (token === source.token ? source.accessKey : sessionCredentials.access_key_id));
        if (token === source.token) return Response.json({ account_id: huaweiCompany,
          principal_id: state.root ? huaweiCompany : "fixture-user", principal_urn: state.root ? "iam::" + huaweiCompany + ":root" : authorization.huawei });
        return Response.json({ account_id: huaweiAccount, principal_id: assumedId, principal_urn: state.wrongAssumedIdentity ? stsUrn + "-foreign" : stsUrn });
      }
      if (path === "/v5/agencies/assume") {
        expect(method).toBe("POST");
        expect(token).toBe(source.token);
        expect(JSON.parse(String(init?.body))).toEqual({
          agency_urn: grants.huawei.agencyUrn, agency_session_name: orderNames.resource, external_id: orderNames.externalId,
          duration_seconds: 3600, policy: JSON.stringify(huaweiAgencyPolicy(orderId, clouds.huawei.region)),
        });
        return Response.json({ assumed_agency: { urn: stsUrn, id: assumedId }, credentials: sessionCredentials });
      }
      expect(token).toBe(sessionCredentials.security_token);
      expect(headers.get("authorization")).toContain("Access=" + sessionCredentials.access_key_id);
      if (path === "/v3/projects") return Response.json({ projects: [{
        id: huaweiProject, domain_id: state.invalidProject ? huaweiCompany : huaweiAccount, name: clouds.huawei.region, enabled: true,
      }] });
      expect(headers.get("x-project-id")).toBe(huaweiProject);
      if (path.endsWith("/availability-zones")) return Response.json({ availability_zones: [
        { availability_zone_id: "ap-southeast-1a", type: "Center", mode: "shared" },
        { availability_zone_id: "ap-southeast-1b", type: "Center", mode: state.available ? "shared" : "dedicated" },
      ] });
      if (path.endsWith("/flavors")) return Response.json({ flavors: [{
        id: "c7.xlarge.2", vcpus: "4", ram: 8192, os_extra_specs: {
          "cond:operation:status": "sellout", "cond:operation:az": "ap-southeast-1b(normal)",
        },
      }] });
      if (path === "/v2/cloudimages") return Response.json({ images: [
        { id: fakeImage, name: "Ubuntu 24.04 server 64bit", min_disk: 40, status: "active" },
      ] });
      if (path.endsWith("/limits")) return Response.json({ absolute: {
        maxTotalCores: state.quota, totalCoresUsed: 16, maxTotalInstances: 10, totalInstancesUsed: 5,
        maxTotalRAMSize: 32768, totalRAMUsed: 16384,
      } });
      if (path.endsWith("/quotas")) return Response.json({ quotas: { resources: [{ type: "publicIp", used: 1, quota: state.ipQuota }] } });
      for (const [kind, rows] of taggedRows) {
        if (path.endsWith("/" + kind + "/resource_instances/action")) {
          expect(JSON.parse(String(init?.body))).toMatchObject({ action: "filter", tags: [{ key: ORDER_TAG, values: [orderId] }] });
          const resources = rows.filter(row => row.label === orderId).map(row => ({
            resource_id: row.id, tags: [{ key: ORDER_TAG, value: row.label }],
          }));
          return Response.json({ resources, total_count: resources.length });
        }
        if (kind === "cloudservers" && path.endsWith("/cloudservers/delete")) {
          expect(JSON.parse(String(init?.body))).toEqual({ servers: [{ id: fakeServer }], delete_publicip: false, delete_volume: false });
          rows.splice(rows.findIndex(row => row.id === fakeServer), 1);
          volumeIds.delete(fakeDisk);
          deletions.push("cloudservers");
          return Response.json({ job_id: "fixture-job" }, { status: 202 });
        }
        if (!path.includes("/" + kind + "/")) continue;
        const [key, subresource] = path.split("/" + kind + "/")[1]?.split("/") ?? [];
        const found = rows.find(row => row.id === key);
        if (!found) return new Response(null, { status: 404 });
        if (method === "DELETE") {
          rows.splice(rows.indexOf(found), 1);
          deletions.push(kind);
          return new Response(null, { status: 204 });
        }
        if (subresource === "tags") return Response.json({ tags: [{ key: ORDER_TAG, value: found.label }] });
        if (kind === "cloudservers") return Response.json({ server: {
          "os-extended-volumes:volumes_attached": [{ id: fakeDisk, bootIndex: "0" }],
        } });
        if (kind === "publicips") return Response.json({ publicip: { port_id: null } });
        return Response.json({ resource: { id: found.id } });
      }
      if (path.endsWith("/cloudvolumes/" + fakeDisk)) return volumeIds.has(fakeDisk)
        ? Response.json({ volume: { id: fakeDisk } }) : new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    },
  };
  const adapter = huaweiAdapter(io, source, authorization.huawei ?? "fixture");
  return {
    state, audit, taggedRows, volumeIds, deletions, open: () => adapter.open(order(clouds.huawei), grants.huawei, signal),
  };
}

test("华为云仅下发受限 STS 会话，预检查验项目、可用区、Ubuntu 镜像和两类配额", async () => {
  const fixture = fakeHuawei();
  const session = await fixture.open();
  expect(session.environment).toEqual({ HW_ACCESS_KEY: sessionCredentials.access_key_id,
    HW_SECRET_KEY: sessionCredentials.secret_access_key, HW_SECURITY_TOKEN: sessionCredentials.security_token });
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  const flavor = instanceType(clouds.huawei);
  const location = await session.location(flavor);
  expect(location).toEqual({ zone: "ap-southeast-1b", image: fakeImage });
  if (!location) throw new Error("missing fixture location");
  expect(await session.quota(flavor, location)).toEqual({ vcpu: 4, ipv4: 1 });
  fixture.state.quota = 16;
  fixture.state.ipQuota = 1;
  expect(await session.quota(flavor, location)).toEqual({ vcpu: 0, ipv4: 0 });
  fixture.state.available = false;
  expect(await session.location(flavor)).toBeUndefined();
  fixture.state.invalidProject = true;
  await expect(fixture.open()).rejects.toThrow("permission_mismatch");
  fixture.state.invalidProject = false;
  fixture.state.wrongAssumedIdentity = true;
  await expect(fixture.open()).rejects.toThrow("permission_mismatch");
  fixture.state.root = true;
  await expect(fixture.open()).rejects.toThrow("root_credential");
  fixture.state.fail = true;
  const error: unknown = await fixture.open().catch((cause: unknown) => cause);
  expect(String(error)).toEndWith("adapter_failed");
  expect(JSON.stringify([error, fixture.audit])).not.toMatch(/FakeHuawei|FAKEHW/u);
});

test("华为云回滚重查已知资源标签与系统盘，保留其他订单资源", async () => {
  const { state, open, taggedRows, volumeIds, deletions } = fakeHuawei();
  taggedRows.get("cloudservers")?.push({ id: fakeServer, label: orderId });
  taggedRows.get("publicips")?.push({ id: fakeEip, label: orderId });
  taggedRows.get("vpcs")?.push({ id: fakeVPC, label: otherOrder });
  volumeIds.add(fakeDisk);
  state.bucket = true;
  const session = await open();
  await expect(rollbackCloud(session, orderId, [{ kind: "network", id: fakeVPC }], signal, async () => {}))
    .rejects.toThrow("adapter_failed");
  state.bucketTag = otherOrder;
  await expect(rollbackCloud(session, orderId, [], signal, async () => {})).rejects.toThrow("adapter_failed");
  expect(deletions).toEqual([]);
  state.bucketTag = orderId;
  await rollbackCloud(session, orderId, [], signal, async () => {});
  expect(deletions).toEqual(["cloudservers", "publicips", "bucket"]);
  expect(await session.inventory()).toEqual([]);
  expect(volumeIds.size).toBe(0);
  expect(taggedRows.get("vpcs")).toEqual([{ id: fakeVPC, label: otherOrder }]);
});

const doTag = ORDER_TAG + "-" + orderNames.resource;
const doRegion = { slug: clouds.digitalocean.region };
const doAddress = "203.0.113.77";
const foreignName = cloudOrderNames(otherOrder).resource;

function fakeDo() {
  const audit: unknown[] = [];
  const calls: string[] = [];
  const removed: string[] = [];
  const state = { allowWide: false, keyMatches: true, refuse: "", noDefault: false, noImage: false, space: false, bucketsFail: false,
    conflict: false, maxDroplets: 3, maxIps: 2, throwNetwork: false, pendingFirewallReads: 0, firewallFailed: false };
  const defaultVpc = { id: "default-vpc", name: "default", region: doRegion.slug, description: "", default: true };
  const droplets = new Map([["7", { id: 7, name: orderNames.resource, tags: [doTag], region: doRegion }]]);
  const volumes = new Map([["disk-fixture", { id: "disk-fixture", name: orderNames.resource, tags: [doTag], region: doRegion, droplet_ids: [7] }]]);
  const vpcs = new Map([["vpc-fixture", { id: "vpc-fixture", name: orderNames.resource, region: doRegion.slug, description: marker, default: false }]]);
  const firewalls = new Map([["fw-fixture", { id: "fw-fixture", name: orderNames.resource, tags: [doTag], droplet_ids: [] }]]);
  const ips = new Map([[doAddress, { ip: doAddress, region: doRegion, droplet: { id: 7 } as { id: number } | null }]]);
  const records = { droplets, volumes, vpcs, firewalls, reserved_ips: ips };
  const fields = { droplets: "droplet", volumes: "volume", vpcs: "vpc", firewalls: "firewall", reserved_ips: "reserved_ip" };
  let tag = true;
  const secretText = Object.values(grants.digitalocean).slice(1).join(" ");
  const io: CloudIO = {
    audit: event => audit.push(event),
    async fetch(input, init) {
      const url = new URL(input);
      const path = url.pathname.slice("/v2/".length);
      calls.push(path);
      expect(url.hostname).toBe("api.digitalocean.com");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + grants.digitalocean.apiToken);
      if (state.throwNetwork) throw new Error(secretText);
      if (path === state.refuse) return new Response(secretText, { status: 403 });
      if (["databases", "domains", "load_balancers"].includes(path)) return new Response(secretText, { status: state.allowWide ? 200 : 403 });
      if (path === "account") return Response.json({ account: { droplet_limit: state.maxDroplets, floating_ip_limit: state.maxIps } });
      if (path === "spaces/keys") return Response.json({ keys: [{
        name: state.keyMatches ? orderNames.resource : foreignName, access_key: grants.digitalocean.spacesAccessKey,
        grants: [{ bucket: "", permission: "fullaccess" }],
      }] });
      if (path === "sizes") return Response.json({ sizes: [{
        slug: "s-4vcpu-8gb", available: true, vcpus: 4, memory: 8192, regions: [doRegion.slug],
      }] });
      if (path === "regions") return Response.json({ regions: [{ ...doRegion, available: true, features: ["storage"] }] });
      if (path === "images") return Response.json({ images: [] });
      if (path === "images/ubuntu-24-04-x64") return state.noImage ? new Response(null, { status: 404 })
        : Response.json({ image: { public: true, slug: "ubuntu-24-04-x64", status: "available", regions: [doRegion.slug] } });
      if (path === "tags") return Response.json({ tags: [] });
      if (path === "vpcs/vpc-fixture/members") return Response.json({ members: [...droplets.values()] });
      if (path === "tags/" + doTag) {
        if (!tag) return new Response(null, { status: 404 });
        if (init?.method === "DELETE") {
          tag = false;
          removed.push("tag");
          return new Response(null, { status: 204 });
        }
        return Response.json({ tag: { name: doTag, resources: { count: droplets.size + volumes.size } } });
      }
      for (const key of Object.keys(records) as (keyof typeof records)[]) {
        const entries: ReadonlyMap<string, unknown> = records[key];
        if (path === key) return Response.json({
          [key]: [...(key === "vpcs" && !state.noDefault ? [defaultVpc] : []), ...entries.values()],
          meta: { total: entries.size },
        });
        if (!path.startsWith(key + "/")) continue;
        const id = path.slice(key.length + 1);
        if (!entries.has(id)) return new Response(null, { status: 404 });
        if (init?.method === "DELETE") {
          if (key === "reserved_ips" && state.conflict) {
            state.conflict = false;
            return new Response(secretText, { status: 409 });
          }
          records[key].delete(id);
          if (key === "droplets") for (const row of volumes.values()) row.droplet_ids = [];
          removed.push(key);
          return new Response(null, { status: 204 });
        }
        if (key === "firewalls") {
          const pending = state.pendingFirewallReads > 0;
          state.pendingFirewallReads = Math.max(0, state.pendingFirewallReads - 1);
          return Response.json({ firewall: { ...firewalls.get(id),
            status: state.firewallFailed ? "failed" : pending ? "waiting" : "succeeded",
            pending_changes: pending ? [{ droplet_id: 7 }] : [],
            inbound_rules: pending ? [{ protocol: "tcp", ports: "22" }] : [{ protocol: "tcp", ports: "443" }],
          } });
        }
        return Response.json({ [fields[key]]: entries.get(id) });
      }
      return new Response(null, { status: 404 });
    },
    async command({ argv, env }) {
      expect(env.AWS_ACCESS_KEY_ID).toBe(grants.digitalocean.spacesAccessKey);
      expect(env.AWS_SECRET_ACCESS_KEY).toBe(grants.digitalocean.spacesSecretKey);
      expect(argv.join(" ")).not.toContain(grants.digitalocean.spacesSecretKey);
      if (state.bucketsFail) return { code: 1, stderr: secretText, stdout: secretText };
      if (argv[2] === "head-bucket") return { code: 0, stderr: "", stdout: "" };
      if (argv[2] === "delete-bucket") {
        state.space = false;
        removed.push("bucket");
      }
      return { code: 0, stderr: "", stdout: JSON.stringify({ Buckets: state.space ? [{ Name: orderNames.resource }] : [] }) };
    },
  };
  const open = (patch: Partial<typeof grants.digitalocean> = {}) =>
    digitalOceanAdapter(io).open(order(clouds.digitalocean), { ...grants.digitalocean, ...patch }, signal);
  return { open, state, audit, calls, removed, droplets, volumes, vpcs, firewalls, ips };
}

test("DigitalOcean 比对作用域、探测实际读取权限与过宽授权，验证独立 Spaces 密钥", async () => {
  const fixture = fakeDo();
  const { open, state, audit, calls } = fixture;
  const missing = await open({ tokenScopes: digitalOceanScopes.slice(1).join(" ") + " api:write" });
  expect(await missing.permissions()).toEqual({ missing: ["account:read"], excess: true });
  expect(calls).toEqual([]);
  const session = await open();
  expect(await session.permissions()).toEqual({ missing: [], excess: false });
  state.refuse = "firewalls";
  expect(await session.permissions()).toEqual({ missing: ["firewall:read"], excess: false });
  state.refuse = "";
  state.allowWide = true;
  expect(await session.permissions()).toEqual({ missing: [], excess: true });
  state.allowWide = false;
  state.keyMatches = false;
  expect(await (await open()).permissions()).toEqual({ missing: ["spaces:order_key"], excess: false });
  state.keyMatches = true;
  state.bucketsFail = true;
  const cliError: unknown = await session.permissions().catch((error: unknown) => error);
  expect(String(cliError)).toEndWith("adapter_failed");
  state.throwNetwork = true;
  const httpError: unknown = await session.location("s-4vcpu-8gb").catch((error: unknown) => error);
  expect(String(httpError)).toEndWith("adapter_failed");
  expect(JSON.stringify([audit, cliError, httpError])).not.toMatch(/dop_v1_|FakeDigitalOcean|FAKEDIGITALOCEAN/u);
});

test("DigitalOcean 验证所选机房、规格、系统镜像、默认网络和两类余量", async () => {
  const { open, state } = fakeDo();
  const session = await open();
  const type = instanceType(clouds.digitalocean);
  const location = await session.location(type);
  expect(location).toEqual({ zone: doRegion.slug, image: "ubuntu-24-04-x64" });
  if (!location) throw new Error("missing fixture location");
  expect(await session.quota(type, location)).toEqual({ vcpu: 4, ipv4: 1 });
  state.maxDroplets = 1;
  state.maxIps = 1;
  expect(await session.quota(type, location)).toEqual({ vcpu: 0, ipv4: 0 });
  state.noDefault = true;
  expect(await session.location(type)).toBeUndefined();
  state.noDefault = false;
  state.noImage = true;
  expect(await session.location(type)).toBeUndefined();
});

test("DigitalOcean 交接回读防火墙，等实例上的规则生效后才确认撤权", async () => {
  const { open, state, calls } = fakeDo();
  const session = await open();
  const confirm = session.confirmSshClosed;
  if (!confirm) throw new Error("missing firewall check");
  state.pendingFirewallReads = 1;
  await confirm("fw-fixture");
  expect(calls).toEqual(["firewalls/fw-fixture", "firewalls/fw-fixture"]);
  state.firewallFailed = true;
  await expect(confirm("fw-fixture")).rejects.toThrow("adapter_failed");
});

test("DigitalOcean 回滚关联 IP 后再删 Droplet，缺失标签、未分配 IP 或外部归属会阻止删除", async () => {
  const { open, state, removed, calls, volumes, ips } = fakeDo();
  state.space = true;
  const session = await open();
  const disk = volumes.get("disk-fixture");
  const ip = ips.get(doAddress);
  if (!disk || !ip) throw new Error("missing fixtures");
  disk.tags = [ORDER_TAG + "-" + foreignName];
  await expect(rollbackCloud(session, orderId, [{ kind: "disk", id: disk.id }], signal, async () => {})).rejects.toThrow("adapter_failed");
  disk.tags = [doTag];
  await expect(rollbackCloud(session, orderId, [{ kind: "public_ip", id: "203.0.113.88" }], signal, async () => {}))
    .rejects.toThrow("adapter_failed");
  ip.droplet = null;
  await expect(rollbackCloud(session, orderId, [], signal, async () => {})).rejects.toThrow("adapter_failed");
  expect(removed).toEqual([]);
  ip.droplet = { id: 7 };
  state.conflict = true;
  await rollbackCloud(session, orderId, [], signal, async () => {});
  expect(removed).toEqual(["reserved_ips", "droplets", "volumes", "firewalls", "vpcs", "bucket", "tag"]);
  expect(calls.filter(path => path === "droplets").length).toBeGreaterThanOrEqual(3);
  expect(await session.inventory()).toEqual([]);
});

test("两家的档位与月费对应统一契约，华为云沿用境内备案二选一并保留上线状态", () => {
  for (const provider of ["huawei", "digitalocean"] as const) {
    const cloud = clouds[provider];
    const tiers = (["S", "M", "L"] as const).map(size => ({ ...cloud, size }));
    expect(new Set(tiers.map(instanceType)).size).toBe(3);
    const costs = tiers.map(estimateMonthly);
    expect(costs.map(row => row.minorUnits)).toEqual(costs.map(row => row.minorUnits).sort((a, b) => a - b));
    expect(providerGuides[provider].comingSoon).toBeTrue();
  }
  const mainland = { ...clouds.huawei, region: "cn-north-4" };
  expect(deliveryCloud.safeParse(mainland).success).toBeFalse();
  expect(deliveryCloud.safeParse({ ...mainland, domain: "app.example.test", icpFiled: false }).success).toBeFalse();
  expect(estimateMonthly(deliveryCloud.parse({ ...mainland, domain: "app.example.test", icpFiled: true })).currency).toBe("CNY");
  expect(estimateMonthly(deliveryCloud.parse(clouds.huawei)).currency).toBe("USD");
});

test("两家的 OpenTofu 交接只能关闭当前订单出口 CIDR 的 TCP 22", () => {
  const cidr = "203.0.113.8/32";
  const orderFiles = new CloudOrderFiles("/unused", orderId);
  const discovered = [{ kind: "firewall" as const, id: "fw-order", orderTag: orderId, rank: 0, remove: async () => {} }];
  const guard = (cloud: OrderCloud["cloud"]) => ({
    order: orderFiles, discovered, cloud, plan: planFor(cloud, { zone: cloud.region, image: "fixture" }, "a".repeat(64), cidr, "fixture"),
  });
  const change = (address: string, before: unknown, after: unknown, action = "update") => ({
    address, mode: "managed", change: { actions: [action], before, after },
  });
  const huawei = guard(clouds.huawei);
  const sg = { id: discovered[0]?.id };
  const rule = { id: "rule", description: marker, security_group_id: sg.id, ethertype: "IPv4", protocol: "tcp", direction: "ingress",
    port_range_min: 22, port_range_max: 22, remote_ip_prefix: cidr };
  const huaweiPlan = (before: unknown) => ({ resource_changes: [
    change("huaweicloud_networking_secgroup.order", sg, sg, "no-op"),
    change("huaweicloud_networking_secgroup_rule.ssh[0]", before, null, "delete"),
  ] });
  expect(verifyPlan(huaweiPlan(rule), huawei, false)).toBeTrue();
  expect(() => verifyPlan(huaweiPlan({ ...rule, remote_ip_prefix: "0.0.0.0/0" }), huawei, false)).toThrow();
  expect(() => verifyPlan(huaweiPlan({ ...rule, security_group_id: "another-sg" }), huawei, false)).toThrow();

  const digitalocean = guard(clouds.digitalocean);
  const http = { port_range: "80", protocol: "tcp", source_addresses: ["0.0.0.0/0"] };
  const ssh = { port_range: "22", protocol: "tcp", source_addresses: [cidr] };
  const firewall = { id: sg.id, tags: [doTag], inbound_rule: [http, ssh], outbound_rule: ["unchanged"], pending_changes: [] };
  const closed = { ...firewall, inbound_rule: [http], pending_changes: undefined };
  const doPlan = (before: unknown, after: unknown) => ({ resource_changes: [change("digitalocean_firewall.order", before, after)] });
  expect(verifyPlan(doPlan(firewall, closed), digitalocean, false)).toBeTrue();
  expect(() => verifyPlan(doPlan(firewall, { ...closed, inbound_rule: [] }), digitalocean, false)).toThrow();
  expect(() => verifyPlan(doPlan(firewall, { ...closed, tags: ["foreign"] }), digitalocean, false)).toThrow();
  expect(() => verifyPlan(doPlan(firewall, closed), { ...digitalocean, discovered: [] }, false)).toThrow();
});
