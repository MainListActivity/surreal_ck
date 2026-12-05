import { isIP } from "node:net";
import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { digitalOceanScopes, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { cloudSizes } from "@surreal-ck/shared/delivery-order";
import { ApiError, audited, baseEnv, decodeJson, id, json, notFound, request, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type InventoryItem } from "./types";

const readScopes = {
  account: "account:read",
  sizes: "sizes:read",
  regions: "regions:read",
  images: "image:read",
  droplets: "droplet:read",
  vpcs: "vpc:read",
  firewalls: "firewall:read",
  volumes: "block_storage:read",
  tags: "tag:read",
  reserved_ips: "reserved_ip:read",
  "spaces/keys": "spaces_key:read",
} as const;
const unrelatedResources = ["databases", "domains", "load_balancers"] as const;
const quotaLimit = z.number().int().nonnegative();
const summary = z.object({ meta: z.object({ total: quotaLimit }) });
const regionSlug = z.object({ slug: z.string() });
const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ipv4 = z.string().refine(value => isIP(value) === 4);
const name = z.string();
const tags = z.array(name);
const droplet = z.object({ id: numericId, name, tags, region: regionSlug });
const volume = z.object({ id, name, tags, region: regionSlug, droplet_ids: z.array(numericId) });
const vpc = z.object({ id, name, region: name, description: name, default: z.boolean() });
const firewall = z.object({ id, name, tags, droplet_ids: z.array(numericId) });
const firewallStatus = firewall.extend({
  status: z.enum(["waiting", "succeeded", "failed"]),
  pending_changes: z.array(z.unknown()),
  inbound_rules: z.array(z.object({ protocol: name, ports: name })),
});
const reservedIp = z.object({ ip: ipv4, region: regionSlug, droplet: z.object({ id: numericId }).nullable() });
const tagRecord = z.object({ name, resources: z.object({ count: quotaLimit }) });
const envelope = z.record(z.string(), z.unknown());
const pagination = z.object({ links: z.object({
  pages: z.object({ next: z.string().optional() }).optional(),
}).optional() });

function permitsSsh(rule: { protocol: string; ports: string }) {
  if (rule.protocol !== "tcp") return false;
  if (rule.ports === "all") return true;
  const [first, last = first] = rule.ports.split("-").map(Number);
  return first !== undefined && last !== undefined && first <= 22 && last >= 22;
}

export function digitalOceanAdapter(io: CloudIO): CloudAdapter<"digitalocean"> {
  return {
    async open(order, grant, signal) {
      const { region, size } = order.cloud;
      const { resource: orderName } = cloudOrderNames(order.orderId);
      const marker = ORDER_TAG + "=" + order.orderId;
      const orderTag = ORDER_TAG + "-" + orderName;
      const endpoint = "https://" + region + ".digitaloceanspaces.com";
      const api = (path: string, operation: string, method = "GET") => request(
        io, "digitalocean:" + operation, "https://api.digitalocean.com/v2/" + path, signal,
        { method, headers: { Authorization: "Bearer " + grant.apiToken } },
      ).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof ApiError) throw error;
        return apiFailure();
      });
      const read = async (path: string, operation: string): Promise<unknown> =>
        (await api(path, operation)).json().catch(() => apiFailure());
      const get = async <T extends z.ZodType>(path: string, field: string, schema: T, key: string): Promise<z.infer<T> | undefined> => {
        const data = await notFound(read(path + "/" + encodeURIComponent(key), path));
        return data === undefined ? undefined : json(schema, json(envelope, data)[field]);
      };
      const list = async <T extends z.ZodType>(path: string, schema: T, filter: Record<string, string> = {}): Promise<z.infer<T>[]> => {
        const field = path.split("/").at(-1) ?? apiFailure();
        const shape = z.array(schema);
        const items: z.infer<T>[] = [];
        for (let page = 1; page <= 1000; page++) {
          const query = new URLSearchParams({ ...filter, per_page: "200", page: String(page) });
          const data = json(envelope, await read(path + "?" + query, path));
          items.push(...json(shape, data[field]));
          if (!json(pagination, data).links?.pages?.next) return items;
        }
        return apiFailure();
      };
      const remove = async (path: string, key: string) => {
        await notFound(api(path + "/" + encodeURIComponent(key), path + ":delete", "DELETE"));
      };
      const s3 = (operation: "list-buckets" | "head-bucket" | "delete-bucket") => audited(io, "digitalocean:spaces:" + operation, async () => {
        const result = await io.command({
          argv: ["aws", "s3api", operation, "--endpoint-url", endpoint, "--region", region, "--output", "json",
            "--no-cli-pager", ...(operation === "list-buckets" ? [] : ["--bucket", orderName])],
          env: { ...baseEnv(), AWS_ACCESS_KEY_ID: grant.spacesAccessKey, AWS_SECRET_ACCESS_KEY: grant.spacesSecretKey,
            AWS_SHARED_CREDENTIALS_FILE: "/dev/null", AWS_CONFIG_FILE: "/dev/null", AWS_EC2_METADATA_DISABLED: "true" },
          signal,
        }).catch(() => { signal.throwIfAborted(); return apiFailure(); });
        if (result.code === 0) return result.stdout;
        if (/\((?:404|NoSuchBucket)\)/u.test(result.stderr)) throw new ApiError(404);
        if (/\((?:403|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch)\)/u.test(result.stderr)) throw new ApiError(403);
        // Non-empty Spaces are left intact, including their contents.
        return apiFailure();
      });
      const buckets = async () => json(z.object({ Buckets: z.array(z.object({ Name: name })) }),
        decodeJson(await s3("list-buckets"))).Buckets;
      let spacesKey: Promise<boolean> | undefined;
      const hasOrderSpacesKey = () => spacesKey ??= list("spaces/keys", z.object({
        name, access_key: z.string(), grants: z.array(z.object({ bucket: z.string(), permission: z.string() })),
      }), { name: orderName }).then(keys => keys.some(key => key.access_key === grant.spacesAccessKey && key.name === orderName
        && key.grants.length === 1 && key.grants[0]?.permission === "fullaccess" && key.grants[0].bucket === ""));
      const account = async () => json(z.object({ account: z.object({ droplet_limit: quotaLimit, floating_ip_limit: quotaLimit }) }),
        await read("account", "account")).account;

      const ownsDroplet = (row: z.infer<typeof droplet>) =>
        row.name === orderName && row.tags.includes(orderTag) && row.region.slug === region;
      const ownsVolume = (row: z.infer<typeof volume>) =>
        row.name === orderName && row.tags.includes(orderTag) && row.region.slug === region;
      const ownsVpc = (row: z.infer<typeof vpc>) => row.name === orderName && row.description === marker && row.region === region && !row.default;
      const ownsFirewall = (row: z.infer<typeof firewall>) =>
        row.name === orderName && row.tags.length === 1 && row.tags[0] === orderTag && row.droplet_ids.length === 0;
      const orderIps = async (dropletId: number) => (await list("reserved_ips", reservedIp)).filter(entry => entry.droplet?.id === dropletId);
      const orderDroplets = async () => (await list("droplets", droplet)).filter(row => row.name === orderName || row.tags.includes(orderTag));

      return {
        accountId: "team",
        identity: "temporary",
        environment: { DIGITALOCEAN_TOKEN: grant.apiToken, TF_VAR_digitalocean_token: grant.apiToken, SPACES_ACCESS_KEY_ID: grant.spacesAccessKey,
          SPACES_SECRET_ACCESS_KEY: grant.spacesSecretKey },
        permissions: async () => {
          const declared = new Set(grant.tokenScopes.split(/[,\s]+/u).filter(Boolean));
          const required: readonly string[] = digitalOceanScopes;
          const missing = required.filter(scope => !declared.has(scope));
          const excess = [...declared].some(scope => !required.includes(scope));
          if (missing.length || excess) return { missing, excess };
          const denied = await Promise.all(Object.entries(readScopes).map(async ([path, scope]) => {
            const allowed = await api(path + (path === "account" ? "" : "?per_page=1"), path).then(async response => {
              await response.body?.cancel().catch(() => {});
              return true;
            }).catch((error: unknown) => {
              if (error instanceof ApiError && [401, 403].includes(error.status)) return false;
              throw error;
            });
            return allowed ? [] : [scope];
          }));
          if (denied.some(row => row.length)) return { missing: denied.flat(), excess: false };
          const [unrelated, validKey, ips] = await Promise.all([
            Promise.all(unrelatedResources.map(async path => {
              try {
                const response = await api(path + "?per_page=1", path + ":scope");
                await response.body?.cancel().catch(() => {});
                return true;
              } catch (error) {
                if (error instanceof ApiError && error.status === 403) return false;
                throw error;
              }
            })),
            hasOrderSpacesKey(), list("reserved_ips", reservedIp),
          ]);
          if (!validKey) return { missing: ["spaces:order_key"], excess: unrelated.some(Boolean) };
          const storage = await buckets();
          return { missing: [], excess: unrelated.some(Boolean) || storage.some(bucket => bucket.Name !== orderName)
            || ips.some(ip => ip.region.slug === region && !ip.droplet) };
        },
        location: async type => {
          const image = "ubuntu-24-04-x64";
          const [sizes, regions, ubuntu, networks] = await Promise.all([
            list("sizes", z.object({ slug: name, available: z.boolean(), regions: tags, vcpus: quotaLimit, memory: quotaLimit })),
            list("regions", z.object({ slug: name, available: z.boolean(), features: tags })),
            get("images", "image", z.object({ slug: name, status: name, regions: tags, public: z.boolean() }), image),
            list("vpcs", vpc),
          ]);
          const spec = cloudSizes[size];
          if (!networks.some(row => row.region === region && row.default)
            || !regions.some(row => row.slug === region && row.available && row.features.includes("storage"))
            || !sizes.some(row => row.slug === type && row.available && row.regions.includes(region)
              && row.vcpus >= spec.vcpu && row.memory >= spec.ramGb * 1024)
            || ubuntu?.slug !== image || !ubuntu.public || ubuntu.status !== "available" || !ubuntu.regions.includes(region)) return;
          return { zone: region, image };
        },
        quota: async () => {
          const total = async (path: string) => json(summary, await read(path + "?per_page=1", path)).meta.total;
          const [limits, droplets, ips] = await Promise.all([account(), total("droplets"), total("reserved_ips")]);
          return { vcpu: droplets < limits.droplet_limit ? cloudSizes[size].vcpu : 0, ipv4: Math.max(0, limits.floating_ip_limit - ips) };
        },
        confirmSshClosed: async key => {
          for (let attempt = 0; attempt < 30; attempt++) {
            const row = await get("firewalls", "firewall", firewallStatus, key);
            if (!row || row.id !== key || !ownsFirewall(row) || row.status === "failed") apiFailure();
            if (row.status === "succeeded" && !row.pending_changes.length && !row.inbound_rules.some(permitsSsh)) return;
            await Bun.sleep(1_000);
          }
          apiFailure();
        },
        inventory: async (known = []) => {
          if (!await hasOrderSpacesKey()) throw new CloudError("permission_mismatch", { missing: ["spaces:order_key"], excess: false });
          const [droplets, volumes, vpcs, firewalls, ips, tag, storage] = await Promise.all([
            orderDroplets(), list("volumes", volume, { region }),
            list("vpcs", vpc), list("firewalls", firewall), list("reserved_ips", reservedIp),
            get("tags", "tag", tagRecord, orderTag), buckets(),
          ]);
          const ownedDropletIds = new Set(droplets.filter(ownsDroplet).map(row => row.id));
          const knownIps = new Set(known.filter(row => row.kind === "public_ip").map(row => row.id));
          const items: InventoryItem[] = [];
          const add = (kind: InventoryItem["kind"], key: string, owned: boolean, rank: number, attempt: () => Promise<void>) =>
            items.push({ kind, id: key, rank, orderTag: owned ? order.orderId : undefined, remove: attempt });
          async function addResources<T>(rows: T[], readRow: (key: string) => Promise<T | undefined>,
            identify: (row: T) => string, owns: (row: T) => boolean, kind: InventoryItem["kind"], rank: number,
            deleteRow: (row: T, key: string) => Promise<void>) {
            const current = new Map(rows.map(row => [identify(row), row]));
            for (const entry of known) {
              if (entry.kind === kind && !current.has(entry.id)) {
                const row = await readRow(entry.id);
                if (row) current.set(entry.id, row);
              }
            }
            for (const [key, row] of current) {
              add(kind, key, identify(row) === key && owns(row), rank, async () => {
                const fresh = await readRow(key);
                if (!fresh) return;
                if (identify(fresh) !== key || !owns(fresh)) apiFailure();
                await deleteRow(fresh, key);
              });
            }
          }
          // Unassigned addresses in the target region may be the result of an interrupted assignment.
          await addResources(ips.filter(row => row.droplet ? ownedDropletIds.has(row.droplet.id) : row.region.slug === region),
            key => get("reserved_ips", "reserved_ip", reservedIp, key), row => row.ip,
            row => row.region.slug === region && row.droplet !== null && ownedDropletIds.has(row.droplet.id)
              && (knownIps.size === 0 || knownIps.has(row.ip)),
            "public_ip", 0, async (row, key) => {
              const parent = row.droplet && await get("droplets", "droplet", droplet, String(row.droplet.id));
              if (!parent || !ownsDroplet(parent)) apiFailure();
              await remove("reserved_ips", key);
            });
          await addResources(droplets, key => get("droplets", "droplet", droplet, key),
            row => String(row.id), ownsDroplet, "server", 10, async (row, key) => {
              // Preserve the parent while the Reserved IP is still visible so ownership can be rechecked.
              if ((await orderIps(row.id)).length) throw new ApiError(409, true);
              await remove("droplets", key);
            });
          await addResources(volumes.filter(row => row.name === orderName || row.tags.includes(orderTag)),
            key => get("volumes", "volume", volume, key), row => row.id,
            ownsVolume, "disk", 20, async (row, key) => {
              if (row.droplet_ids.length) throw new ApiError(409, true);
              await remove("volumes", key);
            });
          await addResources(firewalls.filter(row => row.name === orderName || row.tags.includes(orderTag)),
            key => get("firewalls", "firewall", firewall, key), row => row.id, ownsFirewall, "firewall", 30,
            async (_, key) => {
              if ((await orderDroplets()).length) throw new ApiError(409, true);
              await remove("firewalls", key);
            });
          await addResources(vpcs.filter(row => row.name === orderName || row.description === marker),
            key => get("vpcs", "vpc", vpc, key), row => row.id, ownsVpc, "network", 40,
            async (_, key) => {
              if ((await list("vpcs/" + encodeURIComponent(key) + "/members", z.unknown())).length) throw new ApiError(409, true);
              await remove("vpcs", key);
            });
          if (storage.some(bucket => bucket.Name === orderName)) {
            // Spaces has no bucket tagging API. Check the order name, verified team key and regional endpoint.
            await s3("head-bucket");
            add("bucket", orderName, true, 50, async () => {
              if ((await orderDroplets()).length) throw new ApiError(409, true);
              await notFound(s3("delete-bucket"));
            });
          }
          if (known.some(row => row.kind === "bucket" && row.id !== orderName || row.kind === "tag" && row.id !== orderTag)) apiFailure();
          if (tag) {
            add("tag", orderTag, tag.name === orderTag, 60, async () => {
              const fresh = await get("tags", "tag", tagRecord, orderTag);
              if (!fresh) return;
              if (fresh.name !== orderTag) apiFailure();
              if (fresh.resources.count || items.some(item => item.kind !== "tag")) throw new ApiError(409, true);
              await remove("tags", orderTag);
            });
          }
          return items;
        },
      };
    },
  };
}
