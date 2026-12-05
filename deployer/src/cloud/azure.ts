import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { azurePolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, id, json, notFound, pageToken, request, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

const arm = "https://management.azure.com";
const computeVersion = "2024-07-01";
const networkVersion = "2024-05-01";
const storageVersion = "2023-05-01";
const diskVersion = "2023-10-02";
const permissionVersion = "2022-04-01";
const tags = z.record(z.string(), z.string()).optional();
const permission = z.object({
  actions: z.array(z.string()), notActions: z.array(z.string()),
  dataActions: z.array(z.string()).default([]),
});
const usage = z.object({ name: z.object({ value: id }), currentValue: z.number().nonnegative(), limit: z.number().nonnegative() });

function matches(pattern: string, action: string): boolean {
  return new RegExp("^" + pattern.split("*").map(value => value.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&")).join(".*") + "$", "iu").test(action);
}

export function azureAdapter(io: CloudIO, app: { clientId: string; credential: string }): CloudAdapter<"azure"> {
  return {
    async open(order, grant, signal) {
      const { tenantId, subscriptionId } = grant;
      const names = cloudOrderNames(order.orderId);
      const tokenUrl = "https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token";
      const token = await request(io, "azure:client_credentials", tokenUrl, signal, {
        method: "POST", body: new URLSearchParams({
          client_id: app.clientId, client_secret: app.credential, grant_type: "client_credentials",
          scope: arm + "/.default",
        }),
      }).catch((error: unknown) => {
        if (error instanceof ApiError && [400, 401, 403].includes(error.status)) throw new CloudError("credentials_invalid");
        throw error;
      });
      const { access_token } = json(z.object({ access_token: z.string().min(1) }), await token.json());
      const claims = json(z.object({ tid: z.uuid(), appid: z.uuid().optional(), azp: z.uuid().optional() }),
        JSON.parse(Buffer.from(access_token.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown);
      if (claims.tid.toLowerCase() !== tenantId.toLowerCase()
        || (claims.appid ?? claims.azp)?.toLowerCase() !== app.clientId.toLowerCase()) throw new CloudError("credentials_invalid");
      const region = order.cloud.region;
      const sub = "/subscriptions/" + subscriptionId;
      const group = sub + "/resourceGroups/" + names.resource;
      const providers = group + "/providers/";
      const resource = (type: string, name = names.resource) => providers + type + "/" + name;

      const call = async (op: string, path: string, version?: string, method = "GET") => {
        const url = new URL(path, arm);
        if (url.origin !== arm || !url.pathname.toLowerCase().startsWith((sub + "/").toLowerCase())) apiFailure();
        if (version) url.searchParams.set("api-version", version);
        const response = await request(io, "azure:" + op, url, signal, {
          method, headers: { Authorization: "Bearer " + access_token },
        });
        if (method === "DELETE") {
          await response.body?.cancel();
          return;
        }
        return response.json() as Promise<unknown>;
      };
      const list = async <T extends z.ZodType>(op: string, path: string, version: string, schema: T): Promise<z.infer<T>[]> => {
        const pageSchema = z.object({ value: z.array(schema), nextLink: pageToken.optional() });
        const rows: z.infer<T>[] = [];
        let next: string | undefined = path;
        const seen = new Set<string>();
        while (next) {
          if (seen.size >= 100 || seen.has(next)) apiFailure();
          seen.add(next);
          const page: z.infer<typeof pageSchema> = json(pageSchema, await call(op, next, seen.size === 1 ? version : undefined));
          rows.push(...page.value);
          next = page.nextLink;
        }
        return rows;
      };

      async function checkGroup() {
        const entry = await notFound(call("resourceGroups.get", group, "2021-04-01"));
        const parsed = entry ? json(z.object({ tags, location: id }), entry) : undefined;
        if (!parsed || parsed.tags?.[ORDER_TAG] !== order.orderId || parsed.location !== region) {
          throw new CloudError("permission_mismatch");
        }
      }

      async function permissions() {
        await checkGroup();
        const [rg, subscription] = await Promise.all([
          list("permissions.group", group + "/providers/Microsoft.Authorization/permissions", permissionVersion, permission),
          list("permissions.subscription", sub + "/providers/Microsoft.Authorization/permissions", permissionVersion, permission),
        ]);
        const expected = azurePolicyActions;
        const allowed = (grants: z.infer<typeof permission>[], action: string) => grants.some(entry =>
          entry.actions.some(pattern => matches(pattern, action)) && !entry.notActions.some(pattern => matches(pattern, action)));
        const missing = [...new Set([
          ...expected.group.filter(action => !allowed(rg, action)),
          ...expected.subscription.filter(action => !allowed(subscription, action)),
        ])];
        const extra = (grants: z.infer<typeof permission>[], scope: readonly string[]) => {
          const expected = new Set(scope.map(action => action.toLowerCase()));
          return grants.some(grant => grant.dataActions.length > 0
            || grant.actions.some(action => !expected.has(action.toLowerCase())));
        };
        return {
          missing, excess: extra(subscription, expected.subscription) || extra(rg, [...expected.group, ...expected.subscription]),
        };
      }

      async function location(type: string) {
        const path = sub + "/providers/Microsoft.Compute/";
        const filter = "?$filter=" + encodeURIComponent("location eq '" + region + "'");
        const skus = await list("skus.list", path + "skus" + filter, "2021-07-01", z.object({
          name: id, resourceType: id, locations: z.array(id),
          restrictions: z.array(z.object({ type: id })).default([]),
        }));
        if (!skus.some(sku => sku.name === type && sku.resourceType === "virtualMachines"
          && sku.locations.includes(region) && sku.restrictions.every(entry => entry.type.toLowerCase() !== "location"))) return;
        const imagesPath = path + "locations/" + region + "/publishers/Canonical/artifacttypes/vmimage/offers/ubuntu-24_04-lts/skus/server/versions";
        const images = await notFound(call("images.list", imagesPath + "?$top=1&$orderby=name%20desc", computeVersion));
        if (!images) return;
        const image = json(z.array(z.object({ name: id })), images)[0]?.name;
        return image && /^\d+\.\d+\.\d+$/u.test(image) ? { zone: "regional", image } : undefined;
      }

      async function quota() {
        const usageSuffix = "/locations/" + region + "/usages";
        const [cpu, network] = await Promise.all([
          list("compute.usages", sub + "/providers/Microsoft.Compute" + usageSuffix, computeVersion, usage),
          list("network.usages", sub + "/providers/Microsoft.Network" + usageSuffix, networkVersion, usage),
        ]);
        const free = (rows: z.infer<typeof usage>[], name: string) => {
          const value = rows.find(row => row.name.value.toLowerCase() === name);
          return value && value.limit - value.currentValue;
        };
        return {
          vcpu: Math.min(free(cpu, "cores") ?? apiFailure(), free(cpu, "standardfsv2family") ?? apiFailure()),
          ipv4: Math.min(free(network, "standardskupublicipaddresses") ?? apiFailure(),
            free(network, "publicipaddresses") ?? Infinity),
        };
      }

      async function inventory(known: readonly CloudResource[] = []): Promise<InventoryItem[]> {
        await checkGroup();
        const keep = new Set(known.map(entry => entry.id.toLowerCase()));
        const shapes = [
          { type: "Microsoft.Compute/virtualMachines", version: computeVersion, kind: "server", rank: 0 },
          { type: "Microsoft.Compute/disks", version: diskVersion, kind: "disk", rank: 10, implicit: true },
          { type: "Microsoft.Network/networkInterfaces", version: networkVersion, kind: "network", rank: 10 },
          { type: "Microsoft.Network/publicIPAddresses", version: networkVersion, kind: "public_ip", rank: 20 },
          { type: "Microsoft.Network/networkSecurityGroups", version: networkVersion, kind: "firewall", rank: 20 },
          { type: "Microsoft.Network/virtualNetworks", version: networkVersion, kind: "network", rank: 30 },
          { type: "Microsoft.Storage/storageAccounts", version: storageVersion, kind: "bucket", rank: 50 },
        ] as const;
        const rows = await list("resources.list", group + "/resources", "2021-04-01", z.object({ id, tags, type: id, name: id }));
        const orderVm = resource("Microsoft.Compute/virtualMachines");
        const orderDisk = resource("Microsoft.Compute/disks");
        const owned = new Set(rows.filter(row => row.tags?.[ORDER_TAG] === order.orderId).map(row => row.id.toLowerCase()));
        const disk = z.object({ managedDisk: z.object({ id }).optional(), deleteOption: z.string().optional() });
        const computeDetails = z.object({ tags, properties: z.object({ storageProfile: z.object({
          osDisk: disk.extend({ createOption: id }),
          dataDisks: z.array(disk).default([]),
        }) }) });
        let bootDiskPendingTag = false;
        if (owned.has(orderVm.toLowerCase())) {
          const actual = await notFound(call("virtualMachines.get", orderVm, computeVersion));
          if (actual) {
            const vm = json(computeDetails, actual);
            const boot = vm.properties.storageProfile.osDisk;
            // VM 写入成功、磁盘标签尚未写入时，只有已核对的订单 VM 自建系统盘可继承标签。
            bootDiskPendingTag = vm.tags?.[ORDER_TAG] === order.orderId && boot.createOption === "FromImage"
              && boot.managedDisk?.id.toLowerCase() === orderDisk.toLowerCase() && boot.deleteOption === "Delete";
          }
        }
        const storageId = resource("Microsoft.Storage/storageAccounts", names.azureStorage);
        const containerId = storageId + "/blobServices/default/containers/backup";
        const sshId = resource("Microsoft.Network/networkSecurityGroups") + "/securityRules/delivery-ssh";
        const items: InventoryItem[] = [];
        for (const row of rows) {
          const shape = shapes.find(candidate => candidate.type.toLowerCase() === row.type.toLowerCase());
          if (!shape) {
            if (row.tags?.[ORDER_TAG] === order.orderId) apiFailure();
            continue;
          }
          if (row.id.toLowerCase() !== resource(shape.type, row.name).toLowerCase()) apiFailure();
          const orderTag = row.tags?.[ORDER_TAG]
            ?? (bootDiskPendingTag && row.id.toLowerCase() === orderDisk.toLowerCase() ? order.orderId : undefined);
          if (orderTag !== order.orderId && !keep.has(row.id.toLowerCase())
            && row.name !== names.resource && row.name !== names.azureStorage) continue;
          items.push({
            id: row.id, kind: shape.kind, rank: shape.rank, orderTag, implicit: "implicit" in shape,
            remove: async () => {
              if (shape.kind === "server") {
                const actual = await notFound(call("virtualMachines.get", row.id, computeVersion));
                if (!actual) return;
                const vm = json(computeDetails, actual);
                if (vm.tags?.[ORDER_TAG] !== order.orderId) apiFailure();
                const { osDisk, dataDisks } = vm.properties.storageProfile;
                if ([osDisk, ...dataDisks].some(entry => entry.deleteOption === "Delete"
                  && !owned.has(entry.managedDisk?.id.toLowerCase() ?? "")
                  && !(bootDiskPendingTag && entry === osDisk && entry.managedDisk?.id.toLowerCase() === orderDisk.toLowerCase()))) apiFailure();
              }
              await notFound(call(shape.kind + ".delete", row.id, shape.version, "DELETE"));
            },
          });
        }

        // 标记不支持 Azure tags 的子资源，与父 NSG/存储账户独立核对。
        const children = [
          { id: containerId, kind: "bucket", version: storageVersion, rank: 45 },
          { id: sshId, kind: "firewall", version: networkVersion, rank: 15 },
        ] as const;
        for (const child of children) {
          const raw = await notFound(call(child.kind + ".get", child.id, child.version));
          if (!raw) continue;
          const { properties } = json(z.object({ properties: z.object({ description: z.string().optional(), metadata: tags }) }), raw);
          const orderTag = properties.metadata?.maplayer_order
            ?? (properties.description === ORDER_TAG + "=" + order.orderId ? order.orderId : undefined);
          items.push({
            id: child.id, kind: child.kind, orderTag, rank: child.rank,
            remove: async () => { await notFound(call(child.kind + ".delete", child.id, child.version, "DELETE")); },
          });
        }
        return items;
      }

      return {
        accountId: subscriptionId, identity: "temporary",
        environment: { ARM_CLIENT_ID: app.clientId, ARM_CLIENT_SECRET: app.credential, ARM_TENANT_ID: tenantId },
        permissions, location, quota, inventory,
        console: async (instanceId) => {
          if (instanceId.toLowerCase() !== resource("Microsoft.Compute/virtualMachines").toLowerCase()) apiFailure();
          const response = await call("retrieveBootDiagnosticsData", instanceId + "/retrieveBootDiagnosticsData", computeVersion, "POST");
          const { serialConsoleLogBlobUri } = json(z.object({ serialConsoleLogBlobUri: z.url().optional() }), response);
          if (!serialConsoleLogBlobUri) return "";
          const url = new URL(serialConsoleLogBlobUri);
          if (url.protocol !== "https:" || !url.hostname.endsWith(".blob.core.windows.net") || url.username || url.password) apiFailure();
          return (await request(io, "azure:serialConsole", url, signal)).text();
        },
      };
    },
  };
}
