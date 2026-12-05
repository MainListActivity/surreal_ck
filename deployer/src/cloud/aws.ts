import { z } from "zod";
import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { awsPolicyActions, ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import { ApiError, audited, baseEnv, id, json, notFound, type CloudIO } from "./io";
import { apiFailure, CloudError, type CloudAdapter, type CloudResource, type Env, type InventoryItem } from "./types";

const tags = z.array(z.object({ Key: z.string(), Value: z.string() })).optional();
const tagOf = (entries: z.infer<typeof tags>) => entries?.find(tag => tag.Key === ORDER_TAG)?.Value;
const instances = z.object({ Reservations: z.array(z.object({ Instances: z.array(z.object({
  InstanceId: id, Tags: tags, State: z.object({ Name: id }), InstanceType: id,
  InstanceLifecycle: z.string().optional(),
  BlockDeviceMappings: z.array(z.object({
    Ebs: z.object({ VolumeId: id, DeleteOnTermination: z.boolean() }).optional(),
  })).optional(),
})) })) });

export function awsAdapter(io: CloudIO, sourceEnv: Env = {}, trusted?: string): CloudAdapter<"aws"> {
  return {
    async open(order, grant, signal) {
      const names = cloudOrderNames(order.orderId);
      const region = order.cloud.region;
      const account = /^arn:aws:iam::(\d{12}):role\//u.exec(grant.roleArn)?.[1] ?? "";
      if (!account || grant.roleArn !== "arn:aws:iam::" + account + ":role/" + names.awsRole) {
        throw new CloudError("credentials_invalid");
      }

      const common = {
        ...baseEnv(), AWS_REGION: region, AWS_DEFAULT_REGION: region, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off",
      };
      const run = (env: Env, service: string, action: string, args: string[] = []) => audited(io, "aws:" + service + ":" + action, async () => {
        const result = await io.command({
          argv: ["aws", "--region", region, "--output", "json", "--no-cli-pager", service, action, ...args],
          env, signal,
        });
        if (result.code === 0) return result.stdout ? JSON.parse(result.stdout) as unknown : undefined;
        // 只归类固定错误码，原始 stderr 可能含凭证及客户资源信息。
        if (/NotFound|\((?:404|NoSuchBucket|NoSuchTagSet|NoSuchEntity)\)/u.test(result.stderr)) throw new ApiError(404);
        if (/AccessDenied|UnauthorizedOperation|\(403\)/u.test(result.stderr)) throw new ApiError(403);
        if (/DependencyViolation|InvalidIPAddress\.InUse|VolumeInUse|IncorrectInstanceState|Throttl/u.test(result.stderr)) throw new ApiError(409, true);
        return apiFailure();
      });
      const bootstrap = { ...common, ...sourceEnv };
      const identitySchema = z.object({ Arn: id, Account: z.string().regex(/^\d{12}$/u) });
      const source = json(identitySchema, await run(bootstrap, "sts", "get-caller-identity"));
      if (source.Arn.endsWith(":root")) throw new CloudError("root_credential");
      const trustedRole = trusted?.split("/").at(-1);
      const trustedAccount = trusted?.split(":")[4];
      if (!source.Arn.includes(":assumed-role/") || (trusted && (source.Account !== trustedAccount
        || !source.Arn.startsWith("arn:aws:sts::" + trustedAccount + ":assumed-role/" + trustedRole + "/")))) {
        throw new CloudError("credentials_invalid");
      }

      const assumed = await run(bootstrap, "sts", "assume-role", [
        "--role-arn", grant.roleArn, "--external-id", names.externalId,
        "--role-session-name", order.orderId, "--duration-seconds", "3600",
      ]).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 403) throw new CloudError("credentials_invalid");
        throw error;
      });
      const { Credentials: temporary } = json(z.object({ Credentials: z.object({
        AccessKeyId: id, SecretAccessKey: id, SessionToken: z.string().min(1),
      }) }), assumed);
      const environment = {
        ...common, AWS_ACCESS_KEY_ID: temporary.AccessKeyId, AWS_SECRET_ACCESS_KEY: temporary.SecretAccessKey,
        AWS_SESSION_TOKEN: temporary.SessionToken, AWS_EC2_METADATA_DISABLED: "true",
      };
      const call = (service: string, action: string, ...args: string[]) => run(environment, service, action, args);
      const caller = json(identitySchema, await call("sts", "get-caller-identity"));
      const expectedArn = "arn:aws:sts::" + account + ":assumed-role/" + names.awsRole + "/" + order.orderId;
      if (!caller.Arn.endsWith(":root") && (caller.Account !== account || caller.Arn !== expectedArn)) {
        throw new CloudError("credentials_invalid");
      }
      const bucket = names.resource + "-" + account;
      const readInstances = async (...args: string[]) =>
        json(instances, await call("ec2", "describe-instances", ...args)).Reservations.flatMap(group => group.Instances);

      async function permissions() {
        const context = ["--context-entries", JSON.stringify([{
          ContextKeyName: "aws:RequestedRegion", ContextKeyType: "string", ContextKeyValues: [region],
        }])];
        const simulate = async (actions: readonly string[], resource: string) => {
          const result = await call("iam", "simulate-principal-policy", "--policy-source-arn", grant.roleArn,
            "--action-names", ...actions, "--resource-arns", resource, ...context);
          return json(z.object({ EvaluationResults: z.array(z.object({
            EvalActionName: id, EvalDecision: z.enum(["allowed", "implicitDeny", "explicitDeny"]),
          })) }), result).EvaluationResults.filter(row => row.EvalDecision === "allowed").map(row => row.EvalActionName.toLowerCase());
        };
        const missing: string[] = [];
        for (const [actions, resource] of [
          [awsPolicyActions.regional, "*"], [awsPolicyActions.bucket, "arn:aws:s3:::" + bucket],
          [awsPolicyActions.role, grant.roleArn],
        ] as const) {
          const allowed = new Set(await simulate(actions, resource));
          missing.push(...actions.filter(action => !allowed.has(action.toLowerCase())));
        }
        const attached = json(z.object({ AttachedPolicies: z.array(z.unknown()) }),
          await call("iam", "list-attached-role-policies", "--role-name", names.awsRole));
        const inline = json(z.object({ PolicyNames: z.array(z.string()) }),
          await call("iam", "list-role-policies", "--role-name", names.awsRole));
        const excessProbe = await simulate(["iam:CreateUser", "iam:PassRole", "s3:ListAllMyBuckets", "ec2:CreateNatGateway"], "*");
        return {
          missing,
          excess: attached.AttachedPolicies.length > 0 || inline.PolicyNames.some(name => name !== "maplayer-delivery") || excessProbe.length > 0,
        };
      }

      async function location(type: string) {
        const zones = json(z.object({ AvailabilityZones: z.array(z.object({ ZoneName: id, State: id, ZoneType: id })) }),
          await call("ec2", "describe-availability-zones", "--filters", "Name=state,Values=available"));
        const offered = json(z.object({ InstanceTypeOfferings: z.array(z.object({ Location: id })) }),
          await call("ec2", "describe-instance-type-offerings", "--location-type", "availability-zone",
            "--filters", "Name=instance-type,Values=" + type));
        const zone = zones.AvailabilityZones.filter(row => row.ZoneType === "availability-zone")
          .map(row => row.ZoneName).sort().find(name => offered.InstanceTypeOfferings.some(row => row.Location === name));
        if (!zone) return;
        const images = json(z.object({ Images: z.array(z.object({ ImageId: id, CreationDate: id })) }),
          await call("ec2", "describe-images", "--owners", "099720109477", "--filters",
            "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*", "Name=state,Values=available"));
        const image = images.Images.sort((a, b) => b.CreationDate.localeCompare(a.CreationDate))[0]?.ImageId;
        return image && /^ami-[a-f0-9]+$/u.test(image) ? { zone, image } : undefined;
      }

      async function quota() {
        const limit = async (code: string) => json(z.object({ Quota: z.object({ Value: z.number().nonnegative() }) }),
          await call("service-quotas", "get-service-quota", "--service-code", "ec2", "--quota-code", code)).Quota.Value;
        const [vcpuLimit, ipLimit, addresses, active, reservations] = await Promise.all([
          limit("L-1216C47A"), limit("L-0263D0A3"), call("ec2", "describe-addresses"),
          readInstances("--filters", "Name=instance-state-name,Values=pending,running,stopping,shutting-down"),
          call("ec2", "describe-capacity-reservations", "--filters", "Name=state,Values=active"),
        ]);
        // 为其它实例系列也计数，给出 Standard On-Demand 可用额度的保守下界。
        const capacity = json(z.object({ CapacityReservations: z.array(z.object({
          InstanceType: id, AvailableInstanceCount: z.number().int().nonnegative(),
        })) }), reservations).CapacityReservations;
        const usedTypes = [
          ...active.filter(row => !row.InstanceLifecycle).map(row => ({ type: row.InstanceType, count: 1 })),
          ...capacity.map(row => ({ type: row.InstanceType, count: row.AvailableInstanceCount })),
        ];
        const types = [...new Set(usedTypes.map(row => row.type))];
        const cpus = new Map<string, number>();
        for (let i = 0; i < types.length; i += 100) {
          const batch = json(z.object({ InstanceTypes: z.array(z.object({
            InstanceType: id, VCpuInfo: z.object({ DefaultVCpus: z.number().positive() }),
          })) }), await call("ec2", "describe-instance-types", "--instance-types", ...types.slice(i, i + 100)));
          for (const row of batch.InstanceTypes) cpus.set(row.InstanceType, row.VCpuInfo.DefaultVCpus);
        }
        const used = usedTypes.reduce((sum, row) => sum + row.count * (cpus.get(row.type) ?? apiFailure()), 0);
        return {
          vcpu: vcpuLimit - used,
          ipv4: ipLimit - json(z.object({ Addresses: z.array(z.unknown()) }), addresses).Addresses.length,
        };
      }

      async function inventory(known: readonly CloudResource[] = []): Promise<InventoryItem[]> {
        const keep = new Set(known.map(entry => entry.id));
        const list: InventoryItem[] = [];
        function add(kind: CloudResource["kind"], id: string, orderTag: string | undefined, rank: number, remove: () => Promise<unknown>, implicit = false) {
          if (orderTag === order.orderId || keep.has(id)) {
            list.push({ kind, id, orderTag, rank, implicit, remove: async () => { await notFound(remove()); } });
          }
        }

        const describe = async <T extends z.ZodType>(action: string, key: string, schema: T) => {
          const response = json(z.record(z.string(), z.unknown()), await call("ec2", "describe-" + action));
          return json(z.array(schema), response[key]);
        };
        const [servers, volumes, eips, nics, rules, groups, subnets, tables, gateways, vpcs, bucketTags] = await Promise.all([
          readInstances(),
          describe("volumes", "Volumes", z.object({ VolumeId: id, Tags: tags })),
          describe("addresses", "Addresses", z.object({
            AllocationId: id, AssociationId: id.optional(), NetworkInterfaceId: id.optional(), Tags: tags,
          })),
          describe("network-interfaces", "NetworkInterfaces", z.object({ NetworkInterfaceId: id, TagSet: tags })),
          describe("security-group-rules", "SecurityGroupRules", z.object({
            SecurityGroupRuleId: id, GroupId: id, IsEgress: z.boolean(), Tags: tags,
          })),
          describe("security-groups", "SecurityGroups", z.object({ GroupId: id, Tags: tags })),
          describe("subnets", "Subnets", z.object({ SubnetId: id, Tags: tags })),
          describe("route-tables", "RouteTables", z.object({
            RouteTableId: id, Tags: tags, VpcId: id, Associations: z.array(z.object({ Main: z.boolean() })).default([]),
          })),
          describe("internet-gateways", "InternetGateways", z.object({
            InternetGatewayId: id, Tags: tags, Attachments: z.array(z.object({ VpcId: id })),
          })),
          describe("vpcs", "Vpcs", z.object({ VpcId: id, Tags: tags })),
          notFound(call("s3api", "get-bucket-tagging", "--bucket", bucket, "--expected-bucket-owner", account)),
        ]);

        const ownedVpcs = new Set(vpcs.filter(row => tagOf(row.Tags) === order.orderId).map(row => row.VpcId));
        const ownedDisks = new Set(volumes.filter(row => tagOf(row.Tags) === order.orderId).map(row => row.VolumeId));
        const ownedNics = new Set(nics.filter(row => tagOf(row.TagSet) === order.orderId).map(row => row.NetworkInterfaceId));
        for (const vm of servers.filter(row => row.State.Name !== "terminated")) {
          add("server", vm.InstanceId, tagOf(vm.Tags), 0, () => {
            if (vm.BlockDeviceMappings?.some(row => row.Ebs?.DeleteOnTermination && !ownedDisks.has(row.Ebs.VolumeId))) apiFailure();
            return call("ec2", "terminate-instances", "--instance-ids", vm.InstanceId);
          });
        }
        for (const row of volumes) add("disk", row.VolumeId, tagOf(row.Tags), 10,
          () => call("ec2", "delete-volume", "--volume-id", row.VolumeId), true);
        for (const row of eips) add("public_ip", row.AllocationId, tagOf(row.Tags), 10, async () => {
          if (row.AssociationId) {
            if (!row.NetworkInterfaceId || !ownedNics.has(row.NetworkInterfaceId)) apiFailure();
            await notFound(call("ec2", "disassociate-address", "--association-id", row.AssociationId));
          }
          await call("ec2", "release-address", "--allocation-id", row.AllocationId);
        });
        for (const row of nics) add("network", row.NetworkInterfaceId, tagOf(row.TagSet), 15,
          () => call("ec2", "delete-network-interface", "--network-interface-id", row.NetworkInterfaceId));
        for (const row of rules) add("firewall", row.SecurityGroupRuleId, tagOf(row.Tags), 10,
          () => call("ec2", row.IsEgress ? "revoke-security-group-egress" : "revoke-security-group-ingress",
            "--group-id", row.GroupId, "--security-group-rule-ids", row.SecurityGroupRuleId));
        for (const row of groups) add("firewall", row.GroupId, tagOf(row.Tags), 20,
          () => call("ec2", "delete-security-group", "--group-id", row.GroupId));
        for (const row of subnets) add("network", row.SubnetId, tagOf(row.Tags), 20,
          () => call("ec2", "delete-subnet", "--subnet-id", row.SubnetId));
        for (const row of tables) {
          // 本模块只采用 VPC 自带的主路由表，随 VPC 一起清理。
          add("network", row.RouteTableId, tagOf(row.Tags), 40, async () => {
            if (row.Associations.some(association => association.Main)) {
              if (!ownedVpcs.has(row.VpcId)) apiFailure();
              return;
            }
            await call("ec2", "delete-route-table", "--route-table-id", row.RouteTableId);
          });
        }
        for (const row of gateways) add("network", row.InternetGatewayId, tagOf(row.Tags), 30, async () => {
          for (const entry of row.Attachments) {
            if (!ownedVpcs.has(entry.VpcId)) apiFailure();
            await call("ec2", "detach-internet-gateway", "--vpc-id", entry.VpcId, "--internet-gateway-id", row.InternetGatewayId);
          }
          await call("ec2", "delete-internet-gateway", "--internet-gateway-id", row.InternetGatewayId);
        });
        for (const row of vpcs) add("network", row.VpcId, tagOf(row.Tags), 40, () => call("ec2", "delete-vpc", "--vpc-id", row.VpcId));
        if (bucketTags) {
          const entries = json(z.object({ TagSet: tags }), bucketTags).TagSet;
          add("bucket", bucket, tagOf(entries), 50, () => call("s3api", "delete-bucket", "--bucket", bucket, "--expected-bucket-owner", account));
        } else if (await notFound(call("s3api", "list-objects-v2", "--bucket", bucket, "--max-keys", "0", "--expected-bucket-owner", account))) {
          add("bucket", bucket, undefined, 50, async () => {});
        }

        return list;
      }

      return {
        accountId: account, environment, identity: caller.Arn.endsWith(":root") ? "root" : "temporary",
        permissions, location, quota, inventory,
        console: async (instanceId) => {
          const { Output } = json(z.object({ Output: z.string().optional() }),
            await call("ec2", "get-console-output", "--instance-id", instanceId, "--latest"));
          if (!Output) return "";
          return /^[A-Za-z0-9+/=\r\n]+$/u.test(Output) ? Buffer.from(Output, "base64").toString("utf8") : Output;
        },
      };
    },
  };
}
