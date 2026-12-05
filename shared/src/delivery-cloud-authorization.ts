import { z } from "zod";
import { aliyunPolicyActions, awsPolicyActions, azurePolicyActions, gcpPolicyActions, ORDER_TAG, tencentPolicyActions } from "./delivery-cloud-policy";
import { deliveryCloud, paddleTransactionId } from "./delivery-order";

const awsRoleArn = z.string().regex(/^arn:aws:iam::\d{12}:role\/[a-zA-Z\d+=,.@_/-]{1,256}$/u);
const aliyunRoleArn = z.string().regex(/^acs:ram::\d{16}:role\/[a-z0-9-]{1,64}$/u);
const tencentRoleArn = z.string().regex(/^qcs::cam::uin\/\d{5,20}:roleName\/ml-[a-z0-9]{26}$/u);
const projectId = z.string().regex(/^[a-z][a-z\d-]{4,28}[a-z\d]$/u);

export const cloudGrantSchemas = {
  aws: z.strictObject({ roleArn: awsRoleArn }),
  gcp: z.strictObject({ projectId }),
  azure: z.strictObject({ tenantId: z.uuid(), subscriptionId: z.uuid() }),
  aliyun: z.strictObject({ roleArn: aliyunRoleArn }),
  tencent: z.strictObject({ roleArn: tencentRoleArn, appId: z.string().regex(/^\d{5,16}$/u) }),
  hetzner: z.strictObject({
    apiToken: z.string().regex(/^[A-Za-z0-9]{64}$/u),
    s3AccessKey: z.string().regex(/^[A-Za-z0-9]{16,128}$/u),
    s3SecretKey: z.string().regex(/^[A-Za-z0-9/+_=-]{24,128}$/u),
  }),
} as const;

export const cloudAuthorizationConfig = z.strictObject({
  aws: z.strictObject({
    principal: awsRoleArn,
    templateUrl: z.url().refine(value => {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
    }),
  }).optional(),
  gcp: z.email().regex(/^[a-z\d-]+@[a-z\d-]+\.iam\.gserviceaccount\.com$/u).optional(),
  azure: z.uuid().optional(),
  aliyun: z.string().regex(/^acs:ram::\d{16}:(role|user)\/[a-z\d-]{1,64}$/u).optional(),
  tencent: z.string().regex(/^qcs::cam::uin\/\d{5,20}:uin\/\d{5,20}$/u).optional(),
  hetzner: z.literal(true).optional(),
});

export type CloudAuthorizationConfig = z.infer<typeof cloudAuthorizationConfig>;
type Cloud = z.infer<typeof deliveryCloud>;
export type CloudProvider = Cloud["provider"];
export type CloudGrant = {
  [P in CloudProvider]: { provider: P } & z.infer<(typeof cloudGrantSchemas)[P]>;
}[CloudProvider];

export function cloudOrderNames(orderId: string) {
  const suffix = paddleTransactionId.parse(orderId).slice(4);
  return {
    resource: "ml-" + suffix,
    azureStorage: "ml" + suffix.slice(-22),
    awsRole: "maplayer-" + orderId,
    externalId: "maplayer-delivery/" + orderId,
    gcpRole: "maplayer_" + suffix,
  };
}

type ProviderGuide = { name: string; comingSoon?: boolean; fields: { key: string; label: string; sensitive?: boolean }[] };
export const providerGuides: Record<CloudProvider, ProviderGuide> = {
  aws: { name: "AWS", fields: [{ key: "roleArn", label: "交付角色 ARN" }] },
  gcp: { name: "Google Cloud", fields: [{ key: "projectId", label: "交付专用项目 ID" }] },
  azure: {
    name: "Azure", fields: [{ key: "tenantId", label: "租户 ID" }, { key: "subscriptionId", label: "订阅 ID" }],
  },
  aliyun: { name: "阿里云", fields: [{ key: "roleArn", label: "交付 RAM 角色 ARN" }] },
  tencent: { name: "腾讯云", comingSoon: true, fields: [{ key: "roleArn", label: "交付 CAM 角色 ARN" }, { key: "appId", label: "腾讯云 APPID" }] },
  hetzner: { name: "Hetzner", comingSoon: true, fields: [
    { key: "apiToken", label: "项目 API token", sensitive: true },
    { key: "s3AccessKey", label: "Object Storage Access Key", sensitive: true },
    { key: "s3SecretKey", label: "Object Storage Secret Key", sensitive: true },
  ] },
};

