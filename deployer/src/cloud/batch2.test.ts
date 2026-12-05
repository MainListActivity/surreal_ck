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
const env = { HCLOUD_TOKEN: grants.hetzner.apiToken, MINIO_USER: grants.hetzner.s3AccessKey, MINIO_PASSWORD: grants.hetzner.s3SecretKey };
const session: CloudSession = {
  accountId: "project", environment: env, identity: "temporary", permissions: async () => ({ excess: false, missing: [] }),
  quota: async () => undefined, inventory: async () => [], location: async () => location,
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

test("无云串口时固定主机公钥，重启后确认撤销，交付报告和审计不含凭证", async () => {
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
    let sshClosed = false;
    const remote = fakeSshHost({ orderId, orderDir: directory, agentSocket, failInstall: false,
      sshOpen: () => !sshClosed, pinWithoutConsole: true, loseRevokeResponse: true });
    remote.authorize(publicKey);
    let fail = true;
    let closureReadbacks = 0;
    const audit: unknown[] = [];
    const appRule = { direction: "in", protocol: "tcp", port: "80", source_ips: ["0.0.0.0/0"], description: marker };
    const sshRule = { ...appRule, port: "22", source_ips: [source] };
    const firewall = { id: "42", labels: { "maplayer-order": orderId }, rule: [appRule] };
    const io: CloudIO = {
      fetch: async () => { throw new Error("测试仅使用假命令"); },
      audit: event => audit.push(event),
      command: async ({ argv, env: commandEnv }) => {
        const config = JSON.parse(commandEnv.TF_VAR_config ?? "") as Record<string, unknown>;
        expect(config).toMatchObject({ instance_size: "S", admin_cidrs: [source], ssh_public_key: publicKey });
        expect(config.cloud_init).not.toContain("MAPLAYER_HOST_KEY");
        expect(argv.join(" ")).not.toMatch(/FakeHetzner|FakeS3/u);
        expect(commandEnv.HCLOUD_TOKEN).toBe(env.HCLOUD_TOKEN);
        const leaked = Object.values(env).join("\n");
        const result = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: leaked });
        if (argv[1] === "show") {
          if (fail) return { code: 0, stdout: leaked, stderr: leaked };
          if (config.ssh_open === false && !sshClosed) {
            return result(update("hcloud_firewall.order", { ...firewall, rule: [appRule, sshRule] }, firewall));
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
    const cloud = clouds.hetzner;
    const plan = planFor(cloud, location, await tofu.digest(cloud.provider), source, "fixture");
    const input = { order: files, cloud, plan, account: session, publicKey, discovered: [], signal };
    const failure: unknown = await tofu.apply(input).catch((error: unknown) => error);
    expect(String(failure)).toEndWith("adapter_failed");
    expect(String(failure)).not.toMatch(/FakeHetzner|FakeS3/u);
    fail = false;
    const provisioned = await tofu.apply(input);
    expect(provisioned).toEqual(output);
    expect(await Bun.file(join(directory, "known_hosts")).text()).toBe(output.public_ip + " " + remote.hostKey + "\n");

    const inputRoot = join(state, "inputs");
    await writeHostInputs(inputRoot, orderId, await generateLicenseKey(state));
    const issuer = new LicenseIssuer(state, { licensePayment: async () => ({
      orderId, environment: "sandbox", paidAt: "2026-12-05T00:00:00Z", licensee: "ctm_" + "a".repeat(26),
    }) });
    const identity = await cloudIdentity(state, {});
    const host = () => sshCloudHost(inputRoot, issuer, identity, { execute: remote.execute, agentSocket });
    const lease: DeliveryLease = { stage: "deploying", orderId, leaseId: leaseToken, credentialId: orderToken, checkpoint: 0, cloud, resources: [] };
    const target = { lease, output: provisioned, files, readConsole: undefined, signal };
    await host().install({ ...target, renewLease: async () => true });
    expect(remote.licenseInstalled).toBeTrue();
    await expect(host().revoke(target)).rejects.toThrow("SSH 会话失败");
    expect(remote.keyPresent).toBeFalse();
    await host().revoke(target);
    await tofu.closeSsh({ ...input, discovered: [{
      id: firewall.id, kind: "firewall", orderTag: orderId, rank: 0, remove: async () => {},
    }] });
    expect(sshClosed).toBeTrue();
    expect(closureReadbacks).toBe(1);
    await host().revoke(target);
    for (const file of ["delivery-report.json", "install-ssh-audit.json", "revoke-ssh-audit.json"]) {
      expect(await Bun.file(join(directory, file)).text()).not.toMatch(/FakeHetzner|FakeS3|dry-run-client|PRIVATE KEY/u);
    }
    expect(JSON.stringify(audit)).not.toMatch(/FakeHetzner|FakeS3/u);
  } finally {
    agent.kill();
    await agent.exited;
    await rm(state, { force: true, recursive: true });
  }
});
