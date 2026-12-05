import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { aliyunRolePolicy, cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { aliyunPolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, audited, baseEnv, id, json, notFound, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type InventoryItem } from "./types";

type Access = { AccessKeyId: string; AccessKeySecret: string; SecurityToken?: string };

const rfc3986 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/gu, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());

type RpcService = "ecs" | "vpc" | "ram" | "sts" | "quotas";
function rpc(io: CloudIO, access: Access, region: string, signal: AbortSignal) {
  const versions: Record<RpcService, string> = {
    ecs: "2014-05-26", vpc: "2016-04-28", ram: "2015-05-01", sts: "2015-04-01", quotas: "2020-05-10",
  };
  return (service: RpcService, action: string, args: Record<string, string> = {}) => audited(io, "aliyun:" + action, async () => {
    const params: Record<string, string> = {
      Format: "JSON", Version: versions[service], AccessKeyId: access.AccessKeyId,
      SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0", SignatureNonce: randomUUID(),
      Timestamp: new Date().toISOString().replace(/\.\d+Z$/u, "Z"), Action: action, ...args,
      ...(access.SecurityToken ? { SecurityToken: access.SecurityToken } : {}),
    };
    const canonical = Object.keys(params).sort().map(key => rfc3986(key) + "=" + rfc3986(params[key] ?? "")).join("&");
    const signature = createHmac("sha1", access.AccessKeySecret + "&").update("POST&%2F&" + rfc3986(canonical)).digest("base64");
    const host = service === "ecs" || service === "vpc" ? service + "." + region : service;
    const response = await io.fetch("https://" + host + ".aliyuncs.com/", {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: canonical + "&Signature=" + rfc3986(signature),
    });
    const result = await response.json().catch(() => undefined) as unknown;
    if (response.ok) return result;
    const code = z.object({ Code: z.string() }).safeParse(result).data?.Code ?? "";
    if (response.status === 404 || /\.NotFound$/iu.test(code)) throw new ApiError(404);
    const retry = /DependencyViolation|Incorrect.*Status|OperationConflict|Throttl|Invalid.*InUse/u.test(code);
    throw new ApiError(response.status, retry || response.status >= 500 || response.status === 429);
  });
}

const identitySchema = z.object({ Arn: id, AccountId: id, IdentityType: z.enum(["Account", "RAMUser", "AssumedRoleUser"]) });
const actionList = z.union([z.string().transform(value => [value]), z.array(z.string())]);
const documentSchema = z.object({ Statement: z.array(z.object({
  Effect: z.enum(["Allow", "Deny"]), Action: actionList, Resource: actionList, Condition: z.unknown().optional(),
})) });
const tagShape = z.object({ TagKey: z.string(), TagValue: z.string(), ResourceId: id });
const page = z.object({ NextToken: z.string().optional(), TagResources: z.object({ TagResource: z.array(tagShape) }) });
const permissionNames = [...aliyunPolicyActions.regional, ...aliyunPolicyActions.bucket, ...aliyunPolicyActions.role];

