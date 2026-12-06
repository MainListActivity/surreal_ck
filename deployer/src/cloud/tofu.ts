import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import type { DeliveryPlan } from "@surreal-ck/shared/delivery-order";
import { atomicFile } from "../atomic-file";
import { audited, baseEnv, decodeJson, json, type CloudIO } from "./io";
import { CloudOrderFiles, privateDirectory, readPrivate } from "./local";
import { outputSchema } from "./plan";
import { apiFailure, type Cloud, type CloudSession, type InventoryItem } from "./types";

type Input = {
  order: CloudOrderFiles;
  cloud: Cloud;
  plan: DeliveryPlan;
  account: CloudSession;
  publicKey: string;
  discovered: InventoryItem[];
  signal: AbortSignal;
};

export type ProvisionedCloud = z.infer<typeof outputSchema>;
export type CloudProvisioner = {
  digest(provider: Cloud["provider"]): Promise<string>;
  apply(input: Input): Promise<ProvisionedCloud>;
  closeSsh(input: Input): Promise<void>;
};

const moduleFiles = ["main.tf", "variables.tf"];
const readModule = (provider: Cloud["provider"]) => Promise.all(moduleFiles.map(name =>
  Bun.file(new URL("../../tofu/" + provider + "/" + name, import.meta.url)).text()));

