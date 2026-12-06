import { z } from "zod";
import { cloudOrderNames, volcengineRolePolicy } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, id, json, notFound, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";
import { volcApi, volcBucket, type VolcAccess } from "./volcengine-api";

const identity = z.object({ Trn: id, IdentityType: id, IdentityId: id, AccountId: z.coerce.string() });
const temporary = z.object({
  Credentials: z.object({
    AccessKeyId: z.string().regex(/^[A-Za-z0-9]+$/u), SecretAccessKey: z.string().regex(/^\S{1,256}$/u),
    SessionToken: z.string().regex(/^\S{1,16384}$/u), ExpiredTime: z.iso.datetime({ offset: true }),
  }),
  AssumedRoleUser: z.object({ Trn: id, AssumedRoleId: id }),
});
const tags = z.array(z.object({ Key: z.string(), Value: z.string() }));
const tagged = z.looseObject({ Tags: tags.nullish() });
const keySchema = z.string().regex(/^[a-z][a-z\d-]{2,127}$/u);
const envelope = z.record(z.string(), z.unknown());
const pagination = z.object({ NextToken: z.string().nullish(), TotalCount: z.number().int().nonnegative().optional() });
const volume = z.object({ VolumeId: keySchema, InstanceId: keySchema, Kind: z.enum(["system", "data"]), DeleteWithInstance: z.boolean() });
const eipResource = { service: "vpc", describe: "DescribeEipAddresses", list: "EipAddresses", field: "AllocationId",
  prefix: "eip-", kind: "public_ip", remove: "ReleaseEipAddress", rank: 10 } as const;

const resources = [
  { service: "ecs", describe: "DescribeInstances", list: "Instances", field: "InstanceId", prefix: "i-", kind: "server", remove: "DeleteInstance", rank: 0 },
  eipResource,
  { service: "vpc", describe: "DescribeSecurityGroups", list: "SecurityGroups", field: "SecurityGroupId", prefix: "sg-",
    kind: "firewall", remove: "DeleteSecurityGroup", rank: 20 },
  { service: "vpc", describe: "DescribeSubnets", list: "Subnets", field: "SubnetId", prefix: "subnet-", kind: "network", remove: "DeleteSubnet", rank: 30 },
  { service: "vpc", describe: "DescribeVpcs", list: "Vpcs", field: "VpcId", prefix: "vpc-", kind: "network", remove: "DeleteVpc", rank: 40 },
] as const;

function permission(error: unknown): never {
  if (error instanceof ApiError && [401, 403].includes(error.status)) throw new CloudError("permission_mismatch");
  throw error;
}

function label(row: z.infer<typeof tags> | null | undefined) {
  const matches = row?.filter(tag => tag.Key === ORDER_TAG) ?? [];
  return matches.length === 1 ? matches[0]?.Value : undefined;
}