export function aliyunAdapter(io: CloudIO, source: Access, trusted?: string): CloudAdapter<"aliyun"> {
  return {
    async open(order, grant, signal) {
      const names = cloudOrderNames(order.orderId);
      const region = order.cloud.region;
      const account = /^acs:ram::(\d{16}):role\//u.exec(grant.roleArn)?.[1];
      if (!account || grant.roleArn !== "acs:ram::" + account + ":role/" + names.resource) throw new CloudError("credentials_invalid");
      const bootstrap = rpc(io, source, region, signal);
      const identity = json(identitySchema, await bootstrap("sts", "GetCallerIdentity"));
      if (identity.IdentityType === "Account") throw new CloudError("root_credential");
      if (trusted && identity.Arn !== trusted && !identity.Arn.startsWith(trusted.replace(":role/", ":assumed-role/") + "/")) {
        throw new CloudError("credentials_invalid");
      }
      const assumed = await bootstrap("sts", "AssumeRole", {
        RoleArn: grant.roleArn, RoleSessionName: names.resource, ExternalId: names.externalId, DurationSeconds: "3600",
      }).catch((error: unknown) => {
        if (error instanceof ApiError && [400, 403].includes(error.status)) throw new CloudError("credentials_invalid");
        throw error;
      });
      const { Credentials: access } = json(z.object({ Credentials: z.object({
        AccessKeyId: id, AccessKeySecret: id, SecurityToken: z.string().min(1),
      }) }), assumed);
      const invoke = rpc(io, access, region, signal);
      const call: typeof invoke = (service, action, args) => invoke(service, action, {
        ...(service === "ecs" || service === "vpc" ? { RegionId: region } : {}), ...args,
      });
      const caller = json(identitySchema, await call("sts", "GetCallerIdentity"));
      if (caller.IdentityType !== "Account" && (caller.IdentityType !== "AssumedRoleUser" || caller.AccountId !== account
        || caller.Arn !== "acs:ram::" + account + ":assumed-role/" + names.resource + "/" + names.resource)) {
        throw new CloudError("credentials_invalid");
      }

      async function permissions() {
        const result = await call("ram", "ListPoliciesForRole", { RoleName: names.resource });
        const policies = json(z.object({ Policies: z.object({ Policy: z.array(z.object({ PolicyName: id, PolicyType: id })) }) }), result).Policies.Policy;
        const policyConfig = policies.find(policy => policy.PolicyName === names.resource && policy.PolicyType === "Custom");
        if (!policyConfig) return { missing: permissionNames, excess: policies.length > 0 };
        const { DefaultPolicyVersion } = json(z.object({ DefaultPolicyVersion: z.object({ PolicyDocument: z.string() }) }),
          await call("ram", "GetPolicy", { PolicyName: names.resource, PolicyType: "Custom" }));
        const statements = json(documentSchema, JSON.parse(DefaultPolicyVersion.PolicyDocument) as unknown).Statement;
        const published = json(documentSchema, aliyunRolePolicy(order.orderId)).Statement;
        // RAM 没有通用的写操作 dry-run。逐项核对绑定中的操作、资源和条件。
        const covers = (action: string, resources: string[]) => statements.some(statement => statement.Effect === "Allow"
          && !statement.Condition && statement.Action.includes(action)
          && resources.every(resource => statement.Resource.includes(resource)));
        const missing = published.flatMap(statement => statement.Action.filter(action => !covers(action, statement.Resource)));
        const excess = policies.length !== 1 || statements.some(statement => statement.Effect === "Allow"
          && statement.Action.some(action => !published.some(expected => expected.Action.includes(action)
            && statement.Resource.every(resource => expected.Resource.includes(resource)))));
        return { missing, excess };
      }

      async function location(type: string) {
        const offer = z.object({ AvailableZones: z.object({ AvailableZone: z.array(z.object({
          ZoneId: id, AvailableResources: z.object({ AvailableResource: z.array(z.object({
            SupportedResources: z.object({ SupportedResource: z.array(z.object({ Value: id, StatusCategory: id })) }),
          })) }),
        })) }) });
        const availability = json(offer, await call("ecs", "DescribeAvailableResource", {
          DestinationResource: "InstanceType", InstanceType: type, InstanceChargeType: "PostPaid", NetworkCategory: "vpc",
        }));
        const zone = availability.AvailableZones.AvailableZone.filter(entry => entry.AvailableResources.AvailableResource
          .some(resource => resource.SupportedResources.SupportedResource.some(sku => sku.Value === type && sku.StatusCategory === "WithStock")))
          .map(entry => entry.ZoneId).sort()[0];
        if (!zone) return;
        const data = json(z.object({ Images: z.object({ Image: z.array(z.object({
          ImageId: id, Status: id, CreationTime: id,
        })) }) }), await call("ecs", "DescribeImages", {
          ImageOwnerAlias: "system", ImageName: "ubuntu_24_04_x64*", Architecture: "x86_64", Status: "Available",
        }));
        const image = data.Images.Image.filter(entry => entry.ImageId.startsWith("ubuntu_24_04_x64") && entry.Status === "Available")
          .sort((a, b) => b.CreationTime.localeCompare(a.CreationTime))[0]?.ImageId;
        if (image) return { zone, image };
      }

      async function quota() {
        const names = ["max-postpaid-instance-vcpu-count", "used-postpaid-instance-vcpu-count"];
        const [attributes, eip] = await Promise.all([
          call("ecs", "DescribeAccountAttributes", { "AttributeName.1": names[0]!, "AttributeName.2": names[1]! }),
          call("quotas", "GetProductQuota", { ProductCode: "eip", QuotaActionCode: "eip_quota_instances_num" }),
        ]);
        const { AccountAttributeItems } = json(z.object({ AccountAttributeItems: z.object({ AccountAttributeItem: z.array(z.object({
          AttributeName: id, AttributeValues: z.object({ ValueItem: z.array(z.object({ Value: z.coerce.number().nonnegative() })) }),
        })) }) }), attributes);
        const count = (name: string) => AccountAttributeItems.AccountAttributeItem.find(item => item.AttributeName === name)
          ?.AttributeValues.ValueItem[0]?.Value ?? apiFailure();
        const ipv4 = json(z.object({ Quota: z.object({ TotalQuota: z.number().nonnegative(), TotalUsage: z.number().nonnegative() }) }), eip).Quota;
        return { vcpu: count(names[0]!) - count(names[1]!), ipv4: ipv4.TotalQuota - ipv4.TotalUsage };
      }

      const oss = (action: string) => audited(io, "aliyun:oss:" + action, async () => {
        const result = await io.command({
          argv: ["ossutil", "api", action, "--bucket", names.resource, "--region", region, "--mode", "StsToken",
            "--config-file", "/dev/null", "--output-format", "json"],
          env: { ...baseEnv(), OSS_ACCESS_KEY_ID: access.AccessKeyId, OSS_ACCESS_KEY_SECRET: access.AccessKeySecret,
            OSS_SESSION_TOKEN: access.SecurityToken }, signal,
        });
        if (result.code === 0) return result.stdout ? JSON.parse(result.stdout) as unknown : undefined;
        if (/NoSuchBucket|NoSuchTagSet/u.test(result.stderr)) throw new ApiError(404);
        if (/BucketNotEmpty/u.test(result.stderr)) throw new ApiError(409);
        return apiFailure();
      });

      async function inventory(known: readonly CloudResource[] = []): Promise<InventoryItem[]> {
        const definitions = [
          { service: "ecs", type: "instance", kind: "server", rank: 0, action: "DeleteInstance", param: "InstanceId" },
          { service: "ecs", type: "disk", kind: "disk", rank: 10, action: "DeleteDisk", param: "DiskId", implicit: true },
          { service: "vpc", type: "EIP", kind: "public_ip", rank: 10, action: "ReleaseEipAddress", param: "AllocationId" },
          { service: "ecs", type: "securitygroup", kind: "firewall", rank: 20, action: "DeleteSecurityGroup", param: "SecurityGroupId" },
          { service: "vpc", type: "VSWITCH", kind: "network", rank: 30, action: "DeleteVSwitch", param: "VSwitchId" },
          { service: "vpc", type: "VPC", kind: "network", rank: 40, action: "DeleteVpc", param: "VpcId" },
        ] as const;
        const groups = await Promise.all(definitions.map(async definition => {
          const list: InventoryItem[] = [];
          let token: string | undefined;
          const seen = new Set<string>();
          do {
            const result = json(page, await call(definition.service, "ListTagResources", {
              ResourceType: definition.type, "Tag.1.Key": ORDER_TAG, "Tag.1.Value": order.orderId,
              ...(token ? { NextToken: token } : {}),
            }));
            for (const row of result.TagResources.TagResource) {
              if (row.TagKey !== ORDER_TAG || row.TagValue !== order.orderId) apiFailure();
              list.push({
                kind: definition.kind, id: row.ResourceId, orderTag: row.TagValue, rank: definition.rank,
                implicit: "implicit" in definition,
                remove: async () => {
                  await notFound(call(definition.service, definition.action, {
                    [definition.param]: row.ResourceId,
                    ...(definition.type === "instance" ? { Force: "true" } : {}),
                  }));
                },
              });
            }
            token = result.NextToken;
            if (token && (seen.size >= 100 || seen.has(token))) apiFailure();
            if (token) seen.add(token);
          } while (token);
          return list;
        }));
        const list = groups.flat();
        const keep = new Set(known.map(entry => entry.id));
        // 已登记但标签匹配列表中消失的资源，必须经资源接口确认已经不存在。
        const lookup = [
          ["i-", "ecs", "DescribeInstances", "InstanceIds", "Instances", "Instance"],
          ["d-", "ecs", "DescribeDisks", "DiskIds", "Disks", "Disk"],
          ["sg-", "ecs", "DescribeSecurityGroups", "SecurityGroupId", "SecurityGroups", "SecurityGroup"],
          ["eip-", "vpc", "DescribeEipAddresses", "AllocationId", "EipAddresses", "EipAddress"],
          ["vsw-", "vpc", "DescribeVSwitches", "VSwitchId", "VSwitches", "VSwitch"],
          ["vpc-", "vpc", "DescribeVpcs", "VpcId", "Vpcs", "Vpc"],
        ] as const;
        for (const entry of known) {
          if (entry.id === names.resource || list.some(row => row.id === entry.id)) continue;
          const found = lookup.find(([prefix]) => entry.id.startsWith(prefix));
          if (!found) apiFailure();
          const [, service, action, param, outer, inner] = found;
          const response = await notFound(call(service, action, { [param]: param.endsWith("Ids") ? JSON.stringify([entry.id]) : entry.id }));
          if (response && json(z.object({ [outer]: z.object({ [inner]: z.array(z.unknown()) }) }), response)[outer]?.[inner]?.length) {
            list.push({ ...entry, orderTag: undefined, rank: 0, remove: async () => {} });
          }
        }
        const bucketInfo = await notFound(oss("get-bucket-info"));
        if (bucketInfo) {
          const { Bucket } = json(z.object({ Bucket: z.object({ Owner: z.object({ ID: id }) }) }), bucketInfo);
          const result = await notFound(oss("get-bucket-tagging"));
          const tagSet = z.object({ TagSet: z.object({ Tag: z.union([
            z.array(z.object({ Key: id, Value: id })), z.object({ Key: id, Value: id }).transform(tag => [tag]),
          ]) }) });
          const tag = result && json(tagSet, result).TagSet.Tag.find(tag => tag.Key === ORDER_TAG)?.Value;
          if (tag === order.orderId || keep.has(names.resource)) list.push({
            id: names.resource, kind: "bucket", orderTag: Bucket.Owner.ID === account && typeof tag === "string" ? tag : undefined,
            rank: 50, remove: async () => { await notFound(oss("delete-bucket")); },
          });
        }
        return list;
      }

      return {
        accountId: account, identity: caller.IdentityType === "Account" ? "root" : "temporary",
        environment: {
          ALICLOUD_ACCESS_KEY: access.AccessKeyId, ALICLOUD_SECRET_KEY: access.AccessKeySecret,
          ALICLOUD_SECURITY_TOKEN: access.SecurityToken,
        },
        permissions, location, quota, inventory,
        console: async (instanceId) => {
          if (!/^i-[a-z0-9]+$/u.test(instanceId)) apiFailure();
          const { ConsoleOutput } = json(z.object({ ConsoleOutput: z.string().optional() }),
            await call("ecs", "GetInstanceConsoleOutput", { InstanceId: instanceId }));
          return ConsoleOutput ? Buffer.from(ConsoleOutput, "base64").toString("utf8") : "";
        },
      };
    },
  };
}