function hash(files: string[]) {
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

function cloudInit(orderId: string, publicKey: string, consoleKey: boolean): string {
  // 只向云串口写主机公钥。登录公钥由 cloud-init 安装一次，元数据代理不会在重启时恢复。
  const hostKey = "cut -d ' ' -f 1,2 /etc/ssh/ssh_host_ed25519_key.pub";
  return "#cloud-config\n" + [
    "disable_root: true",
    ...(!consoleKey ? ["allow_public_ssh_keys: false"] : []),
    "ssh_pwauth: false",
    "users:",
    "  - name: ubuntu",
    "    groups: [sudo]",
    "    sudo: ALL=(ALL) NOPASSWD:ALL",
    "    shell: /bin/bash",
    "    lock_passwd: true",
    "    ssh_authorized_keys: [" + JSON.stringify(publicKey) + "]",
    ...(consoleKey ? [
      "runcmd:",
      "  - " + JSON.stringify("printf 'MAPLAYER_HOST_KEY " + orderId + " %s\\n' \"$(" + hostKey + ")\" >/dev/console"),
    ] : []),
  ].join("\n") + "\n";
}

const resourceState = z.looseObject({
  id: z.string(),
  tags: z.union([z.record(z.string(), z.string()), z.array(z.string())]).nullish(),
  labels: z.record(z.string(), z.string()).nullish(),
  description: z.string().nullish(),
  body: z.object({ properties: z.object({ description: z.string() }).optional() }).nullish(),
});
const changeSchema = z.object({
  address: z.string(),
  mode: z.enum(["managed", "data"]),
  change: z.object({
    actions: z.array(z.string()),
    before: resourceState.nullable(),
    after: z.unknown().optional(),
  }),
});

const sshAddresses: Partial<Record<Cloud["provider"], string>> = {
  aws: "aws_vpc_security_group_ingress_rule.ssh[0]",
  gcp: "google_compute_firewall.ssh[0]",
  azure: "azapi_resource.ssh[0]",
  aliyun: "alicloud_security_group_rule.ssh[0]",
};

type PlanCheck = Pick<Input, "cloud" | "order" | "discovered"> & { plan?: DeliveryPlan };

function ownsFirewall(input: PlanCheck, id: string) {
  return input.discovered.some(item => item.kind === "firewall" && item.id === id && item.orderTag === input.order.orderId);
}

function removesHuaweiSshRule(before: z.infer<typeof resourceState> | null, input: PlanCheck, marker: string) {
  const rule = resourceState.extend({
    security_group_id: z.string(), direction: z.literal("ingress"), ethertype: z.literal("IPv4"), protocol: z.literal("tcp"),
    port_range_min: z.literal(22), port_range_max: z.literal(22), remote_ip_prefix: z.string(),
  }).safeParse(before).data;
  return Boolean(rule && rule.description === marker && ownsFirewall(input, rule.security_group_id)
    && rule.remote_ip_prefix === input.plan?.inbound.find(row => row.from === 22)?.source);
}

function removesVolcengineSshRule(before: z.infer<typeof resourceState> | null, input: PlanCheck, marker: string) {
  const rule = resourceState.extend({
    security_group_id: z.string(), direction: z.literal("ingress"), protocol: z.literal("tcp"), policy: z.literal("accept"),
    port_start: z.literal(22), port_end: z.literal(22), cidr_ip: z.string(), source_group_id: z.literal("").nullish(),
  }).safeParse(before).data;
  return Boolean(rule && rule.description === marker && ownsFirewall(input, rule.security_group_id)
    && rule.cidr_ip === input.plan?.inbound.find(row => row.from === 22)?.source);
}

function removesSshRule(row: z.infer<typeof changeSchema>, input: PlanCheck, marker: string) {
  const { before, after: rawAfter } = row.change;
  const after = resourceState.safeParse(rawAfter).data;
  const source = input.plan?.inbound.find(rule => rule.from === 22)?.source;
  if (!before || !after || !source) return false;
  if (input.cloud.provider === "oci" && row.address === "oci_core_security_list.order" && ownsFirewall(input, before.id)) {
    const ingress = z.looseObject({ protocol: z.string(), source: z.string(), source_type: z.string(),
      description: z.string().nullish(), tcp_options: z.array(z.looseObject({ min: z.number(), max: z.number(),
        source_port_range: z.array(z.unknown()).nullish() })).nullish() });
    const state = resourceState.extend({ freeform_tags: z.record(z.string(), z.string()), ingress_security_rules: z.array(ingress) });
    const { ingress_security_rules: previous, ...remaining } = json(state, before);
    const { ingress_security_rules: next, ...nextRemaining } = json(state, after);
    const keep = previous.filter(rule => {
      const [tcp] = rule.tcp_options ?? [];
      return !(rule.protocol === "6" && rule.source === source && rule.source_type === "CIDR_BLOCK" && rule.description === marker
        && rule.tcp_options?.length === 1 && tcp?.min === 22 && tcp.max === 22 && !tcp.source_port_range?.length);
    });
    return remaining.freeform_tags[ORDER_TAG] === input.order.orderId && previous.length - keep.length === 1
      && keep.length === next.length && isDeepStrictEqual(remaining, nextRemaining)
      && keep.every(rule => next.some(entry => isDeepStrictEqual(entry, rule)));
  }
  if (input.cloud.provider === "digitalocean" && row.address === "digitalocean_firewall.order" && ownsFirewall(input, before.id)) {
    const inbound = z.looseObject({ protocol: z.string(), port_range: z.string(), source_addresses: z.array(z.string()) });
    const empty = z.array(z.unknown()).max(0).nullish();
    const sshOnly = inbound.extend({ source_droplet_ids: empty, source_load_balancer_uids: empty,
      source_kubernetes_ids: empty, source_tags: empty });
    const state = resourceState.extend({ inbound_rule: z.array(inbound) });
    const { inbound_rule: previous, status: _status, pending_changes: _pending, ...remaining } = json(state, before);
    const { inbound_rule: next, status: _nextStatus, pending_changes: _nextPending, ...nextRemaining } = json(state, after);
    const keep = previous.filter(rule => !(rule.port_range === "22" && rule.protocol === "tcp"
      && isDeepStrictEqual(rule.source_addresses, [source]) && sshOnly.safeParse(rule).success));
    return previous.length - keep.length === 1 && keep.length === next.length && isDeepStrictEqual(remaining, nextRemaining)
      && keep.every(rule => next.some(entry => isDeepStrictEqual(entry, rule)));
  }
  if (input.cloud.provider === "tencent" && row.address === "tencentcloud_security_group_rule_set.order") {
    const ingressRule = z.looseObject({ port: z.string(), protocol: z.string(), cidr_block: z.string().nullish(),
      description: z.string().nullish(), action: z.string() });
    const state = resourceState.extend({ ingress: z.array(ingressRule), egress: z.array(ingressRule).optional(), security_group_id: z.string() });
    const previous = json(state, before);
    const next = json(state, after);
    if (!input.discovered.some(item => item.kind === "firewall" && item.id === previous.security_group_id
      && item.orderTag === input.order.orderId)) return false;
    const { ingress, egress, version: _beforeVersion, ...remaining } = previous;
    const { ingress: nextIngress, egress: nextEgress, version: _afterVersion, ...nextRemaining } = next;
    const keep = ingress.filter(rule => !(rule.description === marker && rule.port === "22"
      && rule.protocol === "TCP" && rule.cidr_block === source && rule.action === "ACCEPT"));
    const withoutIndex = ({ policy_index: _index, ...rule }: z.infer<typeof ingressRule>) => rule;
    return ingress.length - keep.length === 1 && isDeepStrictEqual(remaining, nextRemaining)
      && isDeepStrictEqual(egress?.map(withoutIndex), nextEgress?.map(withoutIndex))
      && isDeepStrictEqual(keep.map(withoutIndex), nextIngress.map(withoutIndex));
  }
  if (input.cloud.provider === "hetzner" && row.address === "hcloud_firewall.order" && before.labels?.[ORDER_TAG] === input.order.orderId) {
    const rule = z.looseObject({ port: z.string(), protocol: z.string(), direction: z.string(),
      source_ips: z.array(z.string()).nullish(), description: z.string().nullish() });
    const state = resourceState.extend({ rule: z.array(rule) });
    const { rule: previous, ...remaining } = json(state, before);
    const { rule: next, ...nextRemaining } = json(state, after);
    const keep = previous.filter(rule => !(rule.description === marker && rule.port === "22"
      && rule.protocol === "tcp" && rule.direction === "in" && isDeepStrictEqual(rule.source_ips, [source])));
    return previous.length - keep.length === 1 && keep.length === next.length && isDeepStrictEqual(remaining, nextRemaining)
      && keep.every(rule => next.some(entry => isDeepStrictEqual(entry, rule)));
  }
  return false;
}

export function verifyPlan(raw: unknown, input: PlanCheck, sshOpen: boolean): boolean {
  const { resource_changes } = json(z.object({ resource_changes: z.array(changeSchema).default([]) }), raw);
  const managed = resource_changes.filter(row => row.mode === "managed");
  const hetznerAddresses = {
    server: "hcloud_server.order", public_ip: "hcloud_primary_ip.order", firewall: "hcloud_firewall.order",
    network: "hcloud_network.order", bucket: "minio_s3_bucket.backup",
  } as Partial<Record<InventoryItem["kind"], string>>;
  const digitalOceanAddresses = {
    server: "digitalocean_droplet.order", public_ip: "restapi_object.reserved_ip",
    firewall: "digitalocean_firewall.order", network: "digitalocean_vpc.order", disk: "digitalocean_volume.order",
    bucket: "digitalocean_spaces_bucket.backup", tag: "digitalocean_tag.order",
  } as Partial<Record<InventoryItem["kind"], string>>;
  const matchesState = (item: InventoryItem) => managed.some(row => {
    const { before } = row.change;
    if (input.cloud.provider === "oci" && item.kind === "bucket") {
      return row.address === "oci_objectstorage_bucket.backup" && before?.name === item.id;
    }
    return before?.id.toLowerCase() === item.id.toLowerCase()
      && (input.cloud.provider !== "hetzner" || row.address === hetznerAddresses[item.kind])
      && (input.cloud.provider !== "digitalocean" || row.address === digitalOceanAddresses[item.kind]);
  });
  const marker = ORDER_TAG + "=" + input.order.orderId;
  // 资源创建完成但尚未来得及写状态时，拦住再次创建，允许从标签清单回滚。
  if (input.discovered.some(row => row.orderTag !== input.order.orderId
    || (!row.implicit && !matchesState(row)))) apiFailure();
  let changed = false;
  for (const row of managed) {
    const { actions, before } = row.change;
    if (actions.length === 1 && actions[0] === "no-op") continue;
    if (sshOpen && actions.length === 1 && actions[0] === "create") {
      changed = true;
      continue;
    }
    if (!sshOpen && actions.length === 1 && actions[0] === "delete" && row.address === sshAddresses[input.cloud.provider]
      && ((!Array.isArray(before?.tags) && before?.tags?.[ORDER_TAG] === input.order.orderId) || before?.description === marker
        || before?.body?.properties?.description === marker)) {
      changed = true;
      continue;
    }
    if (!sshOpen && actions.length === 1 && actions[0] === "delete" && input.cloud.provider === "huawei"
      && row.address === "huaweicloud_networking_secgroup_rule.ssh[0]" && removesHuaweiSshRule(before, input, marker)) {
      changed = true;
      continue;
    }
    if (!sshOpen && actions.length === 1 && actions[0] === "delete" && input.cloud.provider === "volcengine"
      && row.address === "volcengine_security_group_rule.ssh[0]" && removesVolcengineSshRule(before, input, marker)) {
      changed = true;
      continue;
    }
    if (!sshOpen && actions.length === 1 && actions[0] === "update" && removesSshRule(row, input, marker)) {
      changed = true;
      continue;
    }
    apiFailure();
  }
  return changed;
}

export function openTofu(io: CloudIO): CloudProvisioner {
  async function apply(input: Input, sshOpen: boolean) {
    const { order, cloud, plan, account, publicKey, signal } = input;
    const infra = plan.provisioning ?? apiFailure();
    const cwd = join(await order.directory(), "tofu");
    await privateDirectory(cwd);
    const files = await readModule(cloud.provider);
    if (hash(files) !== infra.moduleDigest) apiFailure();
    await Promise.all(moduleFiles.map((name, i) => atomicFile(join(cwd, name), files[i] ?? apiFailure())));
    const cache = await privateDirectory(join(order.root, "provider-cache"));
    const names = cloudOrderNames(order.orderId);
    const pinsHostKey = cloud.provider === "tencent" || cloud.provider === "hetzner"
      || cloud.provider === "huawei" || cloud.provider === "digitalocean" || cloud.provider === "oci" || cloud.provider === "volcengine";
    const environment = {
      ...baseEnv(), ...account.environment, TF_INPUT: "0", TF_IN_AUTOMATION: "1", TF_CLI_CONFIG_FILE: "/dev/null",
      TF_PLUGIN_CACHE_DIR: cache, TF_VAR_state_passphrase: await order.tofuKey(),
      TF_VAR_config: JSON.stringify({
        order_id: order.orderId, name: names.resource, storage_name: names.azureStorage,
        account_id: account.accountId, region: cloud.region, zone: infra.zone, image: infra.image,
        instance_type: infra.instanceType, instance_size: cloud.size, disk_gb: infra.diskGb, ssh_public_key: publicKey,
        ...(infra.architecture ? { architecture: infra.architecture } : {}),
        cloud_init: cloudInit(order.orderId, publicKey, !pinsHostKey), ssh_open: sshOpen, inbound: plan.inbound,
        admin_cidrs: plan.inbound.filter(rule => rule.from === 22).map(rule => rule.source),
      }),
    };
    const call = (operation: string, args: string[], timeoutMs?: number) => audited(io, "tofu:" + operation, async () => {
      const result = await io.command({ argv: ["tofu", operation, ...args], env: environment, cwd, signal, timeoutMs })
        .catch(() => { signal.throwIfAborted(); return apiFailure(); });
      if (result.code !== 0) apiFailure();
      return result.stdout;
    });

    const savedPlan = "delivery.plan";
    await call("init", ["-input=false", "-no-color"], 5 * 60_000);
    const planArgs = ["-input=false", "-no-color", "-lock-timeout=10s", "-out=" + savedPlan];
    try {
      await call("plan", planArgs, 5 * 60_000);
      const raw = decodeJson(await call("show", ["-json", savedPlan]));
      const changed = verifyPlan(raw, input, sshOpen);
      if (changed) await call("apply", ["-input=false", "-no-color", "-lock-timeout=10s", savedPlan], 35 * 60_000);
      if (sshOpen) {
        const output = json(outputSchema, decodeJson(await call("output", ["-json", "delivery"])));
        if (pinsHostKey) {
          const key = json(z.string().regex(/^ssh-ed25519 [A-Za-z\d+/]{68}$/u),
            decodeJson(await call("output", ["-json", "ssh_host_key"])));
          const path = join(await order.directory(), "known_hosts");
          const entry = output.public_ip + " " + key + "\n";
          const saved = await readPrivate(path);
          if (saved && saved.toString("utf8") !== entry) apiFailure();
          if (!saved) await atomicFile(path, entry);
        }
        return output;
      }

      await call("plan", planArgs, 5 * 60_000);
      const readback = decodeJson(await call("show", ["-json", savedPlan]));
      if (verifyPlan(readback, { ...input, discovered: [] }, false)) apiFailure();
      if (account.confirmSshClosed) {
        const firewalls = input.discovered.filter(item => item.kind === "firewall");
        const [firewall] = firewalls;
        if (firewalls.length !== 1 || !firewall) apiFailure();
        await account.confirmSshClosed(firewall.id);
      }
    } finally {
      await rm(join(cwd, savedPlan), { force: true });
    }
  }

  return {
    digest: async (provider) => hash(await readModule(provider)),
    apply: async input => await apply(input, true) ?? apiFailure(),
    closeSsh: async input => { await apply(input, false); },
  };
}
