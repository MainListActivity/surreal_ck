import { z } from "zod";
import { cloudOrderNames, tencentRolePolicy } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { cloudSizes } from "@surreal-ck/shared/delivery-order";
import { ApiError, decodeJson, json, notFound, type CloudIO } from "./io";
import { tencentBucket, tencentRpc, type TencentAccess } from "./tencent-api";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

const callerSchema = z.object({ Type: z.string(), AccountId: z.string(), UserId: z.string() });
const policyValues = z.union([z.string().transform(value => [value]), z.array(z.string())]);
const policyDocument = z.strictObject({ version: z.literal("2.0"), statement: z.array(z.strictObject({
  effect: z.literal("allow"), action: policyValues, resource: policyValues,
})) });
const tag = z.object({ TagKey: z.string(), TagValue: z.string() });
const taggedResources = z.object({
  PaginationToken: z.string().nullish(),
  ResourceTagMappingList: z.array(z.object({ Resource: z.string(), Tags: z.array(tag) })).nullable(),
});
const resources = [
  { prefix: "ins", path: "cvm:instance", service: "cvm", kind: "server", rank: 0,
    read: "DescribeInstances", param: "InstanceIds", rows: "InstanceSet", field: "InstanceId", remove: "TerminateInstances" },
  { prefix: "eip", path: "vpc:eip", service: "vpc", kind: "public_ip", rank: 10,
    read: "DescribeAddresses", param: "AddressIds", rows: "AddressSet", field: "AddressId", remove: "ReleaseAddresses" },
  { prefix: "sg", path: "vpc:sg", service: "vpc", kind: "firewall", rank: 20,
    read: "DescribeSecurityGroups", param: "SecurityGroupIds", rows: "SecurityGroupSet", field: "SecurityGroupId", remove: "DeleteSecurityGroup" },
  { prefix: "subnet", path: "vpc:subnet", service: "vpc", kind: "network", rank: 30,
    read: "DescribeSubnets", param: "SubnetIds", rows: "SubnetSet", field: "SubnetId", remove: "DeleteSubnet" },
  { prefix: "vpc", path: "vpc:vpc", service: "vpc", kind: "network", rank: 40,
    read: "DescribeVpcs", param: "VpcIds", rows: "VpcSet", field: "VpcId", remove: "DeleteVpc" },
] as const;
type Definition = (typeof resources)[number];
const resourceId = /^(ins|eip|sg|subnet|vpc|disk)-[a-z0-9]+$/u;
const diskList = z.object({ DiskSet: z.array(z.object({ DiskId: z.string(), InstanceId: z.string().nullish() })) });
const credentialsError = (error: unknown): never => {
  if (error instanceof ApiError && [400, 401, 403].includes(error.status)) throw new CloudError("credentials_invalid");
  throw error;
};

