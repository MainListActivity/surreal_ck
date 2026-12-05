import { z } from "zod";
import { cloudOrderNames, huaweiAgencyPolicy } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { cloudSizes } from "@surreal-ck/shared/delivery-order";
import { huaweiApi, huaweiBucket, type HuaweiAccess } from "./huawei-api";
import { ApiError, id, json, notFound, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

const caller = z.object({ account_id: id, principal_id: id, principal_urn: id });
const credentials = z.object({
  access_key_id: z.string().regex(/^[A-Za-z\d-]{1,128}$/u),
  secret_access_key: z.string().regex(/^\S{1,256}$/u),
  security_token: z.string().regex(/^\S{1,16384}$/u),
  expiration: z.iso.datetime({ offset: true }),
});
const tags = z.array(z.object({ key: z.string(), value: z.string() }));
const tagged = z.object({ resource_id: id, tags });
const uuid = z.uuid();
const projectShape = z.object({ id: id, domain_id: id, name: id, enabled: z.boolean() });
const ecsLimits = z.object({
  maxTotalCores: z.number().int(), totalCoresUsed: z.number().int().nonnegative(),
  maxTotalRAMSize: z.number().int(), totalRAMUsed: z.number().int().nonnegative(),
  maxTotalInstances: z.number().int(), totalInstancesUsed: z.number().int().nonnegative(),
});
const volumeAttachments = z.object({ server: z.object({
  "os-extended-volumes:volumes_attached": z.array(z.object({
    id: uuid, bootIndex: z.union([z.string(), z.number()]),
    delete_on_termination: z.union([z.boolean(), z.enum(["true", "false"])]).optional(),
  })),
}) });

function requirePermission(error: unknown): never {
  if (error instanceof ApiError && [401, 403].includes(error.status)) throw new CloudError("permission_mismatch");
  throw error;
}

function remaining(max: number, used: number) {
  return max === -1 ? Number.MAX_SAFE_INTEGER : Math.max(0, max - used);
}

function orderLabel(value: z.infer<typeof tags>) {
  const matches = value.filter(tag => tag.key === ORDER_TAG);
  return matches.length === 1 ? matches[0]?.value : undefined;
}

export function huaweiAdapter(io: CloudIO, source: HuaweiAccess, principal: string): CloudAdapter<"huawei"> {
  return {
    async open(order, grant, signal) {
      const { region, size } = order.cloud;
      const names = cloudOrderNames(order.orderId);
      const account = grant.agencyUrn.split(":")[2] ?? apiFailure();
      if (grant.agencyUrn !== "iam::" + account + ":agency:" + names.resource) throw new CloudError("credentials_invalid");
      const bootstrap = huaweiApi(io, source, region, signal);
      const company = json(caller, await bootstrap("sts", "caller", "/v5/caller-identity").catch(requirePermission));
      if (company.principal_urn.endsWith(":root") || company.principal_id === company.account_id) throw new CloudError("root_credential");
      if (company.principal_urn !== principal || !principal.startsWith("iam::" + company.account_id + ":user:")) {
        throw new CloudError("permission_mismatch");
      }
      const sessionName = names.resource;
      const assumed = json(z.object({ assumed_agency: z.object({ urn: id, id }), credentials }),
        await bootstrap("sts", "assume", "/v5/agencies/assume", "POST", {
          agency_urn: grant.agencyUrn, agency_session_name: sessionName, external_id: names.externalId,
          duration_seconds: 3600, policy: JSON.stringify(huaweiAgencyPolicy(order.orderId, region)),
        }).catch(requirePermission));
      const expectedUrn = "sts::" + account + ":assumed-agency:" + names.resource + "/" + sessionName;
      if (assumed.assumed_agency.urn !== expectedUrn || Date.parse(assumed.credentials.expiration) <= Date.now()) apiFailure();
      const access = { accessKey: assumed.credentials.access_key_id, secretKey: assumed.credentials.secret_access_key,
        token: assumed.credentials.security_token };
      const call = huaweiApi(io, access, region, signal, grant.projectId);
      const identity = json(caller, await call("sts", "assumed-caller", "/v5/caller-identity").catch(requirePermission));
      if (identity.account_id !== account || identity.principal_urn !== expectedUrn
        || identity.principal_id !== assumed.assumed_agency.id) throw new CloudError("permission_mismatch");

      const project = grant.projectId;
      const { projects } = json(z.object({ projects: z.array(projectShape) }),
        await call("iam", "projects", "/v3/projects?name=" + region).catch(requirePermission));
      if (!projects.some(row => row.id === project && row.name === region && row.domain_id === account && row.enabled)) {
        throw new CloudError("permission_mismatch");
      }

      const bucket = huaweiBucket(io, access, region, names.resource, signal);
      const ecs = "/v1/" + project + "/cloudservers";
      const tagPath = "/v2.0/" + project + "/";
      const readPath = "/v1/" + project + "/";
      const resources = [
        { service: "ecs", kind: "server", path: "cloudservers", tagBase: ecs, detail: ecs, rank: 0 },
        { service: "vpc", kind: "public_ip", path: "publicips", tagBase: tagPath + "publicips", detail: readPath + "publicips", rank: 10 },
        { service: "vpc", kind: "firewall", path: "security-groups", tagBase: tagPath + "security-groups",
          detail: "/v3/" + project + "/vpc/security-groups", rank: 20 },
        { service: "vpc", kind: "network", path: "subnets", tagBase: tagPath + "subnets", detail: readPath + "subnets", rank: 30 },
        { service: "vpc", kind: "network", path: "vpcs", tagBase: tagPath + "vpcs", detail: readPath + "vpcs", rank: 40 },
      ] as const;
      const readTags = async (resource: typeof resources[number], key: string) => {
        const data = await notFound(call(resource.service, resource.path + ":tags", resource.tagBase + "/" + key + "/tags"));
        return data === undefined ? undefined : json(z.object({ tags }), data).tags;
      };
      const listTagged = async (resource: typeof resources[number]) => {
        const result: z.infer<typeof tagged>[] = [];
        for (let offset = 0; offset < 100_000; offset += 100) {
          const page = json(z.object({ resources: z.array(tagged), total_count: z.number().int().nonnegative() }),
            await call(resource.service, resource.path + ":list-tags", resource.tagBase + "/resource_instances/action", "POST", {
              action: "filter", tags: [{ key: ORDER_TAG, values: [order.orderId] }], limit: "100", offset: String(offset),
            }));
          result.push(...page.resources);
          if (result.length >= page.total_count) return result;
          if (!page.resources.length) apiFailure();
        }
        return apiFailure();
      };
      const readEntity = (resource: typeof resources[number], key: string) =>
        call(resource.service, resource.path + ":read", resource.detail + "/" + key);
      const bucketOwner = async (): Promise<string | undefined> => {
        const response = await notFound(bucket("GET", true));
        if (!response) return;
        const body = await response.text().catch(() => apiFailure());
        const matches = [...body.matchAll(/<Tag>\s*<Key>maplayer-order<\/Key>\s*<Value>(txn_[a-z0-9]{26})<\/Value>\s*<\/Tag>/gu)];
        return matches.length === 1 ? matches[0]?.[1] : undefined;
      };
      const attachedDisks = (data: unknown) => json(volumeAttachments, data).server["os-extended-volumes:volumes_attached"];
      const inventory = async (known: readonly CloudResource[] = []): Promise<InventoryItem[]> => {
        const [lists, existingBucket] = await Promise.all([
          Promise.all(resources.map(async resource => ({ resource, candidates: await listTagged(resource) }))),
          notFound(bucket("HEAD")),
        ]);
        const items: InventoryItem[] = [];
        const systemDisks = new Set<string>();
        const waitForServers = () => {
          if (items.some(row => row.kind === "server")) throw new ApiError(409, true);
        };
        for (const { resource, candidates } of lists) {
          const checked = new Map(candidates.map(candidate => [json(uuid, candidate.resource_id), candidate.tags]));
          for (const entry of known) {
            if (entry.kind !== resource.kind || checked.has(entry.id)) continue;
            const key = json(uuid, entry.id);
            if (await notFound(readEntity(resource, key)) !== undefined) {
              checked.set(key, await readTags(resource, key) ?? []);
            }
          }
          for (const [key, labels] of checked) {
            const orderTag = orderLabel(labels);
            if (resource.kind === "server" && orderTag === order.orderId) {
              const server = await notFound(readEntity(resource, key));
              if (server !== undefined) {
                for (const disk of attachedDisks(server)) {
                  if (String(disk.bootIndex) === "0") systemDisks.add(disk.id);
                }
              }
            }
            items.push({ kind: resource.kind, id: key, orderTag, rank: resource.rank, remove: async () => {
              const entity = await notFound(readEntity(resource, key));
              if (entity === undefined) return;
              const fresh = await readTags(resource, key);
              if (!fresh || orderLabel(fresh) !== order.orderId) apiFailure();
              if (resource.kind === "server") {
                if (attachedDisks(entity).some(disk => String(disk.bootIndex) !== "0"
                  && [true, "true"].includes(disk.delete_on_termination ?? false))) apiFailure();
                await call("ecs", "cloudservers:delete", ecs + "/delete", "POST", {
                  servers: [{ id: key }], delete_publicip: false, delete_volume: false,
                });
                return;
              }
              waitForServers();
              if (resource.kind === "public_ip") {
                const { publicip } = json(z.object({ publicip: z.object({ port_id: z.string().nullish() }) }), entity);
                if (publicip.port_id) throw new ApiError(409, true);
              }
              if (resource.path === "subnets") {
                const { subnet } = json(z.object({ subnet: z.object({ vpc_id: uuid }) }), entity);
                await notFound(call("vpc", "subnets:delete", readPath + "vpcs/" + subnet.vpc_id + "/subnets/" + key, "DELETE"));
              } else {
                await notFound(call(resource.service, resource.path + ":delete", resource.detail + "/" + key, "DELETE"));
              }
            } });
          }
        }
        for (const key of new Set([...systemDisks, ...known.filter(row => row.kind === "disk").map(row => json(uuid, row.id))])) {
        if (!systemDisks.has(key)
          && await notFound(call("evs", "volumes:read", "/v2/" + project + "/cloudvolumes/" + key)) === undefined) continue;
          // ECS 的系统盘由批量删除 ECS 一并释放；保留仍存活且归属无法确认的云硬盘。
          items.push({ kind: "disk", id: key, implicit: true, orderTag: systemDisks.has(key) ? order.orderId : undefined,
            rank: 5, remove: async () => {} });
        }
        if (known.some(row => row.kind === "bucket" && row.id !== names.resource)) apiFailure();
        if (existingBucket) {
          items.push({ kind: "bucket", id: names.resource, orderTag: await bucketOwner(), rank: 50, remove: async () => {
            waitForServers();
            if (!await notFound(bucket("HEAD"))) return;
            if (await bucketOwner() !== order.orderId) apiFailure();
            await notFound(bucket("DELETE"));
          } });
        }
        return items;
      };

      return {
        accountId: project,
        identity: "temporary",
        environment: { HW_ACCESS_KEY: access.accessKey, HW_SECRET_KEY: access.secretKey, HW_SECURITY_TOKEN: access.token },
        permissions: async () => {
          // 预检用的 STS 会话已限定地域、操作清单和备份桶。用只读接口验证回滚所需的读权限。
          const rows = await inventory();
          return { missing: [], excess: rows.some(row => row.orderTag !== order.orderId) };
        },
        location: async type => {
          const spec = cloudSizes[size];
          const query = new URLSearchParams({ "__imagetype": "gold", "__platform": "Ubuntu", status: "active", architecture: "x86" });
          const [zones, images] = await Promise.all([
            call("ecs", "zones", "/v1/" + project + "/availability-zones").catch(requirePermission),
            call("ims", "images", "/v2/cloudimages?" + query).catch(requirePermission),
          ]);
          const { availability_zones } = json(z.object({ availability_zones: z.array(z.object({
            availability_zone_id: z.string(), type: z.string(), mode: z.string(),
          })) }), zones);
          const { images: choices } = json(z.object({ images: z.array(z.object({
            id: uuid, name: z.string(), min_disk: z.number(), status: z.string(), __os_version: z.string().optional(),
          })) }), images);
          const image = choices.filter(row => row.status === "active" && row.min_disk <= spec.diskGb
            && /ubuntu 24\.04/iu.test(row.__os_version ?? row.name)).sort((a, b) => a.id.localeCompare(b.id))[0];
          if (!image) return;
          const candidateZones = availability_zones.filter(row => row.type === "Center" && row.mode === "shared"
            && /^[a-z\d-]{1,40}$/u.test(row.availability_zone_id)).map(row => row.availability_zone_id).sort();
          for (const zone of candidateZones) {
            const flavorQuery = new URLSearchParams({ availability_zone: zone, flavor_id: type });
            const { flavors } = json(z.object({ flavors: z.array(z.object({
              id, vcpus: z.coerce.number(), ram: z.number(), os_extra_specs: z.record(z.string(), z.string()).optional(),
            })) }), await call("ecs", "flavors", ecs + "/flavors?" + flavorQuery).catch(requirePermission));
            if (flavors.some(row => {
              const extra = row.os_extra_specs;
              const status = extra?.["cond:operation:az"]?.split(",").map(value => value.trim())
                .find(value => value.startsWith(zone + "("))?.slice(zone.length + 1, -1) ?? extra?.["cond:operation:status"] ?? "normal";
              return row.id === type && row.vcpus >= spec.vcpu && row.ram >= spec.ramGb * 1024 && ["normal", "promotion"].includes(status);
            })) return { zone, image: image.id };
          }
        },
        quota: async () => {
          const spec = cloudSizes[size];
          const [compute, ips] = await Promise.all([
            call("ecs", "limits", ecs + "/limits").catch(requirePermission),
            call("vpc", "eip:quota", readPath + "quotas?type=publicIp").catch(requirePermission),
          ]);
          const { absolute } = json(z.object({ absolute: ecsLimits }), compute);
          const { quotas } = json(z.object({ quotas: z.object({ resources: z.array(z.object({
            type: z.string(), quota: z.number().int(), used: z.number().int().nonnegative(),
          })) }) }), ips);
          const eip = quotas.resources.find(row => row.type === "publicIp") ?? apiFailure();
          const freeRam = remaining(absolute.maxTotalRAMSize, absolute.totalRAMUsed);
          const hasSlot = remaining(absolute.maxTotalInstances, absolute.totalInstancesUsed) > 0;
          return { vcpu: hasSlot && freeRam >= spec.ramGb * 1024 ? remaining(absolute.maxTotalCores, absolute.totalCoresUsed) : 0,
            ipv4: remaining(eip.quota, eip.used) };
        },
        inventory,
      };
    },
  };
}
