import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { gcpPolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, id, json, notFound, request, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

const compute = "https://compute.googleapis.com/compute/v1/";
const storage = "https://storage.googleapis.com/storage/v1/b/";
const manager = "https://cloudresourcemanager.googleapis.com/v1/projects/";
const extras = [
  "resourcemanager.projects.setIamPolicy", "resourcemanager.projects.delete",
  "iam.serviceAccountKeys.create", "compute.instances.setServiceAccount", "storage.buckets.setIamPolicy",
];
const usages = z.array(z.object({ metric: id, limit: z.number(), usage: z.number().nonnegative() }));
const regionSchema = z.object({ status: id, zones: z.array(id), quotas: usages });
const labels = z.record(z.string(), z.string()).optional();

export function gcpAdapter(io: CloudIO, companyToken: (signal: AbortSignal) => Promise<string>): CloudAdapter<"gcp"> {
  return {
    async open(order, grant, signal) {
      const { projectId } = grant;
      const names = cloudOrderNames(order.orderId);
      const project = "projects/" + projectId + "/";
      const region = order.cloud.region;
      const selectedZone = order.plan?.provisioning?.zone;
      const serviceAccount = names.resource + "@" + projectId + ".iam.gserviceaccount.com";
      const url = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" + serviceAccount + ":generateAccessToken";
      const impostor = await request(io, "gcp:generateAccessToken", url, signal, {
        method: "POST", headers: { Authorization: "Bearer " + await companyToken(signal), "Content-Type": "application/json" },
        body: JSON.stringify({ scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: "3600s" }),
      }).catch((error: unknown) => {
        if (error instanceof ApiError && [403, 404].includes(error.status)) throw new CloudError("credentials_invalid");
        throw error;
      });
      const { accessToken } = json(z.object({ accessToken: z.string().min(1) }), await impostor.json());

      const call = async (operation: string, url: string, method = "GET", body?: unknown) => {
        const res = await request(io, "gcp:" + operation, url, signal, {
          method, headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return res.status === 204 ? undefined : res.json() as Promise<unknown>;
      };
      const readRegion = async () => json(regionSchema, await call("regions.get", compute + project + "regions/" + region));

      async function permissions() {
        const requested = [...gcpPolicyActions, ...extras];
        const checked = json(z.object({ permissions: z.array(z.string()).default([]) }),
          await call("projects.testIamPermissions", manager + projectId + ":testIamPermissions", "POST", { permissions: requested }));
        const allowed = new Set(checked.permissions);
        return { missing: gcpPolicyActions.filter(permission => !allowed.has(permission)), excess: extras.some(permission => allowed.has(permission)) };
      }

      async function location(type: string) {
        // 自定义规格沿用 E2 的区域能力和配额。探测对应 CPU 档位的预定义机器类型。
        const cores = /^e2-custom-(4|8|16)-(?:8192|16384|32768)$/u.exec(type)?.[1];
        if (!cores) return;
        const probe = "e2-standard-" + cores;
        const regionInfo = await notFound(readRegion());
        if (regionInfo?.status !== "UP") return;
        const zones = regionInfo.zones.map(zone => zone.split("/").at(-1)).filter(zone => zone?.startsWith(region + "-")).sort();
        const image = await notFound(call("images.getFromFamily",
          compute + "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64"));
        if (!image) return;
        const { name, status } = json(z.object({ name: id, status: id }), image);
        if (status !== "READY") return;
        for (const zone of zones) {
          const zonePath = compute + project + "zones/" + zone;
          const details = await notFound(call("zones.get", zonePath));
          if (!details || json(z.object({ status: id }), details).status !== "UP") continue;
          if (await notFound(call("machineTypes.get", zonePath + "/machineTypes/" + probe))) {
            return { zone: zone ?? apiFailure(), image: "projects/ubuntu-os-cloud/global/images/" + name };
          }
        }
      }

      async function quota() {
        const [regionInfo, global] = await Promise.all([
          readRegion(),
          call("compute.projects.get", compute + "projects/" + projectId),
        ]);
        const globalQuotas = json(z.object({ quotas: usages }), global).quotas;
        const free = (quota: z.infer<typeof usages>[number]) => quota.limit - quota.usage;
        const regional = (metric: string) => free(regionInfo.quotas.find(row => row.metric === metric) ?? apiFailure());
        const allCpus = globalQuotas.find(row => row.metric === "CPUS_ALL_REGIONS");
        return {
          vcpu: Math.min(regional("CPUS"), allCpus ? free(allCpus) : Infinity),
          ipv4: Math.min(regional("STATIC_ADDRESSES"), regional("IN_USE_ADDRESSES")),
        };
      }

      async function inventory(known: readonly CloudResource[] = []): Promise<InventoryItem[]> {
        // 区域和可用区来自已确认计划，回滚与开通使用相同资源作用域。
        const zone = selectedZone;
        if (!zone || !zone.startsWith(region + "-")) return [];
        const keep = new Set(known.map(resource => resource.id));
        const path = [
          { kind: "server", rank: 0, path: "zones/" + zone + "/instances/" + names.resource },
          { kind: "disk", rank: 10, path: "zones/" + zone + "/disks/" + names.resource },
          { kind: "public_ip", rank: 10, path: "regions/" + region + "/addresses/" + names.resource },
          { kind: "firewall", rank: 10, path: "global/firewalls/" + names.resource + "-ssh" },
          { kind: "firewall", rank: 10, path: "global/firewalls/" + names.resource + "-app" },
          { kind: "network", rank: 20, path: "regions/" + region + "/subnetworks/" + names.resource },
          { kind: "network", rank: 30, path: "global/networks/" + names.resource },
        ] as const;
        const marker = ORDER_TAG + "=" + order.orderId;
        const resources = await Promise.all(path.map(async entry => {
          const resourceId = project + entry.path;
          const url = compute + resourceId;
          const raw = await notFound(call(entry.kind + ".get", url));
          if (!raw) return;
          const row = json(z.object({ description: z.string().optional(), labels }), raw);
          const orderTag = row.labels?.[ORDER_TAG] ?? (row.description === marker ? order.orderId : undefined);
          return {
            id: resourceId, kind: entry.kind, orderTag, rank: entry.rank,
            remove: async () => { await notFound(call(entry.kind + ".delete", url, "DELETE")); },
          };
        }));
        const list: InventoryItem[] = resources.filter(row => row !== undefined);
        const bucket = await notFound(call("buckets.get", storage + names.resource));
        if (bucket) {
          const info = json(z.object({ labels, projectNumber: id }), bucket);
          const { projectNumber } = json(z.object({ projectNumber: id }), await call("projects.get", manager + projectId));
          list.push({
            id: names.resource, kind: "bucket", orderTag: info.projectNumber === projectNumber ? info.labels?.[ORDER_TAG] : undefined,
            rank: 50, remove: async () => { await notFound(call("buckets.delete", storage + names.resource, "DELETE")); },
          });
        }
        // 名称为本订单保留，碰到其它归属时由协调器中止。
        if ([...keep].some(id => id.startsWith("projects/") && !id.startsWith(project))) apiFailure();
        return list;
      }

      return {
        accountId: projectId, identity: "temporary", environment: { GOOGLE_OAUTH_ACCESS_TOKEN: accessToken },
        permissions, location, quota, inventory,
        console: async (instanceId) => {
          const expected = project + "zones/" + selectedZone + "/instances/" + names.resource;
          if (instanceId !== expected) apiFailure();
          return json(z.object({ contents: z.string().default("") }),
            await call("instances.getSerialPortOutput", compute + instanceId + "/serialPort?port=1")).contents;
        },
      };
    },
  };
}