export function tencentAdapter(io: CloudIO, source: TencentAccess, principal: string): CloudAdapter<"tencent"> {
  return {
    async open(order, grant, signal) {
      const name = cloudOrderNames(order.orderId);
      const { region, size } = order.cloud;
      const account = /^qcs::cam::uin\/(\d+):roleName\//u.exec(grant.roleArn)?.[1];
      if (!account || grant.roleArn !== `qcs::cam::uin/${account}:roleName/${name.resource}`) {
        throw new CloudError("credentials_invalid");
      }
      const bootstrap = tencentRpc(io, source, region, signal);
      const caller = json(callerSchema, await bootstrap("sts", "GetCallerIdentity").catch(credentialsError));
      if (caller.UserId === caller.AccountId || caller.Type === "Root") throw new CloudError("root_credential");
      if (caller.Type !== "CAMUser" || `qcs::cam::uin/${caller.AccountId}:uin/${caller.UserId}` !== principal) {
        throw new CloudError("credentials_invalid");
      }
      const policy = tencentRolePolicy(order.orderId, region, grant.appId);
      const assumed = await bootstrap("sts", "AssumeRole", {
        RoleArn: grant.roleArn, RoleSessionName: name.resource, ExternalId: name.externalId,
        DurationSeconds: 3600, Policy: encodeURIComponent(JSON.stringify(policy)),
      }).catch(credentialsError);
      const { Credentials } = json(z.object({ Credentials: z.object({
        TmpSecretId: z.string().min(1), TmpSecretKey: z.string().min(1), Token: z.string().min(1),
      }) }), assumed);
      const access = { secretId: Credentials.TmpSecretId, secretKey: Credentials.TmpSecretKey, token: Credentials.Token };
      const call = tencentRpc(io, access, region, signal);
      const identity = json(callerSchema, await call("sts", "GetCallerIdentity"));
      if (identity.UserId === identity.AccountId || identity.Type === "Root") throw new CloudError("root_credential");
      const [roleId, session] = identity.UserId.split(":");
      if (identity.Type !== "CAMRole" || identity.AccountId !== account || session !== name.resource
        || !roleId || !/^\d+$/u.test(roleId)) throw new CloudError("credentials_invalid");
      const bucket = name.resource + "-" + grant.appId;
      const cos = tencentBucket(io, access, `${bucket}.cos.${region}.myqcloud.com`, signal);

      async function permissions() {
        const allActions = policy.statement.flatMap(entry => entry.action);
        const { List, TotalNum } = json(z.object({ TotalNum: z.number().int().nonnegative(), List: z.array(z.object({
          PolicyId: z.number().int().positive(), PolicyName: z.string(), PolicyType: z.string().nullish(),
        })).nullish() }), await call("cam", "ListAttachedRolePolicies", { RoleId: roleId, Page: 1, Rp: 2 }));
        if (TotalNum > 1) return { missing: [], excess: true };
        const attached = List?.[0];
        if (TotalNum === 0 || !attached) return { missing: allActions, excess: false };
        if (attached.PolicyName !== name.resource || attached.PolicyType !== "User") return { missing: [], excess: true };
        const { PolicyDocument, Type } = json(z.object({ PolicyDocument: z.string(), Type: z.number() }),
          await call("cam", "GetPolicy", { PolicyId: attached.PolicyId }));
        const document = policyDocument.safeParse(decodeJson(PolicyDocument));
        if (Type !== 1 || !document.success) return { missing: [], excess: true };
        const actual = document.data.statement.flatMap(statement =>
          statement.action.flatMap(action => statement.resource.map(resource => action + "\0" + resource)));
        const expected = policy.statement.flatMap(statement =>
          statement.action.flatMap(action => statement.resource.map(resource => action + "\0" + resource)));
        const missing = expected.filter(item => !actual.includes(item)).map(item => item.split("\0")[0] ?? apiFailure());
        const excess = actual.some(item => !expected.includes(item));
        if (missing.length || excess) return { missing, excess };
        // 配额接口同时返回该账户的 APPID，避免拿错误后缀操作 COS。
        await verifyAppId();
        return { missing, excess: Boolean(await notFound(cos("HEAD"))) };
      }

      async function location(type: string) {
        const [offers, images] = await Promise.all([
          call("cvm", "DescribeZoneInstanceConfigInfos", {
            Filters: [{ Name: "instance-type", Values: [type] }, { Name: "instance-charge-type", Values: ["POSTPAID_BY_HOUR"] }],
          }),
          call("cvm", "DescribeImages", {
            Filters: [{ Name: "image-type", Values: ["PUBLIC_IMAGE"] }, { Name: "image-name", Values: ["Ubuntu Server 24.04"] }],
            Limit: 100, InstanceType: type,
          }),
        ]);
        const { InstanceTypeQuotaSet } = json(z.object({ InstanceTypeQuotaSet: z.array(z.object({
          Zone: z.string(), InstanceType: z.string(), InstanceChargeType: z.string(), Status: z.string(),
        })) }), offers);
        const zone = InstanceTypeQuotaSet.filter(entry => entry.Zone.startsWith(region + "-")
          && entry.InstanceType === type && entry.InstanceChargeType === "POSTPAID_BY_HOUR" && entry.Status === "SELL")
          .map(entry => entry.Zone).sort()[0];
        const { ImageSet } = json(z.object({ ImageSet: z.array(z.object({
          ImageId: z.string().regex(/^img-[a-z0-9]+$/u), OsName: z.string(), ImageType: z.string(), Architecture: z.string(),
          ImageState: z.string(), CreatedTime: z.string(),
        })) }), images);
        const image = ImageSet.filter(row => row.ImageType === "PUBLIC_IMAGE" && row.ImageState === "NORMAL"
          && row.Architecture === "x86_64" && /Ubuntu.*24\.04/iu.test(row.OsName))
          .sort((a, b) => b.CreatedTime.localeCompare(a.CreatedTime))[0]?.ImageId;
        if (zone && image) return { zone, image };
      }

      async function verifyAppId(zone?: string) {
        const result = await call("cvm", "DescribeAccountQuota", zone ? { Filters: [{ Name: "zone", Values: [zone] }] } : {});
        if (String(json(z.object({ AppId: z.number().int().positive() }), result).AppId) !== grant.appId) {
          throw new CloudError("credentials_invalid");
        }
        return result;
      }

      async function read(definition: Definition, id: string) {
        const data = await notFound(call(definition.service, definition.read, { [definition.param]: [id] }));
        if (!data) return;
        const schema = z.object({ [definition.rows]: z.array(z.record(z.string(), z.unknown())).nullable() });
        return json(schema, data)[definition.rows]?.some(entry => entry[definition.field] === id);
      }

      async function currentTag(definition: Definition, id: string) {
        const [service, type] = definition.path.split(":");
        const resource = `qcs::${service}:${region}:uin/${account}:${type}/${id}`;
        const data = json(taggedResources, await call("tag", "GetResources", { ResourceList: [resource] }));
        return data.ResourceTagMappingList?.find(row => row.Resource === resource)
          ?.Tags.find(entry => entry.TagKey === ORDER_TAG)?.TagValue;
      }

      async function bucketTag() {
        if (!await notFound(cos("HEAD"))) return null;
        const response = await notFound(cos("GET"));
        if (!response) return undefined;
        const xml = await response.text().catch(() => apiFailure());
        const tags = [...xml.matchAll(/<Tag>\s*<Key>maplayer-order<\/Key>\s*<Value>(txn_[a-z0-9]{26})<\/Value>\s*<\/Tag>/gu)];
        return tags.length === 1 ? tags[0]?.[1] : undefined;
      }

      async function inventory(known: readonly CloudResource[] = []): Promise<InventoryItem[]> {
        const makeItem = (definition: Definition, id: string, orderTag: string | undefined): InventoryItem => ({
          id, kind: definition.kind, orderTag, rank: definition.rank,
          remove: async () => {
            if (!await read(definition, id)) return;
            if (await currentTag(definition, id) !== order.orderId) apiFailure();
            const params = ["server", "public_ip"].includes(definition.kind)
              ? { [definition.param]: [id] } : { [definition.field]: id };
            await notFound(call(definition.service, definition.remove, params));
          },
        });
        const found = new Map<string, InventoryItem>();
        let cursor: string | null | undefined;
        const seen = new Set<string>();
        do {
          const data = json(taggedResources, await call("tag", "GetResources", {
            TagFilters: [{ TagKey: ORDER_TAG, TagValues: [order.orderId] }],
            MaxResults: 100, ...(cursor ? { PaginationToken: cursor } : {}),
          }));
          for (const row of data.ResourceTagMappingList ?? []) {
            const parts = /^qcs::(cvm|vpc):([a-z0-9-]+):uin\/(\d+):([a-z]+)\/([a-z0-9-]+)$/u.exec(row.Resource);
            if (!parts || parts[2] !== region || parts[3] !== account) continue;
            const path = parts[1] + ":" + parts[4];
            const definition = resources.find(entry => entry.path === (path === "cvm:sg" ? "vpc:sg" : path));
            const id = parts[5];
            if (!definition) continue;
            if (!id || !resourceId.test(id) || !id.startsWith(definition.prefix + "-")
              || row.Tags.find(entry => entry.TagKey === ORDER_TAG)?.TagValue !== order.orderId) apiFailure();
            found.set(id, makeItem(definition, id, order.orderId));
          }
          cursor = data.PaginationToken;
          if (cursor && (seen.size >= 100 || seen.has(cursor))) apiFailure();
          if (cursor) seen.add(cursor);
        } while (cursor);
        for (const entry of known) {
          if (found.has(entry.id) || entry.id === bucket) continue;
          if (entry.kind === "disk" && /^disk-[a-z0-9]+$/u.test(entry.id)) {
            const data = await notFound(call("cbs", "DescribeDisks", { DiskIds: [entry.id] }));
            const disk = data && json(diskList, data).DiskSet.find(disk => disk.DiskId === entry.id);
            if (disk) {
              // 随实例销毁的系统盘只做读回。脱离本单实例的盘阻断回滚确认。
              const parent = found.get(disk.InstanceId ?? "");
              found.set(entry.id, { ...entry, rank: 10, implicit: true, orderTag: parent?.orderTag, remove: async () => {} });
            }
            continue;
          }
          const definition = resources.find(row => entry.kind === row.kind && entry.id.startsWith(row.prefix + "-"));
          if (!definition || !resourceId.test(entry.id)) apiFailure();
          if (await read(definition, entry.id)) found.set(entry.id, makeItem(definition, entry.id, await currentTag(definition, entry.id)));
        }
        const bucketOrder = await bucketTag();
        if (bucketOrder !== null) found.set(bucket, {
          id: bucket, kind: "bucket", orderTag: bucketOrder, rank: 50,
          remove: async () => {
            const current = await bucketTag();
            if (current === null) return;
            if (current !== order.orderId) apiFailure();
            await notFound(cos("DELETE"));
          },
        });
        return [...found.values()];
      }

      return {
        accountId: grant.appId, identity: "temporary",
        environment: { TENCENTCLOUD_SECRET_ID: access.secretId, TENCENTCLOUD_SECRET_KEY: access.secretKey,
          TENCENTCLOUD_SECURITY_TOKEN: access.token },
        permissions, location, inventory,
        quota: async (_type, { zone }) => {
          const [cvm, eip] = await Promise.all([verifyAppId(zone), call("vpc", "DescribeAddressQuota")]);
          const { AccountQuotaOverview } = json(z.object({ AccountQuotaOverview: z.object({ AccountQuota: z.object({
            PostPaidQuotaSet: z.array(z.object({ Zone: z.string(), RemainingQuota: z.number().nonnegative() })),
          }) }) }), cvm);
          const { QuotaSet } = json(z.object({ QuotaSet: z.array(z.object({
            QuotaId: z.string(), QuotaCurrent: z.number().nonnegative(), QuotaLimit: z.number().nonnegative(),
          })) }), eip);
          const instanceQuota = AccountQuotaOverview.AccountQuota.PostPaidQuotaSet.find(entry => entry.Zone === zone)?.RemainingQuota ?? 0;
          const ipv4Quota = QuotaSet.filter(entry => ["TOTAL_EIP_QUOTA", "DAILY_EIP_APPLY"].includes(entry.QuotaId));
          if (!ipv4Quota.some(entry => entry.QuotaId === "TOTAL_EIP_QUOTA")) apiFailure();
          return { vcpu: instanceQuota * cloudSizes[size].vcpu, ipv4: Math.min(...ipv4Quota.map(entry => entry.QuotaLimit - entry.QuotaCurrent)) };
        },
      };
    },
  };
}