export type CloudAuthorization = { steps: string[]; url?: string; script?: string };
const shell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const lines = (...commands: string[]) => ["set +x", "set -eu", ...commands].join("\n");

export function aliyunRolePolicy(orderId: string) {
  const { resource } = cloudOrderNames(orderId);
  return {
    Version: "1",
    Statement: [
      { Effect: "Allow", Action: aliyunPolicyActions.regional, Resource: "*" },
      { Effect: "Allow", Action: aliyunPolicyActions.bucket, Resource: "acs:oss:*:*:" + resource },
      { Effect: "Allow", Action: aliyunPolicyActions.role, Resource: [
        "acs:ram::*:role/" + resource, "acs:ram::*:policy/" + resource,
      ] },
    ],
  };
}

export function tencentRolePolicy(orderId: string, region: string, appId: string) {
  return {
    version: "2.0",
    statement: [
      { effect: "allow", action: tencentPolicyActions.infrastructure, resource: ["*"] },
      { effect: "allow", action: tencentPolicyActions.bucket,
        resource: [`qcs::cos:${region}:uid/${appId}:${cloudOrderNames(orderId).resource}/*`] },
    ],
  };
}

const cfSub = (name: string) => "$" + "{" + name + "}";

export function awsAuthorizationTemplate() {
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "MapLayer delivery role for one customer order",
    Parameters: {
      OrderId: { Type: "String", AllowedPattern: "txn_[a-z0-9]{26}" },
      ResourceName: { Type: "String", AllowedPattern: "ml-[a-z0-9]{26}" },
      TrustedPrincipal: { Type: "String", AllowedPattern: "arn:aws:iam::[0-9]{12}:role/[a-zA-Z0-9+=,.@_/-]+" },
    },
    Resources: {
      DeliveryRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: { "Fn::Sub": "maplayer-" + cfSub("OrderId") },
          MaxSessionDuration: 3600,
          Tags: [{ Key: ORDER_TAG, Value: { Ref: "OrderId" } }],
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [{
              Effect: "Allow", Principal: { AWS: { Ref: "TrustedPrincipal" } }, Action: "sts:AssumeRole",
              Condition: { StringEquals: { "sts:ExternalId": { "Fn::Sub": "maplayer-delivery/" + cfSub("OrderId") } } },
            }],
          },
          Policies: [{
            PolicyName: "maplayer-delivery",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                {
                  Effect: "Allow", Action: awsPolicyActions.regional, Resource: "*",
                  Condition: { StringEquals: { "aws:RequestedRegion": { Ref: "AWS::Region" } } },
                },
                {
                  Effect: "Allow", Action: awsPolicyActions.bucket,
                  Resource: { "Fn::Sub": "arn:aws:s3:::" + cfSub("ResourceName") + "-" + cfSub("AWS::AccountId") },
                  Condition: { StringEquals: { "aws:RequestedRegion": { Ref: "AWS::Region" } } },
                },
                {
                  Effect: "Allow", Action: awsPolicyActions.role,
                  Resource: { "Fn::Sub": "arn:aws:iam::" + cfSub("AWS::AccountId") + ":role/maplayer-" + cfSub("OrderId") },
                },
              ],
            },
          }],
        },
      },
    },
    Outputs: { DeliveryRoleArn: { Value: { "Fn::GetAtt": ["DeliveryRole", "Arn"] } } },
  };
}

