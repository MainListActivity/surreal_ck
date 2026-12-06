import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeliveryLease } from "@surreal-ck/shared/delivery-order";
import { fakeSshHost, writeHostInputs } from "../../acceptance/delivery-dry-run-host";
import { orderAgent } from "../agent";
import { generateLicenseKey, LicenseIssuer } from "../license";
import { clouds, grants, leaseToken, orderId, orderToken, otherOrder, output } from "./fixtures";
import { sshCloudHost } from "./host";
import { cloudIdentity } from "./identity";
import type { CloudIO } from "./io";
import { CloudOrderFiles } from "./local";
import { planFor } from "./plan";
import { openTofu, verifyPlan } from "./tofu";
import type { CloudSession } from "./types";

const source = "203.0.113.8/32";
const marker = "maplayer-order=" + orderId;
const location = { zone: "fsn1", image: "99" };
const providerEnvs = {
  hetzner: { HCLOUD_TOKEN: grants.hetzner.apiToken, MINIO_USER: grants.hetzner.s3AccessKey, MINIO_PASSWORD: grants.hetzner.s3SecretKey },
  huawei: { HW_ACCESS_KEY: "FakeHuaweiHostAK", HW_SECRET_KEY: "FakeHuaweiHostSK", HW_SECURITY_TOKEN: "FakeHuaweiHostSession" },
  digitalocean: { DIGITALOCEAN_TOKEN: grants.digitalocean.apiToken, TF_VAR_digitalocean_token: grants.digitalocean.apiToken,
    SPACES_ACCESS_KEY_ID: grants.digitalocean.spacesAccessKey, SPACES_SECRET_ACCESS_KEY: grants.digitalocean.spacesSecretKey },
  oci: { OCI_PRIVATE_KEY: "FakeOciHostSigningKey", OCI_FINGERPRINT: "FakeOciKeyFingerprint" },
  volcengine: { VOLCENGINE_ACCESS_KEY: "FakeVolcHostAK", VOLCENGINE_SECRET_KEY: "FakeVolcHostSK",
    VOLCENGINE_SESSION_TOKEN: "FakeVolcHostSession" },
};

function update(address: string, before: unknown, after: unknown) {
  return { resource_changes: [{ address, mode: "managed", change: { actions: ["update"], before, after } }] };
}

test("两个云的交接计划仅移除已确认 CIDR 的临时 SSH 规则", async () => {
  const order = new CloudOrderFiles("/unused", orderId);
  const labels = { "maplayer-order": orderId };
  const hcloudRule = { port: "80", protocol: "tcp", direction: "in", source_ips: ["0.0.0.0/0"], description: marker };
  const hcloudSSH = { ...hcloudRule, port: "22", source_ips: [source] };
  const hcloud = { id: "12", labels, rule: [hcloudSSH, hcloudRule] };
  const hcloudClosed = { ...hcloud, rule: [hcloudRule] };
  const guard = {
    cloud: clouds.hetzner, order, discovered: [], plan: planFor(clouds.hetzner, location, "a".repeat(64), source, "fixture"),
  };
  expect(verifyPlan(update("hcloud_firewall.order", hcloud, hcloudClosed), guard, false)).toBeTrue();
  expect(() => verifyPlan(update("hcloud_firewall.order", hcloud, { ...hcloudClosed, rule: [] }), guard, false)).toThrow();
  expect(() => verifyPlan(update("hcloud_firewall.order", { ...hcloud, labels: { "maplayer-order": otherOrder } },
    hcloudClosed), guard, false)).toThrow();

  const tencentRule = { action: "ACCEPT", description: marker, port: "80", protocol: "TCP", cidr_block: "0.0.0.0/0", policy_index: 1 };
  const tencentSSH = { ...tencentRule, port: "22", cidr_block: source, policy_index: 0 };
  const tencent = { id: "sg-order", security_group_id: "sg-order", ingress: [tencentSSH, tencentRule], version: "v1" };
  const tencentClosed = { ...tencent, version: undefined, ingress: [{ ...tencentRule, policy_index: undefined }] };
  const address = "tencentcloud_security_group_rule_set.order";
  const input = { ...guard, cloud: clouds.tencent, discovered: [{ id: "sg-order", kind: "firewall" as const, orderTag: orderId,
    rank: 0, remove: async () => {} }] };
  expect(verifyPlan(update(address, tencent, tencentClosed), input, false)).toBeTrue();
  expect(() => verifyPlan(update(address, tencent, tencentClosed), { ...input, discovered: [] }, false)).toThrow();
  expect(() => verifyPlan(update(address, tencent, tencentClosed), input, true)).toThrow();
  expect(() => verifyPlan(update(address, tencent, { ...tencentClosed, security_group_id: "sg-foreign" }), input, false)).toThrow();
});

