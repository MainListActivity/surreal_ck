import { z } from "zod";
import { cloudOrderNames, ociOrderPolicy } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, id, json, notFound, type CloudIO } from "./io";
import { ociApi, ociSigningKey } from "./oci-api";
import { ociShape } from "./plan";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

const ocid = z.string().regex(/^ocid1\.[a-z0-9]+\.[a-z0-9]+\.[a-z0-9-]*\.[a-z0-9._-]+$/u);
const tags = z.record(z.string(), z.string()).nullish();
const compartmentRef = z.object({ compartmentId: ocid });
const resource = compartmentRef.extend({ id: ocid, lifecycleState: id.optional(), freeformTags: tags });
const instance = resource.extend({ availabilityDomain: id });
const publicIp = resource.extend({ assignedEntityId: ocid.nullish(), privateIpId: ocid.nullish(), lifetime: z.literal("RESERVED") });
const bucket = compartmentRef.extend({ name: id, freeformTags: tags });
const availabilityDomain = z.string().regex(/^[A-Za-z0-9-]+:[A-Z0-9-]+$/u).max(80);
const domain = z.object({ name: availabilityDomain });
const attachment = z.object({ instanceId: ocid, bootVolumeId: ocid, lifecycleState: id });
const policy = z.object({ statements: z.array(z.string()) });
const quotaValue = z.object({ available: z.number() });
const quotaDefinition = z.object({
  name: id, description: z.string(), scopeType: z.enum(["AD", "REGION", "GLOBAL"]),
  isResourceAvailabilitySupported: z.boolean(),
});
const corePath = "/20160918";

function readPermission(error: unknown): never {
  if (error instanceof ApiError && [401, 403, 404].includes(error.status)) throw new CloudError("permission_mismatch");
  throw error;
}

function normalized(statement: string) {
  return statement.trim().replace(/\s+/gu, " ").toLowerCase();
}