export function cloudAuthorization(config: CloudAuthorizationConfig, orderId: string, input: Cloud, grant?: CloudGrant): CloudAuthorization | undefined {
  const cloud = deliveryCloud.parse(input);
  const name = cloudOrderNames(orderId);
  switch (cloud.provider) {
    case "aws": {
      if (!config.aws) return;
      const params = new URLSearchParams({
        templateURL: config.aws.templateUrl, stackName: name.resource,
        param_OrderId: orderId, param_ResourceName: name.resource, param_TrustedPrincipal: config.aws.principal,
      });
      return {
        url: "https://console.aws.amazon.com/cloudformation/home?region=" + cloud.region + "#/stacks/create/review?" + params,
        steps: ["在目标账户打开 CloudFormation 快速创建链接，并确认创建带名称的 IAM 角色。", "复制堆栈输出 DeliveryRoleArn。角色会话有效期最多一小时。"],
      };
    }
    case "gcp": {
      if (!config.gcp) return;
      const project = grant?.provider === "gcp" ? projectId.parse(grant.projectId) : undefined;
      const steps = ["填写本单专用且已启用结算的 Google Cloud 项目。", "在该项目的 Cloud Shell 运行脚本，授予临时服务账号模拟权限。"];
      if (!project) return { steps };
      const account = name.resource + "@" + project + ".iam.gserviceaccount.com";
      return {
        steps,
        script: lines(
          "gcloud services enable compute.googleapis.com storage.googleapis.com iamcredentials.googleapis.com --project=" + shell(project),
          "gcloud iam roles create " + name.gcpRole + " --project=" + shell(project)
            + " --title='MapLayer delivery' --permissions=" + shell(gcpPolicyActions.join(",")) + " --stage=GA",
          "gcloud iam service-accounts create " + name.resource + " --project=" + shell(project),
          "gcloud projects add-iam-policy-binding " + shell(project) + " --member=" + shell("serviceAccount:" + account) + " --role=" + shell("projects/" + project + "/roles/" + name.gcpRole),
          "gcloud iam service-accounts add-iam-policy-binding " + shell(account) + " --project=" + shell(project)
            + " --member=" + shell("serviceAccount:" + config.gcp) + " --role=roles/iam.serviceAccountTokenCreator",
        ),
      };
    }
    case "azure": {
      if (!config.azure) return;
      const steps = ["填写目标 Entra 租户和 Azure 订阅 ID。", "在 Azure Cloud Shell 运行脚本，为 MapLayer 多租户应用授予本单资源组权限及订阅级配额读取权限。"];
      if (grant?.provider !== "azure") return { steps };
      const { tenantId, subscriptionId } = cloudGrantSchemas.azure.parse({ tenantId: grant.tenantId, subscriptionId: grant.subscriptionId });
      const subscription = "/subscriptions/" + subscriptionId;
      const group = subscription + "/resourceGroups/" + name.resource;
      return {
        steps,
        script: lines(
          "az account set --subscription " + subscriptionId,
          "test \"$(az account show --query tenantId -o tsv)\" = " + tenantId,
          "test \"$(az group exists --name " + name.resource + ")\" = false",
          "az group create --name " + name.resource + " --location " + cloud.region + " --tags " + shell(ORDER_TAG + "=" + orderId),
          "az ad sp create --id " + config.azure + " --output none",
          "APP_OBJECT=$(az ad sp show --id " + config.azure + " --query id -o tsv)",
          ...(["group", "subscription"] as const).flatMap(level => {
            const role = name.resource + "-" + level;
            const definition = { Name: role, Actions: azurePolicyActions[level], NotActions: [], DataActions: [], NotDataActions: [], AssignableScopes: [subscription] };
            return [
              "az role definition create --role-definition " + shell(JSON.stringify(definition)) + " --output none",
              "az role assignment create --assignee-object-id \"$APP_OBJECT\" --assignee-principal-type ServicePrincipal --role "
                + role + " --scope " + (level === "group" ? group : subscription) + " --output none",
            ];
          }),
        ),
      };
    }
    case "aliyun": {
      if (!config.aliyun) return;
      const trust = { Version: "1", Statement: [{
        Effect: "Allow", Action: "sts:AssumeRole", Principal: { RAM: [config.aliyun] },
        Condition: { StringEquals: { "sts:ExternalId": name.externalId } },
      }] };
      return {
        steps: ["使用目标账户管理员的阿里云 CLI 创建本单 RAM 角色和专用策略。", "复制 CreateRole 返回的 Role.Arn。"],
        script: lines(
          "aliyun ram CreateRole --RoleName " + name.resource + " --MaxSessionDuration 3600 --AssumeRolePolicyDocument " + shell(JSON.stringify(trust)),
          "aliyun ram CreatePolicy --PolicyName " + name.resource + " --PolicyDocument " + shell(JSON.stringify(aliyunRolePolicy(orderId))),
          "aliyun ram AttachPolicyToRole --PolicyName " + name.resource + " --PolicyType Custom --RoleName " + name.resource,
        ),
      };
    }
    case "tencent": {
      if (!config.tencent) return;
      return {
        steps: [
          `在 CAM 创建名为 ${name.resource} 的订单角色，将信任范围设为子用户 ${config.tencent}，并启用外部 ID ${name.externalId}。`,
          `填写 qcs::cam::uin/<主账号 UIN>:roleName/${name.resource} 和账号 APPID，将下方策略保存为同名自定义策略并绑定到角色。`,
          "若首次使用云盘加密，请在目标地域先启用云硬盘访问 KMS 的服务角色。只提交角色 ARN 和 APPID。",
        ],
        script: grant?.provider === "tencent" ? JSON.stringify(tencentRolePolicy(orderId, cloud.region, grant.appId), null, 2) : undefined,
      };
    }
    case "hetzner":
      if (!config.hetzner) return;
      return { steps: [
        `创建一个名为 ${name.resource} 的空项目，在 Security → API Tokens 生成只用于本单的 Read & Write token。Hetzner 的 token 权限覆盖整个项目，无法限制到单个资源或操作。`,
        "在同一项目的 Object Storage → S3 credentials 创建本单专用 S3 凭证。交付收尾或回滚完成后，在控制台撤销两种凭证。",
      ] };
  }
}

