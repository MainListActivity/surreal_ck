import { isIP } from "node:net";
import { z } from "zod";
import { cloudSizes, deliveryPlan, deliveryResource, type DeliveryPlan } from "@surreal-ck/shared/delivery-order";
import { mediaPorts } from "../media-ports";
import type { Cloud, InstanceLocation } from "./types";
import { CloudError } from "./types";

const instances = {
  aws: { S: "c6i.xlarge", M: "c6i.2xlarge", L: "c6i.4xlarge" },
  gcp: { S: "e2-custom-4-8192", M: "e2-custom-8-16384", L: "e2-custom-16-32768" },
  azure: { S: "Standard_F4s_v2", M: "Standard_F8s_v2", L: "Standard_F16s_v2" },
  aliyun: { S: "ecs.c7.xlarge", M: "ecs.c7.2xlarge", L: "ecs.c7.4xlarge" },
} satisfies Record<Cloud["provider"], Record<Cloud["size"], string>>;

export function instanceType(cloud: Cloud): string {
  return instances[cloud.provider][cloud.size];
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
};

export function estimateMonthly(cloud: Cloud): DeliveryPlan["monthlyCost"] {
  const rate = rates[cloud.region];
  if (!rate) throw new CloudError("region_unavailable");
  const [hourly, disk, ip, bucket] = rate;
  return {
    currency: cloud.region === "cn-hangzhou" ? "CNY" : "USD",
    minorUnits: Math.round((hourly * sizes[cloud.size] * 730 + disk * cloudSizes[cloud.size].diskGb + ip + bucket * 100) * 100),
  };
}

const quantities = {
  aws: { network: 5, firewall: 11, bucket: 1 },
  gcp: { network: 2, firewall: 2, bucket: 1 },
  azure: { network: 2, firewall: 2, bucket: 2 },
  aliyun: { network: 2, firewall: 10, bucket: 1 },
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
      { kind: "ssh_key", quantity: 1 }, { kind: "server", quantity: 1 },
      { kind: "public_ip", quantity: 1 }, { kind: "disk", quantity: 1 }, { kind: "bucket", quantity: qty.bucket },
    ],
    inbound: inbound(cidr), monthlyCost: estimateMonthly(cloud),
    provisioning: { ...location, moduleDigest, revokeCommand, instanceType: instanceType(cloud), diskGb: cloudSizes[cloud.size].diskGb },
  });
}

export function approvedInfrastructure(cloud: Cloud, plan: DeliveryPlan, moduleDigest: string, cidr: string) {
  const infra = plan.provisioning;
  if (!infra || infra.moduleDigest !== moduleDigest || infra.instanceType !== instanceType(cloud)
    || infra.diskGb !== cloudSizes[cloud.size].diskGb) throw new CloudError("adapter_failed");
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
    access: z.enum(["s3", "gcs", "azureblob", "oss"]),
  }),
});
