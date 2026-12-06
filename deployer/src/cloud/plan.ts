import { isIP } from "node:net";
import { z } from "zod";
import { cloudSizes, deliveryPlan, deliveryResource, isMainlandRegion, type DeliveryPlan } from "@surreal-ck/shared/delivery-order";
import { mediaPorts } from "../media-ports";
import type { Cloud, InstanceLocation } from "./types";
import { CloudError } from "./types";

const instances = {
  aws: { S: "c6i.xlarge", M: "c6i.2xlarge", L: "c6i.4xlarge" },
  gcp: { S: "e2-custom-4-8192", M: "e2-custom-8-16384", L: "e2-custom-16-32768" },
  azure: { S: "Standard_F4s_v2", M: "Standard_F8s_v2", L: "Standard_F16s_v2" },
  aliyun: { S: "ecs.c7.xlarge", M: "ecs.c7.2xlarge", L: "ecs.c7.4xlarge" },
  tencent: { S: "S5.LARGE8", M: "S5.2XLARGE16", L: "S5.4XLARGE32" },
  hetzner: { S: "cpx32", M: "cpx42", L: "cpx62" },
  huawei: { S: "c7.xlarge.2", M: "c7.2xlarge.2", L: "c7.4xlarge.2" },
  digitalocean: { S: "s-4vcpu-8gb", M: "s-8vcpu-16gb", L: "c-16" },
  volcengine: { S: "ecs.c3i.xlarge", M: "ecs.c3i.2xlarge", L: "ecs.c3i.4xlarge" },
} satisfies Record<Exclude<Cloud["provider"], "oci">, Record<Cloud["size"], string>>;

export function ociShape(cloud: Cloud) {
  const arm = cloud.architecture === "arm64";
  const vcpusPerOcpu = arm ? 1 : 2;
  return {
    type: arm ? "VM.Standard.A1.Flex" : "VM.Standard.E4.Flex",
    limitPrefix: arm ? "standard-a1" : "standard-e4",
    ocpus: cloudSizes[cloud.size].vcpu / vcpusPerOcpu,
    memory: cloudSizes[cloud.size].ramGb,
    vcpusPerOcpu,
  };
}

export function instanceType(cloud: Cloud): string {
  return cloud.provider === "oci" ? ociShape(cloud).type : instances[cloud.provider][cloud.size];
}

const sizes = { S: 1, M: 2, L: 4 } as const;

// 内置预算费率。每行是 S 档每小时计算费、每 GiB 月磁盘费、每月 IPv4 费和每 GiB 月对象存储费。
const rates: Record<string, readonly [number, number, number, number]> = {
  "us-east-1": [0.17, 0.08, 3.65, 0.023],
  "eu-central-1": [0.21, 0.10, 3.65, 0.025],
  "ap-east-1": [0.24, 0.11, 3.65, 0.029],
  "us-central1": [0.12, 0.17, 3.65, 0.020],
  "europe-west3": [0.15, 0.20, 3.65, 0.023],
  "asia-east2": [0.16, 0.22, 3.65, 0.025],
  eastus: [0.17, 0.08, 3.65, 0.019],
  germanywestcentral: [0.21, 0.10, 3.65, 0.024],
  eastasia: [0.23, 0.11, 3.65, 0.027],
  "cn-hangzhou": [1.30, 0.80, 25, 0.12],
  "cn-hongkong": [0.23, 0.14, 5.0, 0.023],
  "ap-guangzhou": [0.85, 0.80, 25, 0.12],
  "ap-hongkong": [0.13, 0.14, 5.0, 0.023],
  "cn-north-4": [0.92, 0.80, 14.60, 0.12],
  "ap-southeast-1": [0.18, 0.14, 5.0, 0.025],
};

// 火山引擎 C3i、ESSD PL0 和标准 TOS 的按量预算。公网 IP 按流量计费。
const volcengineRates: Record<string, (typeof rates)[string]> = {
  "cn-beijing": [0.86, 0.80, 0, 0.12],
  "cn-hongkong": [0.21, 0.14, 0, 0.023],
};

// 德国月费上限，不含增值税。NVMe 根盘随规格计费，另计固定 IPv4 和对象存储月基础费。
// https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/
const hetznerMonthly = { S: 35.49, M: 69.49, L: 129.99 } as const;
// 基础型和 CPU 优化型 Droplet 的月费预算，另计块存储与 Spaces 月基础费。
// https://www.digitalocean.com/pricing/droplets
const digitalOceanMonthly = { S: 48, M: 96, L: 336 } as const;

export function estimateMonthly(cloud: Cloud): DeliveryPlan["monthlyCost"] {
  if (cloud.provider === "hetzner") {
    return { currency: "EUR", minorUnits: Math.round((hetznerMonthly[cloud.size] + 0.50 + 7.99) * 100) };
  }
  if (cloud.provider === "digitalocean") {
    return { currency: "USD", minorUnits: Math.round((digitalOceanMonthly[cloud.size] + cloudSizes[cloud.size].diskGb * 0.10 + 5) * 100) };
  }
  if (cloud.provider === "oci") {
    // AMD E4 每 OCPU 小时 $0.025，Ampere A1 $0.01。根盘按 Balanced 档预算。
    // https://www.oracle.com/cloud/price-list/
    const { ocpus, memory } = ociShape(cloud);
    const hourly = ocpus * (cloud.architecture === "arm64" ? 0.010 : 0.025) + memory * 0.0015;
    return { currency: "USD", minorUnits: Math.round((hourly * 730 + cloudSizes[cloud.size].diskGb * 0.0425 + 100 * 0.0255) * 100) };
  }
  const rate = (cloud.provider === "volcengine" ? volcengineRates : rates)[cloud.region];
  if (!rate) throw new CloudError("region_unavailable");
  const [hourly, disk, ip, bucket] = rate;
  return {
    currency: isMainlandRegion(cloud.region) ? "CNY" : "USD",
    minorUnits: Math.round((hourly * sizes[cloud.size] * 730 + disk * cloudSizes[cloud.size].diskGb + ip + bucket * 100) * 100),
  };
}