export function ociAdapter(io: CloudIO): CloudAdapter<"oci"> {
  return {
    async open(order, grant, signal) {
      const { region } = order.cloud;
      const { resource: name } = cloudOrderNames(order.orderId);
      const { tenancyId, userId, compartmentId, groupId, homeRegion } = grant;
      const signing = ociSigningKey(tenancyId, userId, grant.privateKey);
      const api = ociApi(io, signing, signal);
      const iam = "identity." + homeRegion + ".oraclecloud.com";
      const regionalIam = "identity." + region + ".oraclecloud.com";
      const core = "iaas." + region + ".oraclecloud.com";
      const storage = "objectstorage." + region + ".oraclecloud.com";
      const limits = "limits." + region + ".oci.oraclecloud.com";
      const orderQuery = { compartmentId };
      const tenancyQuery = { compartmentId: tenancyId };
      const readIdentity = (operation: string, path: string) => api.read(iam, operation, corePath + path).catch(readPermission);

      const memberships = await api.list(iam, "group-memberships", corePath + "/userGroupMemberships",
        z.object({ groupId: ocid, userId: ocid, lifecycleState: id }), { ...tenancyQuery, userId }).catch(readPermission);
      const active = memberships.filter(row => row.lifecycleState === "ACTIVE");
      const otherGroups = [...new Set(active.map(row => row.groupId))].filter(id => id !== groupId);
      if (otherGroups.length) {
        const groups = await Promise.all(otherGroups.map(async otherGroupId =>
          json(z.object({ name: id }), await readIdentity("group", "/groups/" + otherGroupId))));
        throw new CloudError(groups.some(row => row.name.toLowerCase() === "administrators") ? "root_credential" : "permission_mismatch");
      }
      if (active.length !== 1 || active[0]?.userId !== userId) throw new CloudError("permission_mismatch");

      const [rawRegions, rawGroup, rawCompartment, rawUser, rootPolicies, localPolicies] = await Promise.all([
        api.list(iam, "region-subscriptions", corePath + "/tenancies/" + tenancyId + "/regionSubscriptions", z.object({
          regionName: id, isHomeRegion: z.boolean(), status: id,
        }), {}).catch(readPermission),
        readIdentity("group", "/groups/" + groupId),
        readIdentity("compartment", "/compartments/" + compartmentId),
        readIdentity("user", "/users/" + userId),
        api.list(iam, "tenancy-policy", corePath + "/policies", policy, tenancyQuery).catch(readPermission),
        api.list(iam, "compartment-policy", corePath + "/policies", policy, orderQuery).catch(readPermission),
      ]);
      const group = json(resource.extend({ name: id }), rawGroup);
      const user = json(resource.extend({ name: id }), rawUser);
      if (group.name.toLowerCase() === "administrators") throw new CloudError("root_credential");
      if (group.id !== groupId || group.name !== name || group.compartmentId !== tenancyId || group.lifecycleState !== "ACTIVE"
        || user.id !== userId || user.name !== name || user.compartmentId !== tenancyId || user.lifecycleState !== "ACTIVE") {
        throw new CloudError("permission_mismatch");
      }
      const compartment = json(resource.extend({ name: id }), rawCompartment);
      if (compartment.id !== compartmentId || compartment.name !== name || compartment.compartmentId !== tenancyId
        || compartment.lifecycleState !== "ACTIVE" || compartment.freeformTags?.[ORDER_TAG] !== order.orderId
        || !rawRegions.some(row => row.regionName === homeRegion && row.isHomeRegion)) throw new CloudError("permission_mismatch");
      if (!rawRegions.some(row => row.regionName === region && row.status === "READY")) throw new CloudError("region_unavailable");

      const expected = ociOrderPolicy(groupId, compartmentId);
      const exact = new Set(expected.map(normalized));
      const statements = [...rootPolicies, ...localPolicies].flatMap(row => row.statements).map(normalized);
      const applies = (statement: string) => {
        if (/^allow (?:any-user|any-group)\s/u.test(statement)) return true;
        const principal = /^allow group (.+) to /u.exec(statement)?.[1];
        return Boolean(principal?.split(",").some(entry => {
          const label = entry.trim().replace(/['"]/gu, "").split("/").at(-1);
          return label === name || label === groupId || label === "id " + groupId;
        }));
      };
      const excess = statements.some(statement => applies(statement) && !exact.has(statement));
      const missing = expected.filter(statement => !statements.includes(normalized(statement))).map(statement =>
        /^allow group id \S+ to (\w+) ([\w-]+)/u.exec(normalized(statement))?.slice(1, 3).join(":") ?? apiFailure());
      if (missing.length || excess) throw new CloudError("permission_mismatch", { missing, excess });

      const getNamespace = async () => json(z.string().regex(/^[a-z0-9-]{1,63}$/u), await api.read(storage, "namespace", "/n/"));
      const zones = () => api.list(regionalIam, "availability-domains", corePath + "/availabilityDomains", domain, orderQuery);
      const shape = ociShape(order.cloud);
      const resourceTypes = [
        { kind: "server", path: "instances", rank: 1 },
        { kind: "public_ip", path: "publicIps", rank: 10 },
        { kind: "network", path: "subnets", rank: 20 },
        { kind: "firewall", path: "securityLists", rank: 30 },
        { kind: "network", path: "routeTables", rank: 40 },
        { kind: "network", path: "internetGateways", rank: 50 },
        { kind: "network", path: "vcns", rank: 60 },
      ] as const;
      const resourcePath = (path: string, key: string) => corePath + "/" + path + "/" + json(ocid, key);
      const live = (row: z.infer<typeof resource>) => !["TERMINATED", "DELETED"].includes(row.lifecycleState ?? "");
      const isOrder = (row: z.infer<typeof resource>) => row.compartmentId === compartmentId && row.freeformTags?.[ORDER_TAG] === order.orderId;
      const findDisks = async (row: z.infer<typeof instance>) => api.list(core, "boot-volume-attachments", corePath + "/bootVolumeAttachments", attachment,
        { ...orderQuery, availabilityDomain: row.availabilityDomain, instanceId: row.id });

      return {
        accountId: compartmentId,
        identity: "temporary",
        environment: { OCI_TENANCY_OCID: tenancyId, OCI_USER_OCID: userId, OCI_FINGERPRINT: signing.fingerprint, OCI_PRIVATE_KEY: signing.pem },
        permissions: async () => {
          await Promise.all([zones(), getNamespace()]);
          return { missing: [], excess: false };
        },
        location: async type => {
          const [availabilityZones, images] = await Promise.all([
            zones(),
            api.list(core, "images", corePath + "/images", z.object({ id: ocid, displayName: id, lifecycleState: id,
              operatingSystem: id, operatingSystemVersion: id, sizeInMBs: z.number().positive().optional() }), {
              ...orderQuery, shape: type, operatingSystem: "Canonical Ubuntu", operatingSystemVersion: "24.04", lifecycleState: "AVAILABLE",
            }),
          ]);
          const arm = order.cloud.architecture === "arm64";
          const image = images.find(row => row.operatingSystem === "Canonical Ubuntu" && row.operatingSystemVersion === "24.04"
            && row.lifecycleState === "AVAILABLE" && row.displayName.startsWith("Canonical-Ubuntu-24.04-")
            && !/minimal|gpu/iu.test(row.displayName) && /aarch64|arm64/iu.test(row.displayName) === arm);
          if (!image) return;
          for (const { name: zone } of availabilityZones) {
            const range = z.object({ min: z.number(), max: z.number() });
            const shapes = await api.list(core, "shapes", corePath + "/shapes", z.object({
              shape: id, ocpuOptions: range.optional(), memoryOptions: z.object({ minInGBs: z.number(), maxInGBs: z.number(),
                minPerOcpuInGBs: z.number().optional(), maxPerOcpuInGBs: z.number().optional() }).optional(),
            }), { ...orderQuery, availabilityDomain: zone, imageId: image.id });
            if (!shapes.some(row => row.shape === type && row.ocpuOptions && row.memoryOptions
              && row.ocpuOptions.min <= shape.ocpus && row.ocpuOptions.max >= shape.ocpus
              && row.memoryOptions.minInGBs <= shape.memory && row.memoryOptions.maxInGBs >= shape.memory
              && (row.memoryOptions.minPerOcpuInGBs ?? 0) <= shape.memory / shape.ocpus
              && (row.memoryOptions.maxPerOcpuInGBs ?? Infinity) >= shape.memory / shape.ocpus)) continue;
            const report = json(z.object({ shapeAvailabilities: z.array(z.object({
              instanceShape: id, availabilityStatus: id, availableCount: z.number().nonnegative().optional(),
            })) }), await api.read(core, "capacity", corePath + "/computeCapacityReports", {}, {
              ...tenancyQuery, availabilityDomain: zone,
              shapeAvailabilities: [{ instanceShape: type, instanceShapeConfig: { ocpus: shape.ocpus, memoryInGBs: shape.memory } }],
            }));
            if (report.shapeAvailabilities.some(row => row.instanceShape === type && row.availabilityStatus === "AVAILABLE"
              && (row.availableCount ?? 1) >= 1)) return { zone, image: image.id };
          }
        },
        quota: async (_type, location) => {
          const definitions = (serviceName: string) => api.list(limits, "quota-definitions", "/20190729/limitDefinitions",
            quotaDefinition, { ...tenancyQuery, serviceName });
          const [compute, network] = await Promise.all([definitions("compute"), definitions("vcn")]);
          const availability = async (service: string, limit: z.infer<typeof quotaDefinition> | undefined) => {
            if (!limit?.isResourceAvailabilitySupported) return 0;
            if (!/^[a-z\d-]{1,128}$/u.test(limit.name)) apiFailure();
            const path = "/20190729/services/" + service + "/limits/" + encodeURIComponent(limit.name) + "/resourceAvailability";
            return json(quotaValue, await api.read(limits, "quota", path,
              { ...orderQuery, ...(limit.scopeType === "AD" ? { availabilityDomain: location.zone } : {}) })).available;
          };
          const [cpu, memory, ip] = await Promise.all([
            availability("compute", compute.find(row => row.name === shape.limitPrefix + "-core-count")),
            availability("compute", compute.find(row => row.name === shape.limitPrefix + "-memory-count")),
            availability("vcn", network.find(row => row.scopeType === "REGION" && row.isResourceAvailabilitySupported
              && (row.name === "reserved-public-ip-count" || /\breserved public (?:ipv4|ips?\b)/iu.test(row.description)))),
          ]);
          return { vcpu: memory >= shape.memory ? Math.max(0, cpu * shape.vcpusPerOcpu) : 0, ipv4: Math.max(0, ip) };
        },
        inventory: async (known: readonly CloudResource[] = []) => {
          const [lists, namespace] = await Promise.all([
            Promise.all(resourceTypes.map(async spec => ({ spec, rows: await api.list(core, spec.path,
              corePath + "/" + spec.path, resource, { ...orderQuery, ...(spec.kind === "public_ip" ? { scope: "REGION" } : {}) }) }))),
            getNamespace(),
          ]);
          const items: InventoryItem[] = [];
          const isKnown = (key: string, kind: CloudResource["kind"]) => known.some(row => row.kind === kind && row.id === key);
          const systemDisks = new Set<string>();
          for (const { spec, rows } of lists) {
            const current = rows.filter(row => live(row) && (isOrder(row) || isKnown(row.id, spec.kind)));
            for (const row of current) {
              const owned = isOrder(row);
              const path = resourcePath(spec.path, row.id);
              if (owned && spec.kind === "server") {
                const fresh = await notFound(api.read(core, "instance", path));
                if (fresh !== undefined) for (const disk of await findDisks(json(instance, fresh))) {
                  if (disk.instanceId === row.id && disk.lifecycleState !== "DETACHED") systemDisks.add(disk.bootVolumeId);
                }
              }
              items.push({ kind: spec.kind, id: row.id, orderTag: owned ? order.orderId : undefined, rank: spec.rank, remove: async () => {
                const fresh = await notFound(api.read(core, spec.path, path));
                if (fresh === undefined) return;
                const actual = json(resource, fresh);
                if (!live(actual)) return;
                if (actual.id !== row.id || !isOrder(actual)) apiFailure();
                if (spec.kind !== "server" && items.some(item => item.kind === "server")) throw new ApiError(409, true);
                if (spec.kind === "server" && actual.lifecycleState === "TERMINATING") throw new ApiError(409, true);
                if (spec.kind === "public_ip") {
                  const address = json(publicIp, fresh);
                  if (address.assignedEntityId || address.privateIpId) throw new ApiError(409, true);
                }
                await notFound(api.call(core, spec.path + ":delete", path, spec.kind === "server"
                  ? { preserveBootVolume: "false", preserveDataVolumesCreatedAtLaunch: "true" } : {}, "DELETE"));
              } });
            }
          }
          // 对消失在列表里的已知 OCID 做逐个读回，标签或 compartment 漂移会阻止回滚。
          for (const row of known.filter(row => row.kind !== "disk" && row.kind !== "bucket" && !items.some(item => item.id === row.id))) {
            const spec = resourceTypes.find(candidate => candidate.kind === row.kind
              && row.id.startsWith("ocid1." + ({
                instances: "instance", publicIps: "publicip", subnets: "subnet", securityLists: "securitylist",
                routeTables: "routetable", internetGateways: "internetgateway", vcns: "vcn",
              } as const)[candidate.path] + "."));
            if (!spec) apiFailure();
            const fresh = await notFound(api.read(core, spec.path, resourcePath(spec.path, row.id)));
            if (fresh !== undefined && live(json(resource, fresh))) items.push({
              ...row, orderTag: undefined, rank: spec.rank, remove: async () => apiFailure(),
            });
          }
          for (const id of new Set([...systemDisks, ...known.filter(row => row.kind === "disk").map(row => row.id)])) {
            let retiring = false;
            if (!systemDisks.has(id)) {
              const raw = await notFound(api.read(core, "boot-volume", resourcePath("bootVolumes", id)));
              if (raw === undefined) continue;
              const disk = json(resource, raw);
              if (!live(disk)) continue;
              retiring = disk.compartmentId === compartmentId && disk.lifecycleState === "TERMINATING";
            }
            items.push({ kind: "disk", id, implicit: true,
              orderTag: systemDisks.has(id) || retiring ? order.orderId : undefined, rank: 2, remove: async () => {} });
          }

          const path = "/n/" + namespace + "/b/" + name;
          if (known.some(row => row.kind === "bucket" && row.id !== name)) apiFailure();
          const present = await notFound(api.read(storage, "bucket", path));
          const ownsBucket = (raw: unknown) => {
            const row = json(bucket, raw);
            return row.name === name && row.compartmentId === compartmentId && row.freeformTags?.[ORDER_TAG] === order.orderId;
          };
          if (present !== undefined) items.push({ kind: "bucket", id: name, orderTag: ownsBucket(present) ? order.orderId : undefined,
            rank: 70, remove: async () => {
              if (items.some(item => item.kind === "server")) throw new ApiError(409, true);
              const fresh = await notFound(api.read(storage, "bucket", path));
              if (fresh === undefined) return;
              if (!ownsBucket(fresh)) apiFailure();
              await notFound(api.call(storage, "bucket:delete", path, {}, "DELETE"));
            } });
          return items;
        },
      };
    },
  };
}