test.each(["hetzner", "huawei", "digitalocean", "oci", "volcengine"] as const)("%s 固定主机公钥、恢复撤销，交付报告和审计不含凭证", async (provider) => {
  const state = await mkdtemp(join(tmpdir(), "dc2-"));
  const agentSocket = join(state, "agent");
  const agent = Bun.spawn(["ssh-agent", "-D", "-a", agentSocket], { stdout: "ignore", stderr: "ignore" });
  const signal = new AbortController().signal;
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await orderAgent(agentSocket).catch(() => undefined)) break;
      await Bun.sleep(20);
    }
    const files = new CloudOrderFiles(state, orderId);
    const directory = await files.directory();
    const { publicKey } = await files.sshKey();
    const env = providerEnvs[provider];
    const secrets = Object.values(env);
    let confirmedFirewall = false;
    const session: CloudSession = {
      accountId: "project", environment: env, identity: "temporary", permissions: async () => ({ excess: false, missing: [] }),
      quota: async () => undefined, inventory: async () => [], location: async () => location,
      confirmSshClosed: provider === "digitalocean" ? async key => {
        expect(key).toBe(firewall.id);
        expect(closureReadbacks).toBe(1);
        confirmedFirewall = true;
      } : undefined,
    };
    const redact = (content: string) => { for (const secret of secrets) {
      expect(content).not.toContain(secret.slice(0, 12));
      expect(content).not.toContain(secret.slice(-12));
    } };
    let sshClosed = false;
    const remote = fakeSshHost({ orderId, orderDir: directory, agentSocket, failInstall: false,
      sshOpen: () => !sshClosed, pinWithoutConsole: true, loseRevokeResponse: true,
      architecture: provider === "oci" ? "arm64" : "amd64" });
    remote.authorize(publicKey);
    let fail = true;
    let closureReadbacks = 0;
    const audit: unknown[] = [];
    const appRule = { direction: "in", protocol: "tcp", port: "80", source_ips: ["0.0.0.0/0"], description: marker };
    const sshRule = { ...appRule, port: "22", source_ips: [source] };
    const firewall = { id: "42", labels: { "maplayer-order": orderId }, rule: [appRule] };
    const doRule = { protocol: "tcp", port_range: "80", source_addresses: ["0.0.0.0/0"] };
    const doClosed = { id: firewall.id, inbound_rule: [doRule], tags: ["maplayer-order-ml-" + orderId.slice(4)] };
    const ociRule = (source: string, port: number) => ({
      source, protocol: "6", source_type: "CIDR_BLOCK", tcp_options: [{ min: port, max: port }], description: marker,
    });
    const ociClosed = { id: firewall.id, freeform_tags: firewall.labels, ingress_security_rules: [ociRule("0.0.0.0/0", 80)] };
    const closePlan = {
      hetzner: update("hcloud_firewall.order", { ...firewall, rule: [appRule, sshRule] }, firewall),
      digitalocean: update("digitalocean_firewall.order", {
        ...doClosed, inbound_rule: [doRule, { ...doRule, port_range: "22", source_addresses: [source] }],
      }, doClosed),
      huawei: { resource_changes: [
        { address: "huaweicloud_networking_secgroup.order", mode: "managed", change: { actions: ["no-op"], before: { id: firewall.id } } },
        { address: "huaweicloud_networking_secgroup_rule.ssh[0]", mode: "managed", change: {
          actions: ["delete"], before: { id: "ssh-fixture", security_group_id: firewall.id, description: marker,
            direction: "ingress", ethertype: "IPv4", protocol: "tcp", port_range_min: 22, port_range_max: 22, remote_ip_prefix: source },
        } },
      ] },
      oci: update("oci_core_security_list.order", { ...ociClosed,
        ingress_security_rules: [ociRule(source, 22), ...ociClosed.ingress_security_rules] }, ociClosed),
      volcengine: { resource_changes: [
        { address: "volcengine_security_group.order", mode: "managed", change: { actions: ["no-op"], before: { id: firewall.id } } },
        { address: "volcengine_security_group_rule.ssh[0]", mode: "managed", change: {
          actions: ["delete"], before: { id: "ssh-fixture", security_group_id: firewall.id, description: marker,
            direction: "ingress", protocol: "tcp", policy: "accept", port_start: 22, port_end: 22, cidr_ip: source },
        } },
      ] },
    };
    const cloud = clouds[provider];
    const scopedFirewall = [{ id: firewall.id, kind: "firewall" as const, orderTag: orderId, rank: 0, remove: async () => {} }];
    if (provider === "oci" || provider === "volcengine") {
      const plan = planFor(cloud, location, "a".repeat(64), "203.0.113.99/32", "fixture");
      expect(() => verifyPlan(closePlan[provider], { cloud, order: files, discovered: scopedFirewall, plan }, false)).toThrow("adapter_failed");
    }
    const io: CloudIO = {
      fetch: async () => { throw new Error("测试仅使用假命令"); },
      audit: event => audit.push(event),
      command: async ({ argv, env: commandEnv }) => {
        const config = JSON.parse(commandEnv.TF_VAR_config ?? "") as Record<string, unknown>;
        expect(config).toMatchObject({ instance_size: "S", admin_cidrs: [source], ssh_public_key: publicKey });
        if (provider === "oci") expect(config.architecture).toBe("arm64");
        expect(config.cloud_init).not.toContain("MAPLAYER_HOST_KEY");
        redact(argv.join(" "));
        expect(commandEnv).toMatchObject(env);
        const leaked = secrets.join("\n");
        const result = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: leaked });
        if (argv[1] === "show") {
          if (fail) return { code: 0, stdout: leaked, stderr: leaked };
          if (config.ssh_open === false && !sshClosed) {
            return result(closePlan[provider]);
          }
          if (sshClosed) closureReadbacks++;
          return result({});
        }
        if (argv[1] === "apply" && config.ssh_open === false) {
          expect(remote.keyPresent).toBeFalse();
          sshClosed = true;
        }
        if (argv[1] === "output") return result(argv.at(-1) === "ssh_host_key" ? remote.hostKey : output);
        return result({});
      },
    };
    const tofu = openTofu(io);
    const plan = planFor(cloud, location, await tofu.digest(cloud.provider), source, "fixture");
    const input = { order: files, cloud, plan, account: session, publicKey, discovered: [], signal };
    const failure: unknown = await tofu.apply(input).catch((error: unknown) => error);
    expect(String(failure)).toEndWith("adapter_failed");
    redact(String(failure));
    fail = false;
    const provisioned = await tofu.apply(input);
    expect(provisioned).toEqual(output);
    expect(await Bun.file(join(directory, "known_hosts")).text()).toBe(output.public_ip + " " + remote.hostKey + "\n");

    const inputRoot = join(state, "inputs");
    await writeHostInputs(inputRoot, orderId, await generateLicenseKey(state), undefined, provider === "oci" ? "arm64" : "amd64");
    const issuer = new LicenseIssuer(state, { licensePayment: async () => ({
      orderId, environment: "sandbox", paidAt: "2026-12-05T00:00:00Z", licensee: "ctm_" + "a".repeat(26),
    }) });
    const identity = await cloudIdentity(state, {});
    const host = () => sshCloudHost(inputRoot, issuer, identity, { agentSocket, execute: (args, stdin, timeout, signal) => {
      if (provider === "digitalocean" && typeof stdin === "string" && stdin.includes("SCK_CLOUD_INIT_READY_V1")) {
        expect(stdin).toContain("findmnt -n -o SOURCE --mountpoint '/var/lib/surreal-ck-byoc'");
        expect(stdin).toContain("/dev/disk/by-id/scsi-0DO_Volume_");
      }
      return remote.execute(args, stdin, timeout, signal);
    } });
    const lease: DeliveryLease = { stage: "deploying", orderId, leaseId: leaseToken, credentialId: orderToken, checkpoint: 0, cloud, plan, resources: [] };
    const target = { lease, output: provisioned, files, readConsole: undefined, signal };
    await host().install({ ...target, renewLease: async () => true });
    expect(remote.licenseInstalled).toBeTrue();
    await expect(host().revoke(target)).rejects.toThrow("SSH 会话失败");
    expect(remote.keyPresent).toBeFalse();
    await host().revoke(target);
    await tofu.closeSsh({ ...input, discovered: scopedFirewall });
    expect(sshClosed).toBeTrue();
    expect(closureReadbacks).toBe(1);
    expect(confirmedFirewall).toBe(provider === "digitalocean");
    await host().revoke(target);
    for (const file of ["delivery-report.json", "install-ssh-audit.json", "revoke-ssh-audit.json"]) {
      const report = await Bun.file(join(directory, file)).text();
      redact(report);
      expect(report).not.toMatch(/dry-run-client|PRIVATE KEY/u);
    }
    redact(JSON.stringify(audit));
  } finally {
    agent.kill();
    await agent.exited;
    await rm(state, { force: true, recursive: true });
  }
});