export function volcengineAdapter(io: CloudIO, source: VolcAccess, principal: string): CloudAdapter<"volcengine"> {
  return {
    async open(order, grant, signal) {
      const { region } = order.cloud;
      const { resource: name } = cloudOrderNames(order.orderId);
      const customer = grant.roleTrn.split(":")[3];
      if (!customer || grant.roleTrn !== "trn:iam::" + customer + ":role/" + name) throw new CloudError("credentials_invalid");
      const bootstrap = volcApi(io, source, region, signal);
      const broker = json(identity, await bootstrap("sts", "GetCallerIdentity").catch(permission));
      if (broker.IdentityType === "Account" || broker.Trn.endsWith(":root")) throw new CloudError("root_credential");
      if (broker.IdentityType !== "User" || broker.Trn !== principal) throw new CloudError("permission_mismatch");
      const assumed = json(temporary, await bootstrap("sts", "AssumeRole", {
        RoleTrn: grant.roleTrn, RoleSessionName: name, DurationSeconds: "3600",
        Policy: JSON.stringify(volcengineRolePolicy(order.orderId, region)),
      }).catch(permission));
      const expectedTrn = "trn:sts::" + customer + ":assumed-role/" + name + "/" + name;
      if (assumed.AssumedRoleUser.Trn !== expectedTrn || Date.parse(assumed.Credentials.ExpiredTime) <= Date.now()) apiFailure();
      const access = { accessKey: assumed.Credentials.AccessKeyId, secretKey: assumed.Credentials.SecretAccessKey,
        token: assumed.Credentials.SessionToken };
      const call = volcApi(io, access, region, signal);
      const caller = json(identity, await call("sts", "GetCallerIdentity").catch(permission));
      if (caller.IdentityType !== "Role" || caller.AccountId !== customer || caller.Trn !== expectedTrn
        || caller.IdentityId !== assumed.AssumedRoleUser.AssumedRoleId) throw new CloudError("permission_mismatch");

      const bucket = volcBucket(io, access, region, name, signal);
      const list = async <T extends z.ZodType>(service: Parameters<typeof call>[0], action: string, field: string,
        item: T, args: Record<string, string> = {}, tokenPaging = false): Promise<z.infer<T>[]> => {
        const pageSchema = z.array(item);
        const rows: z.infer<T>[] = [];
        let token: string | undefined;
        for (let page = 1; page <= 1000; page++) {
          const params: Record<string, string> = tokenPaging ? { MaxResults: "100", ...(token ? { NextToken: token } : {}) }
            : { PageNumber: String(page), PageSize: "100" };
          const data = json(envelope, await call(service, action, { ...args, ...params }));
          const cursor = json(pagination, data);
          const batch = json(pageSchema, data[field] ?? (cursor.TotalCount === 0 ? [] : undefined));
          rows.push(...batch);
          if (tokenPaging) {
            if (!cursor.NextToken) return rows;
            if (cursor.NextToken === token || cursor.NextToken.length > 4096) apiFailure();
            token = cursor.NextToken;
          } else if (rows.length >= (cursor.TotalCount ?? rows.length)) {
            return rows;
          } else if (!batch.length) {
            apiFailure();
          }
        }
        return apiFailure();
      };
      const orderFilter = { "TagFilters.1.Key": ORDER_TAG, "TagFilters.1.Values.1": order.orderId };
      const describe = (spec: typeof resources[number], params: Record<string, string>) =>
        list(spec.service, spec.describe, spec.list, tagged, params, spec.kind === "server");
      const readOne = async (spec: typeof resources[number], key: string) =>
        (await notFound(describe(spec, { [spec.field + "s.1"]: json(keySchema, key) })))?.find(row => row[spec.field] === key);
      const serverVolumes = async (instanceId: string) => {
        const rows = await list("storage_ebs", "DescribeVolumes", "Volumes", volume, { InstanceId: instanceId });
        if (rows.some(disk => disk.InstanceId !== instanceId)) apiFailure();
        return rows;
      };
      const bucketLabel = async () => {
        const value = await notFound(bucket("GET"));
        if (value instanceof Response) apiFailure();
        return label(value);
      };

      const inventory = async (known: readonly CloudResource[] = []): Promise<InventoryItem[]> => {
        const [lists, existingBucket] = await Promise.all([
          Promise.all(resources.map(async spec => ({ spec, rows: await describe(spec, orderFilter) }))),
          notFound(bucket("HEAD")),
        ]);
        const items: InventoryItem[] = [];
        const disks = new Set<string>();
        for (const { spec, rows } of lists) {
          const owned = new Map(rows.map(row => [json(keySchema, row[spec.field]), row]));
          for (const entry of known) {
            if (entry.kind !== spec.kind || !entry.id.startsWith(spec.prefix) || owned.has(entry.id)) continue;
            const row = await readOne(spec, entry.id);
            if (row) owned.set(entry.id, row);
          }
          for (const [key, row] of owned) {
            const tag = label(row.Tags);
            if (spec.kind === "server" && tag === order.orderId) {
              for (const disk of await serverVolumes(key)) {
                if (disk.Kind === "system") disks.add(disk.VolumeId);
              }
            }
            items.push({ kind: spec.kind, id: key, orderTag: tag, rank: spec.rank, remove: async () => {
              const fresh = await readOne(spec, key);
              if (!fresh) return;
              if (label(fresh.Tags) !== order.orderId) apiFailure();
              if (spec.kind === "server") {
                if ((await serverVolumes(key)).some(disk => disk.DeleteWithInstance !== (disk.Kind === "system"))) apiFailure();
                const { Status, EipAddress } = json(z.object({ Status: id,
                  EipAddress: z.object({ AllocationId: z.string() }).nullish(),
                }), fresh);
                if (EipAddress?.AllocationId) {
                  const address = await readOne(eipResource, EipAddress.AllocationId);
                  if (!address || label(address.Tags) !== order.orderId || address.InstanceId !== key) apiFailure();
                  if (address.Status !== "Attached") throw new ApiError(409, true);
                  await call("vpc", "DisassociateEipAddress", { AllocationId: EipAddress.AllocationId, InstanceId: key, InstanceType: "EcsInstance" });
                  throw new ApiError(409, true);
                }
                if (Status === "RUNNING") {
                  await call("ecs", "StopInstance", { InstanceId: key });
                  throw new ApiError(409, true);
                }
                if (Status !== "STOPPED" && Status !== "ERROR") throw new ApiError(409, true);
              } else if (items.some(item => item.kind === "server")) {
                throw new ApiError(409, true);
              }
              if (spec.kind === "public_ip" && (fresh.Status !== "Available" || fresh.InstanceId)) throw new ApiError(409, true);
              await notFound(call(spec.service, spec.remove, { [spec.field]: key }));
            } });
          }
        }
        for (const key of new Set([...disks, ...known.filter(row => row.kind === "disk").map(row => row.id)])) {
          let retiring = false;
          if (!disks.has(key)) {
            const remaining = await notFound(list("storage_ebs", "DescribeVolumes", "Volumes", z.object({ VolumeId: keySchema, Status: id }),
              { "VolumeIds.1": json(keySchema, key) }));
            const disk = remaining?.find(row => row.VolumeId === key);
            if (!disk) continue;
            retiring = disk.Status === "deleting";
          }
          items.push({ kind: "disk", id: key, implicit: true, rank: 5,
            orderTag: disks.has(key) || retiring ? order.orderId : undefined, remove: async () => {} });
        }
        if (known.some(row => row.kind === "bucket" && row.id !== name)) apiFailure();
        if (existingBucket) items.push({ kind: "bucket", id: name, orderTag: await bucketLabel(), rank: 50, remove: async () => {
          if (items.some(item => item.kind === "server")) throw new ApiError(409, true);
          if (!await notFound(bucket("HEAD"))) return;
          if (await bucketLabel() !== order.orderId) apiFailure();
          await notFound(bucket("DELETE"));
        } });
        return items;
      };

      return {
        accountId: customer,
        identity: "temporary",
        environment: { VOLCENGINE_ACCESS_KEY: access.accessKey, VOLCENGINE_SECRET_KEY: access.secretKey, VOLCENGINE_SESSION_TOKEN: access.token },
        permissions: async () => ({ missing: [], excess: (await inventory()).some(row => row.orderTag !== order.orderId) }),
        location: async type => {
          const [available, images] = await Promise.all([
            call("ecs", "DescribeAvailableResource", { DestinationResource: "InstanceType", InstanceTypeId: type, InstanceChargeType: "PostPaid" }),
            list("ecs", "DescribeImages", "Images", z.object({
              ImageId: keySchema, OsName: id, Status: id, Architecture: id, Visibility: id, IsSupportCloudInit: z.boolean(),
            }), { Visibility: "public", Platform: "Ubuntu", IsSupportCloudInit: "true", InstanceTypeId: type, "Status.1": "available" }, true),
          ]);
          const image = images.find(row => row.Status === "available" && row.Architecture === "amd64" && row.Visibility === "public"
            && row.IsSupportCloudInit && /^Ubuntu 24\.04(?: LTS)? 64(?: ?bit|位)$/iu.test(row.OsName));
          const { AvailableZones } = json(z.object({ AvailableZones: z.array(z.object({
            ZoneId: keySchema, AvailableResources: z.array(z.object({
              SupportedResources: z.array(z.object({ Value: id, Status: id })),
            })),
          })) }), available);
          const zone = AvailableZones.find(row => row.ZoneId.startsWith(region + "-") && row.AvailableResources.some(group =>
            group.SupportedResources.some(resource => resource.Value === type && resource.Status === "Available")));
          if (zone && image) return { zone: zone.ZoneId, image: image.ImageId };
        },
        quota: async (_type, location) => {
          const quotaShape = z.object({
            QuotaCode: id, TotalQuota: z.number(), TotalUsage: z.object({ Value: z.number() }),
            Dimensions: z.array(z.object({ Name: id, Value: z.string() })),
          });
          const dimension = (row: z.infer<typeof quotaShape>, key: string) => row.Dimensions.find(dim => dim.Name === key)?.Value;
          const left = (row: z.infer<typeof quotaShape>) => Math.max(0, row.TotalQuota - row.TotalUsage.Value);
          const [ecs, vpc] = await Promise.all([
            list("quota", "ListProductQuotas", "Quotas", quotaShape, { ProviderCode: "ecs" }, true),
            list("quota", "ListProductQuotas", "Quotas", quotaShape, { ProviderCode: "vpc", QuotaCode: "eip" }, true),
          ]);
          const cpu = ecs.filter(row => ["vcpu", "general_vcpu"].includes(row.QuotaCode)
            && dimension(row, "region_code") === region && dimension(row, "zone_id") === location.zone
            && dimension(row, "charge_type") === "PostPaid");
          const ipv4 = vpc.find(row => row.QuotaCode === "eip" && dimension(row, "region_code") === region);
          if (!cpu.some(row => row.QuotaCode === "vcpu") || !cpu.some(row => row.QuotaCode === "general_vcpu") || !ipv4) return;
          return { vcpu: Math.min(...cpu.map(left)), ipv4: left(ipv4) };
        },
        inventory,
      };
    },
  };
}