export function cloudRevocationCommand(config: CloudAuthorizationConfig, orderId: string, cloud: Cloud, grant: CloudGrant): string {
  const name = cloudOrderNames(orderId);
  switch (grant.provider) {
    case "aws":
      return lines("aws cloudformation delete-stack --region " + shell(cloud.region) + " --stack-name " + name.resource,
        "aws cloudformation wait stack-delete-complete --region " + shell(cloud.region) + " --stack-name " + name.resource);
    case "gcp": {
      const project = projectId.parse(grant.projectId);
      const account = name.resource + "@" + project + ".iam.gserviceaccount.com";
      return lines(
        "gcloud iam service-accounts disable " + account + " --project=" + project + " --quiet",
        "gcloud projects remove-iam-policy-binding " + project + " --member=" + shell("serviceAccount:" + account)
          + " --role=projects/" + project + "/roles/" + name.gcpRole + " --quiet",
        "gcloud iam service-accounts delete " + account + " --project=" + project + " --quiet",
        "gcloud iam roles delete " + name.gcpRole + " --project=" + project + " --quiet",
      );
    }
    case "azure": {
      const app = z.uuid().parse(config.azure);
      const scope = "/subscriptions/" + z.uuid().parse(grant.subscriptionId);
      return lines(
        "az account set --subscription " + grant.subscriptionId,
        "APP_OBJECT=$(az ad sp show --id " + app + " --query id -o tsv)",
        ...(["group", "subscription"] as const).flatMap(level => {
          const role = name.resource + "-" + level;
          return [
            "az role assignment delete --assignee \"$APP_OBJECT\" --role " + role
              + " --scope " + (level === "group" ? scope + "/resourceGroups/" + name.resource : scope),
            "az role definition delete --name " + role,
          ];
        }),
      );
    }
    case "aliyun":
      return lines(
        "aliyun ram DetachPolicyFromRole --PolicyName " + name.resource + " --PolicyType Custom --RoleName " + name.resource,
        "aliyun ram DeleteRole --RoleName " + name.resource,
        "aliyun ram DeletePolicy --PolicyName " + name.resource,
      );
    case "tencent":
      return `在 CAM 解除角色 ${name.resource} 的策略绑定并删除该角色与同名交付策略。核对 AssumeRole 不再成功，已签发的临时会话最多保留一小时。`;
    case "hetzner":
      return `在 ${name.resource} 对应的订单专用项目中，从 Security → API Tokens 删除交付 token，再从 Object Storage → S3 credentials 删除交付用的 S3 凭证。`;
  }
}
