import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliveryCloud, type CheckpointResult, type DeliveryLease, type DeliveryState } from "@surreal-ck/shared/delivery-order";
import { authorization, clouds, fakeCloud, grants, leaseToken, orderId, orderToken, otherOrder, output } from "./fixtures";
import { ApiError } from "./io";
import { CloudOrderFiles } from "./local";
import { cloudWorker, rollbackCloud } from "./worker";
import { verifyPlan } from "./tofu";
import { consoleHostKey } from "./host";
import { estimateMonthly } from "./plan";

const temp: string[] = [];
afterEach(async () => { await Promise.all(temp.splice(0).map(path => rm(path, { force: true, recursive: true }))); });
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "delivery-cloud-test-"));
  temp.push(path);
  return path;
}

const stageAfter = {
  provisioning: "deploying", deploying: "handover", handover: "completed", rolling_back: "rolled_back", preflight: "plan_ready",
} satisfies Record<DeliveryLease["stage"], DeliveryState>;

async function harness(cloud = clouds.aws as DeliveryLease["cloud"]) {
  const stateDir = await directory();
  let lease: DeliveryLease = { orderId, leaseId: leaseToken, checkpoint: 0, credentialId: orderToken, stage: "preflight", cloud, resources: [] };
  let state: DeliveryState = "credentials_pending";
  let revoked = false;
  let claimable = true;
  let renews = true;
  let erased = false;
  let stopAfterCreate = false;
  const { provider: _provider, ...grant } = grants[cloud.provider];
  let plaintext = JSON.stringify(grant);
  const results: CheckpointResult[] = [];
  const { events, inventory, insert, session, adapters, provisioner } = fakeCloud(cloud, orderId, {
    includeForeignInventory: true,
    onApply: ({ plan, publicKey }) => {
      expect(plan.inbound.filter(rule => rule.from === 22)).toEqual([{ from: 22, to: 22, protocol: "tcp", source: "203.0.113.8/32" }]);
      expect(publicKey).toEndWith("maplayer-order:" + orderId);
      if (stopAfterCreate) throw new Error("fixture secret-like output must not cross the checkpoint");
    },
    onCloseSsh: () => { expect(revoked).toBeTrue(); },
  });
  const run = cloudWorker({
    authorization, stateDir, productionCidr: "203.0.113.8/32", wait: async () => {},
    adapters,
    control: {
      claim: async () => claimable ? lease : null,
      renew: async (id, token) => {
        expect([id, token]).toEqual([orderId, leaseToken]);
        return renews;
      },
      checkpoint: async (id, token, result) => {
        expect([id, token]).toEqual([orderId, leaseToken]);
        results.push(result);
        if (result.kind === "plan") {
          claimable = false;
          lease = { ...lease, plan: result.plan };
          return (state = "plan_ready");
        }
        if (result.kind === "failed") {
          claimable = false;
          return (state = lease.stage === "preflight" ? "preflight_failed" : "failed");
        }
        state = stageAfter[lease.stage];
        claimable = state !== "completed" && state !== "rolled_back" && state !== "plan_ready";
        if (state === "deploying" || state === "handover") lease = { ...lease, stage: state, resources: result.resources ?? lease.resources };
        return state;
      },
    },
    vault: {
      decrypt: async (id) => { expect(id).toBe(orderToken); return Buffer.from(plaintext); },
      erase: async (id) => { expect(id).toBe(orderToken); erased = true; },
    },
    provisioner,
    host: {
      install: async ({ output: infrastructure, renewLease }) => {
        expect(infrastructure).toEqual(output);
        expect(await renewLease()).toBeTrue();
        events.push("ssh-install");
      },
      revoke: async () => { events.push("ssh-revoke"); revoked = true; },
      abandon: async () => { events.push("forget-ssh"); },
    },
  });

  return {
    run, results, events, session, insert, stateDir, inventory,
    get state() { return state; },
    get erased() { return erased; },
    replaceCredential: (value: unknown) => { plaintext = JSON.stringify(value); },
    stopAfterCreate: () => { stopAfterCreate = true; },
    loseLease: () => { renews = false; },
    approve: (update?: (plan: NonNullable<DeliveryLease["plan"]>) => void) => {
      const plan = lease.plan;
      if (!plan) throw new Error("missing fixture plan");
      update?.(plan);
      lease = { ...lease, stage: "provisioning", consent: { planHash: "c".repeat(64), at: "2026-12-04T00:00:00Z",
        termsVersion: "fixture", termsHash: "d".repeat(64) } };
      claimable = true;
    },
    rollback: () => { lease = { ...lease, stage: "rolling_back" }; claimable = true; },
  };
}

