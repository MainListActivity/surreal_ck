import { z } from "zod";
import {
  aliyunPolicyActions, awsPolicyActions, azurePolicyActions, digitalOceanScopes, gcpPolicyActions,
  huaweiPolicyActions, ociPolicyAccess, ORDER_TAG, tencentPolicyActions, volcenginePolicyActions,
} from "./delivery-cloud-policy";
import { deliveryCloud, paddleTransactionId } from "./delivery-order";

const awsRoleArn = z.string().regex(/^arn:aws:iam::\d{12}:role\/[a-zA-Z\d+=,.@_/-]{1,256}$/u);
const aliyunRoleArn = z.string().regex(/^acs:ram::\d{16}:role\/[a-z0-9-]{1,64}$/u);
const tencentRoleArn = z.string().regex(/^qcs::cam::uin\/\d{5,20}:roleName\/ml-[a-z0-9]{26}$/u);
const huaweiAgencyUrn = z.string().regex(/^iam::[a-f0-9]{32}:agency:ml-[a-z0-9]{26}$/u);
const volcengineRoleTrn = z.string().regex(/^trn:iam::\d{5,20}:role\/ml-[a-z0-9]{26}$/u);
const projectId = z.string().regex(/^[a-z][a-z\d-]{4,28}[a-z\d]$/u);
const ociIamId = (kind: "tenancy" | "user" | "compartment" | "group") =>
  z.string().max(255).regex(new RegExp("^ocid1\\." + kind + "\\.oc1\\.\\.[a-z\\d]+$", "u"));
const ociPolicyScope = z.object({ groupId: ociIamId("group"), compartmentId: ociIamId("compartment") });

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
  huawei: z.strictObject({ agencyUrn: huaweiAgencyUrn, projectId: z.string().regex(/^[a-f0-9]{32}$/u) }),
  digitalocean: z.strictObject({
    apiToken: z.string().regex(/^dop_v1_[a-f0-9]{64}$/u),
    tokenScopes: z.string().trim().min(1).max(4096).regex(/^[a-zA-Z\d:_* ,\r\n\t-]+$/u),
    spacesAccessKey: z.string().regex(/^[A-Za-z\d]{12,128}$/u),
    spacesSecretKey: z.string().regex(/^[A-Za-z\d/+_=-]{20,128}$/u),
  }),
  oci: z.strictObject({
    ...ociPolicyScope.shape,
    tenancyId: ociIamId("tenancy"),
    userId: ociIamId("user"),
    homeRegion: z.string().regex(/^[a-z]{2}-[a-z]+-\d{1,2}$/u),
    privateKey: z.string().min(512).max(8192).regex(/^[A-Za-z\d+/]+={0,2}$/u),
  }),
  volcengine: z.strictObject({ roleTrn: volcengineRoleTrn }),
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
  huawei: z.string().regex(/^iam::[a-f0-9]{32}:user:[a-zA-Z\d_.@-]{1,64}$/u).optional(),
  digitalocean: z.literal(true).optional(),
  oci: z.literal(true).optional(),
  volcengine: z.string().regex(/^trn:iam::\d{5,20}:user\/[a-zA-Z\d_.@-]{1,64}$/u).optional(),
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
  huawei: { name: "华为云", comingSoon: true, fields: [{ key: "agencyUrn", label: "IAM 信任委托 URN" },
    { key: "projectId", label: "所选地域的项目 ID" }] },
  digitalocean: { name: "DigitalOcean", comingSoon: true, fields: [
    { key: "apiToken", label: "自定义作用域 API token", sensitive: true },
    { key: "tokenScopes", label: "控制台中显示的 token 作用域（逗号或空格分隔）" },
    { key: "spacesAccessKey", label: "Spaces Access Key", sensitive: true },
    { key: "spacesSecretKey", label: "Spaces Secret Key", sensitive: true },
  ] },
  oci: { name: "Oracle Cloud", comingSoon: true, fields: [
    { key: "tenancyId", label: "租户 OCID" }, { key: "homeRegion", label: "租户主地域标识" },
    { key: "compartmentId", label: "订单专用 compartment OCID" },
    { key: "groupId", label: "订单专用 IAM 组 OCID" }, { key: "userId", label: "订单专用 IAM 用户 OCID" },
    { key: "privateKey", label: "本单 API 签名私钥（PKCS#8 DER 的单行 Base64）", sensitive: true },
  ] },
  volcengine: { name: "火山引擎", comingSoon: true, fields: [{ key: "roleTrn", label: "订单 IAM 角色 TRN" }] },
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

export function huaweiAgencyPolicy(orderId: string, region: string) {
  return {
    Version: "5.0",
    Statement: [
      { Effect: "Allow", Action: huaweiPolicyActions.regional, Resource: ["*"],
        Condition: { StringEquals: { "g:RequestedRegion": region } } },
      { Effect: "Allow", Action: huaweiPolicyActions.global, Resource: ["*"] },
      { Effect: "Allow", Action: huaweiPolicyActions.bucket, Resource: ["obs:*:*:bucket:" + cloudOrderNames(orderId).resource] },
    ],
  };
}

