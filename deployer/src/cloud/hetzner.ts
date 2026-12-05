import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { cloudSizes } from "@surreal-ck/shared/delivery-order";
import { ApiError, audited, baseEnv, decodeJson, json, notFound, request, type CloudIO } from "./io";
import { apiFailure, type CloudAdapter, type InventoryItem } from "./types";

const cloudResources = [
  { path: "servers", result: "server", kind: "server", rank: 0 },
  { path: "primary_ips", result: "primary_ip", kind: "public_ip", rank: 10 },
  { path: "firewalls", result: "firewall", kind: "firewall", rank: 20 },
  { path: "networks", result: "network", kind: "network", rank: 30 },
] as const;
const resource = z.object({ id: z.number().int().positive(), labels: z.record(z.string(), z.string()) });
const pagination = z.object({ meta: z.object({ pagination: z.object({ next_page: z.number().int().positive().nullable() }) }) });

export function hetznerAdapter(io: CloudIO): CloudAdapter<"hetzner"> {
  return {
    async open(order, grant, signal) {
      const { region, size } = order.cloud;
      const { resource: bucket } = cloudOrderNames(order.orderId);
      const endpoint = `https://${region}.your-objectstorage.com`;
      const call = (path: string, operation: string, method = "GET") => request(
        io, "hetzner:" + operation, new URL("https://api.hetzner.cloud/v1/" + path), signal,
        { method, headers: { Authorization: "Bearer " + grant.apiToken } },
      ).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof ApiError) throw error;
        return apiFailure();
      });
      const read = async (path: string, operation: string) => (await call(path, operation)).json().catch(() => apiFailure()) as unknown;
      const s3 = (operation: "list-buckets" | "delete-bucket") => audited(io, "hetzner:s3:" + operation, async () => {
        const result = await io.command({
          argv: ["aws", "s3api", operation, "--endpoint-url", endpoint, "--region", region, "--output", "json",
            "--no-cli-pager", ...(operation === "delete-bucket" ? ["--bucket", bucket] : [])],
          env: { ...baseEnv(), AWS_ACCESS_KEY_ID: grant.s3AccessKey, AWS_SECRET_ACCESS_KEY: grant.s3SecretKey,
            AWS_SHARED_CREDENTIALS_FILE: "/dev/null", AWS_CONFIG_FILE: "/dev/null", AWS_EC2_METADATA_DISABLED: "true" },
          signal,
        }).catch(() => apiFailure());
        if (result.code === 0) return result.stdout;
        if (/\(NoSuchBucket\)/u.test(result.stderr)) throw new ApiError(404);
        if (/\((?:AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch)\)/u.test(result.stderr)) throw new ApiError(403);
        if (/\(BucketNotEmpty\)/u.test(result.stderr)) throw new ApiError(409);
        return apiFailure();
      });
      const list = (path: string, value: unknown) => json(z.object({
        [path]: z.array(resource),
      }), value)[path] ?? apiFailure();
      const buckets = async () => {
        const data = decodeJson(await s3("list-buckets"));
        return json(z.object({ Buckets: z.array(z.object({ Name: z.string() })) }), data).Buckets;
      };

      return {
        accountId: "project",
        identity: "temporary",
        environment: { HCLOUD_TOKEN: grant.apiToken, MINIO_USER: grant.s3AccessKey, MINIO_PASSWORD: grant.s3SecretKey },
        permissions: async () => {
          // 项目 token 没有权限内省接口。确认凭证有效且交付使用空项目。
          const paths = [...cloudResources.map(row => row.path), "volumes", "ssh_keys", "floating_ips", "load_balancers"];
          const [existing, storage] = await Promise.all([
            Promise.all(paths.map(async path => list(path, await read(path + "?per_page=1", path)))),
            buckets(),
          ]);
          return { missing: [], excess: storage.length > 0 || existing.some(rows => rows.length > 0) };
        },
        location: async type => {
          const [types, images] = await Promise.all([
            read("server_types?name=" + encodeURIComponent(type), "server_types"),
            read("images?name=ubuntu-24.04&architecture=x86&type=system", "images"),
          ]);
          const { server_types } = json(z.object({ server_types: z.array(z.object({
            name: z.string(), architecture: z.string(), cores: z.number(), memory: z.number(), disk: z.number(),
            locations: z.array(z.object({ name: z.string(), available: z.boolean() })),
          })) }), types);
          const { images: entries } = json(z.object({ images: z.array(z.object({
            id: z.number().int().positive(), name: z.string(), architecture: z.string(), type: z.string(),
          })) }), images);
          const spec = cloudSizes[size];
          const available = server_types.some(sku => sku.name === type && sku.architecture === "x86"
            && sku.cores >= spec.vcpu && sku.memory >= spec.ramGb && sku.disk >= spec.diskGb
            && sku.locations.some(entry => entry.name === region && entry.available));
          const image = entries.find(row => row.name === "ubuntu-24.04" && row.architecture === "x86" && row.type === "system");
          if (available && image) return { zone: region, image: String(image.id) };
        },
        // 项目剩余配额需在 Hetzner 控制台核对，由计划向客户展示。
        quota: async () => undefined,
        inventory: async (known = []) => {
          const groups = await Promise.all(cloudResources.map(async definition => {
            const { path, result, kind, rank } = definition;
            const items = new Map<number, InventoryItem>();
            const include = (row: z.infer<typeof resource>) => {
              const orderTag = row.labels[ORDER_TAG];
              items.set(row.id, {
                id: String(row.id), kind, rank, orderTag,
                remove: async () => {
                  const target = path + "/" + row.id;
                  const live = await notFound(read(target, path));
                  if (!live) return;
                  const current = json(z.object({ [result]: resource }), live)[result];
                  if (current?.id !== row.id || current.labels[ORDER_TAG] !== order.orderId) apiFailure();
                  await notFound(call(target, path + ":delete", "DELETE"));
                },
              });
            };
            const query = new URLSearchParams({ label_selector: ORDER_TAG + "=" + order.orderId, per_page: "50" });
            let page: number | null = 1;
            while (page !== null) {
              query.set("page", String(page));
              const response = await read(path + "?" + query, path);
              for (const row of list(path, response)) {
                if (row.labels[ORDER_TAG] !== order.orderId) apiFailure();
                include(row);
              }
              const next: number | null = json(pagination, response).meta.pagination.next_page;
              if (next !== null && (next <= page || next > 100)) apiFailure();
              page = next;
            }
            for (const entry of known.filter(entry => entry.kind === kind)) {
              const id = Number(entry.id);
              if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== entry.id) apiFailure();
              if (items.has(id)) continue;
              const response = await notFound(read(path + "/" + id, path));
              if (response) {
                const row = json(z.object({ [result]: resource }), response)[result] ?? apiFailure();
                if (row.id !== id) apiFailure();
                include(row);
              }
            }
            return [...items.values()];
          }));
          const items = groups.flat();
          // Hetzner S3 不支持桶标签。只处理本单专用项目里具有完整订单标识的桶名。
          if ((await buckets()).some(entry => entry.Name === bucket)) items.push({
            id: bucket, kind: "bucket", orderTag: order.orderId, rank: 40,
            remove: async () => { await notFound(s3("delete-bucket")); },
          });
          return items;
        },
      };
    },
  };
}