describe("订单控制面和云模块边界", () => {
  for (const cloud of Object.values(clouds)) {
    test(cloud.provider + " 从预检、同意到 SSH 交付和撤权", async () => {
      const h = await harness(cloud);
      expect(await h.run()).toBeTrue();
      expect(h.state).toBe("plan_ready");
      expect(h.events).toEqual(["permissions", "location", "quota"]);
      expect(await h.run()).toBeFalse();
      expect(h.events).not.toContain("apply");
      h.approve();
      await h.run();
      await h.run();
      await h.run();
      expect(h.state).toBe("completed");
      expect(h.events.filter(event => !["permissions", "location", "quota", "inventory"].includes(event)))
        .toEqual(["apply", "ssh-install", "ssh-revoke", "close-22"]);
      expect(h.erased).toBeTrue();
      expect(await Bun.file(join(h.stateDir, "orders", orderId, "ssh.key")).exists()).toBeFalse();
      const plan = h.results[0];
      if (plan?.kind !== "plan") throw new Error("missing plan");
      expect(plan.plan.monthlyCost.minorUnits).toBeGreaterThan(0);
      expect(plan.plan.provisioning?.revokeCommand).toContain(orderId.slice(4));
    });

    test(cloud.provider + " 开通中途失败后按标签回滚并回读两次", async () => {
      const h = await harness(cloud);
      await h.run();
      h.approve();
      h.stopAfterCreate();
      await h.run();
      expect(h.state).toBe("failed");
      expect(h.results.at(-1)).toEqual({ kind: "failed", code: "adapter_failed" });
      expect(h.erased).toBeFalse();
      h.rollback();
      await h.run();
      expect(h.state).toBe("rolled_back");
      expect(h.inventory.size).toBe(0);
      expect(h.events.slice(-6)).toEqual(["inventory", "remove:server-fixture", "remove:disk-fixture", "inventory", "inventory", "forget-ssh"]);
      expect(h.erased).toBeTrue();
    });
  }

  test("拒绝根凭证、拒绝失效租约并保留缺失权限项", async () => {
    const root = await harness();
    root.replaceCredential({ roleArn: "arn:aws:iam::111122223333:root" });
    await root.run();
    expect(root.results).toEqual([{ kind: "failed", code: "root_credential" }]);
    expect(root.events).toEqual([]);

    const tencent = await harness(clouds.tencent);
    tencent.replaceCredential({ secretId: "FAKE-ROOT-TENCENT-ID", secretKey: "FAKE-ROOT-TENCENT-KEY" });
    await tencent.run();
    expect(tencent.results).toEqual([{ kind: "failed", code: "root_credential" }]);
    expect(tencent.events).toEqual([]);
    expect(JSON.stringify(tencent.results)).not.toContain("FAKE-ROOT");

    const huawei = await harness(clouds.huawei);
    huawei.replaceCredential({ accessKey: "FAKE-ROOT-HW-AK", secretKey: "FAKE-ROOT-HW-SK" });
    await huawei.run();
    expect(huawei.results).toEqual([{ kind: "failed", code: "root_credential" }]);
    expect(huawei.events).toEqual([]);
    expect(JSON.stringify(huawei.results)).not.toContain("FAKE-ROOT-HW");

    const volcengine = await harness(clouds.volcengine);
    volcengine.replaceCredential({ accessKeyId: "FAKE-ROOT-VOLC-AK", secretAccessKey: "FAKE-ROOT-VOLC-SK" });
    await volcengine.run();
    expect(volcengine.results).toEqual([{ kind: "failed", code: "root_credential" }]);
    expect(volcengine.events).toEqual([]);
    expect(JSON.stringify(volcengine.results)).not.toContain("FAKE-ROOT-VOLC");

    const rights = await harness();
    rights.session.permissions = async () => ({ missing: ["ec2:TerminateInstances"], excess: true });
    await rights.run();
    expect(rights.results).toEqual([{ kind: "failed", code: "permission_mismatch", permissions: {
      missing: ["ec2:TerminateInstances"], excess: true,
    } }]);

    const lease = await harness();
    lease.loseLease();
    await expect(lease.run()).rejects.toThrow();
    expect(lease.events).toEqual([]);
    expect(lease.results).toEqual([]);
  });

  test("地域、配额和客户确认后的配置变更均在开通前拦截", async () => {
    const unavailable = await harness();
    unavailable.session.location = async () => undefined;
    await unavailable.run();
    expect(unavailable.results.at(-1)).toEqual({ kind: "failed", code: "region_unavailable" });

    const quota = await harness();
    quota.session.quota = async () => ({ vcpu: 10, ipv4: 0 });
    await quota.run();
    expect(quota.results.at(-1)).toEqual({ kind: "failed", code: "quota_insufficient" });

    const drift = await harness();
    await drift.run();
    drift.approve(plan => { plan.inbound[0]!.source = "198.51.100.99/32"; });
    await drift.run();
    expect(drift.events).not.toContain("apply");
    expect(drift.state).toBe("failed");
  });

  test("保留外部资源，回滚依赖冲突时再次按标签读回", async () => {
    const h = await harness();
    h.insert("outside", "disk", 1, otherOrder);
    const untouched = h.inventory.get("outside");
    if (!untouched) throw new Error("missing fixture");
    await expect(rollbackCloud(h.session, orderId, [], new AbortController().signal, async () => {})).rejects.toThrow();
    expect(h.inventory.get("outside")).toBe(untouched);

    h.inventory.delete("outside");
    h.insert("server-fixture", "server", 0);
    const item = h.inventory.get("server-fixture");
    if (!item) throw new Error("missing fixture");
    let retry = true;
    const original = item.remove;
    item.remove = async () => {
      if (retry) {
        retry = false;
        throw new ApiError(409, true);
      }
      await original();
    };
    await rollbackCloud(h.session, orderId, [], new AbortController().signal, async () => {});
    expect(h.inventory.size).toBe(0);
  });
});