export function ociOrderPolicy(groupId: string, compartmentId: string) {
  const scope = ociPolicyScope.parse({ groupId, compartmentId });
  const prefix = "Allow group id " + scope.groupId + " to ";
  return [
    ...ociPolicyAccess.tenancy.map(access => prefix + access + " in tenancy"),
    ...ociPolicyAccess.compartment.map(access => prefix + access + " in compartment id " + scope.compartmentId),
  ];
}

export function volcengineRolePolicy(orderId: string, region: string) {
  const regional = { StringEquals: { "volc:RequestedRegion": [region] } };
  return {
    Statement: [
      { Effect: "Allow", Action: volcenginePolicyActions.regional,
        Resource: ["*"], Condition: regional },
      { Effect: "Allow", Action: volcenginePolicyActions.global, Resource: ["*"] },
      { Effect: "Allow", Action: volcenginePolicyActions.bucket, Resource: ["trn:tos:::" + cloudOrderNames(orderId).resource], Condition: regional },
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

type AuthorizationFields = Exclude<CloudGrant, { provider: "oci" }> | ({ provider: "oci" } & z.infer<typeof ociPolicyScope>);

export function cloudAuthorization(config: CloudAuthorizationConfig, orderId: string, input: Cloud, grant?: AuthorizationFields): CloudAuthorization | undefined {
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
    case "huawei": {
      if (!config.huawei) return;
      const trust = {
        Version: "5.0",
        Statement: [{
          Effect: "Allow", Action: ["sts:agencies:assume"], Principal: { IAM: [config.huawei] },
          Condition: { StringEquals: { "sts:ExternalId": name.externalId } },
        }],
      };
      return {
        steps: [
          `在新版 IAM 创建名为 ${name.resource} 的订单信任委托，按下方信任策略授权。`,
          "将下方身份策略单独保存并绑定到本单委托，填写委托 URN 和目标地域的项目 ID。",
        ],
        script: [JSON.stringify(trust, null, 2), JSON.stringify(huaweiAgencyPolicy(orderId, cloud.region), null, 2)].join("\n\n"),
      };
    }
    case "digitalocean":
      if (!config.digitalocean) return;
      return {
        steps: [
          `在交付专用团队创建名为 ${name.resource} 的短期 Personal Access Token，仅勾选下列 Custom Scopes，再从控制台复制实际作用域。`,
          `在同一团队创建同名的独立 Spaces Full Access 密钥。新建桶需要团队级权限，请使用没有其他 Space 的交付专用团队。`,
          "确认所选地域已有默认 VPC。新建订单网络需要保留该默认 VPC，才能在回滚时删除本单网络。",
        ],
        script: digitalOceanScopes.join("\n"),
      };
    case "oci": {
      if (!config.oci) return;
      return {
        steps: [
          "在根 compartment 下创建空的订单 compartment " + name.resource + "，添加自由格式标签 " + ORDER_TAG + "=" + orderId + "。",
          "在默认身份域新建同名 IAM 用户及组，仅将用户加入本单组。填写组和 compartment 的 OCID，再到租户根目录创建同名策略，逐行录入下方语句。",
          "为本单用户创建独立的 RSA API 签名密钥并登记公钥。仅将本单私钥转换成 PKCS#8 DER 的单行 Base64 后填入加密表单。",
        ],
        script: grant?.provider === "oci" ? ociOrderPolicy(grant.groupId, grant.compartmentId).join("\n") : undefined,
      };
    }
    case "volcengine": {
      if (!config.volcengine) return;
      const trust = { Statement: [{
        Effect: "Allow", Action: ["sts:AssumeRole"], Principal: { IAM: [config.volcengine] },
      }] };
      return {
        steps: [
          "在 IAM 创建名为 " + name.resource + " 的订单角色，按下方信任策略授权给公司 IAM 子用户。",
          "将第二段权限策略保存为同名自定义策略并绑定给角色，填写订单角色 TRN。交付器按阶段申请一小时的 STS 会话。",
        ],
        script: [trust, volcengineRolePolicy(orderId, cloud.region)].map(policy => JSON.stringify(policy, null, 2)).join("\n\n"),
      };
    }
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
    case "huawei":
      return `在华为云 IAM 解绑并删除信任委托 ${name.resource} 与本单自定义身份策略，核对 AssumeAgency 已失效。已签发的会话最长一小时到期。`;
    case "digitalocean":
      return `在交付团队的 API → Tokens 删除 ${name.resource} 的 Personal Access Token，再到 Spaces → Access Keys 删除本单的同名交付密钥。`;
    case "oci":
      return "在 OCI 控制台删除用户 " + name.resource + " 的本单 API 签名密钥，再移除本单 IAM 用户、组和交付策略。订单 compartment 保留给客户使用。";
    case "volcengine":
      return "在 IAM 解绑并删除本单角色 " + name.resource + " 和交付策略，核对 AssumeRole 已失效。已签发的会话最长一小时到期。";
  }
}
