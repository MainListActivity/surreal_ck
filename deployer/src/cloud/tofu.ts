import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import type { DeliveryPlan } from "@surreal-ck/shared/delivery-order";
import { atomicFile } from "../atomic-file";
import { audited, baseEnv, json, type CloudIO } from "./io";
import { CloudOrderFiles, privateDirectory } from "./local";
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

function cloudInit(orderId: string, publicKey: string): string {
  // 只向云串口写主机公钥。登录公钥由 cloud-init 安装一次，元数据代理不会在重启时恢复。
  const hostKey = "cut -d ' ' -f 1,2 /etc/ssh/ssh_host_ed25519_key.pub";
  return "#cloud-config\n" + [
    "disable_root: true",
    "ssh_pwauth: false",
    "users:",
    "  - name: ubuntu",
    "    groups: [sudo]",
    "    sudo: ALL=(ALL) NOPASSWD:ALL",
    "    shell: /bin/bash",
    "    lock_passwd: true",
    "    ssh_authorized_keys: [" + JSON.stringify(publicKey) + "]",
    "runcmd:",
    "  - " + JSON.stringify("printf 'MAPLAYER_HOST_KEY " + orderId + " %s\\n' \"$(" + hostKey + ")\" >/dev/console"),
  ].join("\n") + "\n";
}

const changeSchema = z.object({
  address: z.string(),
  mode: z.enum(["managed", "data"]),
  change: z.object({
    actions: z.array(z.string()),
    before: z.object({
      id: z.string(),
      tags: z.record(z.string(), z.string()).nullable().optional(),
      description: z.string().nullable().optional(),
      body: z.object({ properties: z.object({ description: z.string() }).optional() }).nullable().optional(),
    }).nullable(),
  }),
});

const sshAddresses: Record<Cloud["provider"], string> = {
  aws: "aws_vpc_security_group_ingress_rule.ssh[0]",
  gcp: "google_compute_firewall.ssh[0]",
  azure: "azapi_resource.ssh[0]",
  aliyun: "alicloud_security_group_rule.ssh[0]",
};

export function verifyPlan(raw: unknown, input: Pick<Input, "cloud" | "order" | "discovered">, sshOpen: boolean): boolean {
  const { resource_changes } = json(z.object({ resource_changes: z.array(changeSchema).default([]) }), raw);
  const managed = resource_changes.filter(row => row.mode === "managed");
  const priorIds = new Set(managed.flatMap(row => row.change.before?.id.toLowerCase() ?? []));
  const marker = ORDER_TAG + "=" + input.order.orderId;
  // 资源创建完成但尚未来得及写状态时，拦住再次创建，允许从标签清单回滚。
  if (input.discovered.some(row => row.orderTag !== input.order.orderId
    || (!row.implicit && !priorIds.has(row.id.toLowerCase())))) apiFailure();
  let changed = false;
  for (const row of managed) {
    const { actions, before } = row.change;
    if (actions.length === 1 && actions[0] === "no-op") continue;
    if (sshOpen && actions.length === 1 && actions[0] === "create") {
      changed = true;
      continue;
    }
    if (!sshOpen && actions.length === 1 && actions[0] === "delete" && row.address === sshAddresses[input.cloud.provider]
      && (before?.tags?.[ORDER_TAG] === input.order.orderId || before?.description === marker
        || before?.body?.properties?.description === marker)) {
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
    const environment = {
      ...baseEnv(), ...account.environment, TF_INPUT: "0", TF_IN_AUTOMATION: "1", TF_CLI_CONFIG_FILE: "/dev/null",
      TF_PLUGIN_CACHE_DIR: cache, TF_VAR_state_passphrase: await order.tofuKey(),
      TF_VAR_config: JSON.stringify({
        order_id: order.orderId, name: names.resource, storage_name: names.azureStorage,
        account_id: account.accountId, region: cloud.region, zone: infra.zone, image: infra.image,
        instance_type: infra.instanceType, disk_gb: infra.diskGb, ssh_public_key: publicKey,
        cloud_init: cloudInit(order.orderId, publicKey), ssh_open: sshOpen, inbound: plan.inbound,
      }),
    };
    const call = (operation: string, args: string[], timeoutMs?: number) => audited(io, "tofu:" + operation, async () => {
      const result = await io.command({ argv: ["tofu", operation, ...args], env: environment, cwd, signal, timeoutMs });
      if (result.code !== 0) apiFailure();
      return result.stdout;
    });

    const savedPlan = "delivery.plan";
    await call("init", ["-input=false", "-no-color"], 5 * 60_000);
    const planArgs = ["-input=false", "-no-color", "-lock-timeout=10s", "-out=" + savedPlan];
    try {
      await call("plan", planArgs, 5 * 60_000);
      const raw = JSON.parse(await call("show", ["-json", savedPlan])) as unknown;
      const changed = verifyPlan(raw, input, sshOpen);
      if (changed) await call("apply", ["-input=false", "-no-color", "-lock-timeout=10s", savedPlan], 35 * 60_000);
      if (sshOpen) return json(outputSchema, JSON.parse(await call("output", ["-json", "delivery"])) as unknown);

      await call("plan", planArgs, 5 * 60_000);
      const readback = JSON.parse(await call("show", ["-json", savedPlan])) as unknown;
      if (verifyPlan(readback, { ...input, discovered: [] }, false)) apiFailure();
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