test("配置加密订单密钥后重启仍使用同一个 SSH 公钥", async () => {
  const state = await directory();
  const first = new CloudOrderFiles(state, orderId);
  const { publicKey } = await first.sshKey();
  const same = await new CloudOrderFiles(state, orderId).sshKey();
  expect(same.publicKey).toBe(publicKey);
  const file = join(await first.directory(), "ssh-key.enc");
  const bytes = await readFile(file);
  expect(bytes.includes("PRIVATE KEY")).toBeFalse();
  expect(await first.tofuKey()).toBe(await new CloudOrderFiles(state, orderId).tofuKey());
  await first.eraseSsh();
  expect(await Bun.file(file).exists()).toBeFalse();
});

test("OpenTofu 计划校验只允许本单 SSH 规则删除和无漂移开通", async () => {
  const order = new CloudOrderFiles(await directory(), orderId);
  const input = { cloud: clouds.aws, order, discovered: [] };
  const change = (actions: string[], orderTag: string, address = "aws_vpc_security_group_ingress_rule.ssh[0]") => ({
    resource_changes: [{
      address, mode: "managed", change: { actions, before: { id: "sgr-fixture", tags: { "maplayer-order": orderTag } } },
    }],
  });
  expect(verifyPlan(change(["delete"], orderId), input, false)).toBeTrue();
  expect(() => verifyPlan(change(["delete"], otherOrder), input, false)).toThrow();
  expect(() => verifyPlan(change(["delete"], orderId, "aws_s3_bucket.backup"), input, false)).toThrow();
  expect(() => verifyPlan(change(["delete", "create"], orderId), input, true)).toThrow();
  const discovered = [{ id: "orphan", kind: "server" as const, orderTag: orderId, rank: 0, remove: async () => {} }];
  expect(() => verifyPlan(change(["create"], orderId), { ...input, discovered }, true)).toThrow();
});

test("仅从正确订单标记固定主机公钥，价目按地域和档位计算", async () => {
  const { publicKey } = await new CloudOrderFiles(await directory(), orderId).sshKey();
  const key = publicKey.split(" ").slice(0, 2).join(" ");
  expect(consoleHostKey("MAPLAYER_HOST_KEY " + otherOrder + " " + key, orderId)).toBeUndefined();
  expect(consoleHostKey("boot\nMAPLAYER_HOST_KEY " + orderId + " " + key + "\r\n", orderId)).toBe(key);
  expect(estimateMonthly({ ...clouds.aws, size: "M" }).minorUnits).toBeGreaterThan(estimateMonthly(clouds.aws).minorUnits);
  expect(estimateMonthly({ ...clouds.aliyun, region: "cn-hangzhou" }).currency).toBe("CNY");
});

test("腾讯云广州强制已备案域名，香港可直接开通，Hetzner 预检披露项目权限与配额限制", async () => {
  const mainland = { ...clouds.tencent, region: "ap-guangzhou" };
  expect(deliveryCloud.safeParse(mainland).success).toBeFalse();
  expect(deliveryCloud.safeParse({ ...mainland, domain: "app.example.test", icpFiled: false }).success).toBeFalse();
  const filed = deliveryCloud.parse({ ...mainland, domain: "app.example.test", icpFiled: true });
  expect(estimateMonthly(filed).currency).toBe("CNY");
  expect(estimateMonthly(deliveryCloud.parse(clouds.tencent)).currency).toBe("USD");

  const hetzner = await harness(clouds.hetzner);
  await hetzner.run();
  expect(hetzner.results.at(-1)).toMatchObject({ kind: "plan", plan: {
    warnings: ["hetzner_project_token", "hetzner_quota_manual"],
    monthlyCost: { currency: "EUR" },
  } });
});