const quantities = {
  aws: { network: 5, firewall: 11, bucket: 1, sshKey: 1 },
  gcp: { network: 2, firewall: 2, bucket: 1, sshKey: 1 },
  azure: { network: 2, firewall: 2, bucket: 2, sshKey: 1 },
  aliyun: { network: 2, firewall: 10, bucket: 1, sshKey: 1 },
  tencent: { network: 2, firewall: 11, bucket: 1, sshKey: 0 },
  hetzner: { network: 2, firewall: 1, bucket: 1, sshKey: 0 },
  huawei: { network: 2, firewall: 11, bucket: 1, sshKey: 0 },
  digitalocean: { network: 1, firewall: 1, bucket: 1, sshKey: 0 },
  oci: { network: 4, firewall: 1, bucket: 1, sshKey: 0 },
  volcengine: { network: 2, firewall: 11, bucket: 1, sshKey: 0 },
} as const;

function inbound(port22: string): DeliveryPlan["inbound"] {
  const ssh = z.cidrv4().safeParse(port22);
  if (!ssh.success || !port22.endsWith("/32")) throw new CloudError("adapter_unavailable");
  const app = (protocol: "tcp" | "udp", from: number, to = from) => ({ protocol, from, to, source: "0.0.0.0/0" });
  return [
    { protocol: "tcp", from: 22, to: 22, source: port22 },
    app("tcp", 80), app("tcp", 443), app("udp", 443),
    app("tcp", mediaPorts.sfuTcp), app("udp", mediaPorts.sfuUdpStart, mediaPorts.sfuUdpEnd),
    app("tcp", mediaPorts.turn), app("udp", mediaPorts.turn), app("udp", mediaPorts.relayStart, mediaPorts.relayEnd),
  ];
}

export function planFor(cloud: Cloud, location: InstanceLocation, moduleDigest: string, cidr: string, revokeCommand: string): DeliveryPlan {
  const qty = quantities[cloud.provider];
  return deliveryPlan.parse({
    resources: [
      { kind: "network", quantity: qty.network }, { kind: "firewall", quantity: qty.firewall },
      ...(qty.sshKey ? [{ kind: "ssh_key", quantity: qty.sshKey }] : []), { kind: "server", quantity: 1 },
      { kind: "public_ip", quantity: 1 }, { kind: "disk", quantity: 1 }, { kind: "bucket", quantity: qty.bucket },
      ...(cloud.provider === "digitalocean" ? [{ kind: "tag", quantity: 1 }] : []),
    ],
    inbound: inbound(cidr), monthlyCost: estimateMonthly(cloud),
    ...(cloud.provider === "hetzner" ? { warnings: ["hetzner_project_token", "hetzner_quota_manual"] } : {}),
    ...(cloud.provider === "digitalocean" ? { warnings: ["digitalocean_scope_manual", "digitalocean_spaces_team"] } : {}),
    provisioning: { ...location, moduleDigest, revokeCommand, instanceType: instanceType(cloud), diskGb: cloudSizes[cloud.size].diskGb,
      ...(cloud.provider === "oci" ? { architecture: cloud.architecture ?? "amd64" } : {}) },
  });
}

export function approvedInfrastructure(cloud: Cloud, plan: DeliveryPlan, moduleDigest: string, cidr: string) {
  const infra = plan.provisioning;
  if (!infra || infra.moduleDigest !== moduleDigest || infra.instanceType !== instanceType(cloud)
    || infra.diskGb !== cloudSizes[cloud.size].diskGb
    || infra.architecture !== (cloud.provider === "oci" ? cloud.architecture ?? "amd64" : undefined)) throw new CloudError("adapter_failed");
  const expected = inbound(cidr);
  if (plan.inbound.length !== expected.length || expected.some((rule, i) => {
    const actual = plan.inbound[i];
    return !actual || actual.protocol !== rule.protocol || actual.from !== rule.from || actual.to !== rule.to || actual.source !== rule.source;
  })) throw new CloudError("adapter_failed");
  return infra;
}

export const outputSchema = z.strictObject({
  public_ip: z.string().refine(ip => isIP(ip) === 4),
  ssh_user: z.literal("ubuntu"),
  instance_id: z.string().min(1).max(512),
  resource_ids: z.array(deliveryResource).max(100),
  bucket: z.strictObject({
    endpoint: z.url().refine(endpoint => endpoint.startsWith("https://")),
    name: z.string().regex(/^[a-z\d][a-z\d-]{0,62}$/u),
    access: z.enum(["s3", "gcs", "azureblob", "oss", "cos", "obs"]),
  }),
});
