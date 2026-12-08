import { cloudOrderNames } from "@surreal-ck/shared/delivery-cloud-authorization";
import { ORDER_TAG } from "@surreal-ck/shared/delivery-cloud-policy";
import type { DeliveryCloudGuide } from "./delivery.zh";

const providerNames = {
  aws: "AWS", gcp: "Google Cloud", azure: "Azure", aliyun: "Alibaba Cloud", tencent: "Tencent Cloud",
  hetzner: "Hetzner", huawei: "Huawei Cloud", digitalocean: "DigitalOcean", oci: "Oracle Cloud", volcengine: "Volcengine",
};

const regionLabels: Record<string, string> = {
  "us-east-1": "US East", "eu-central-1": "Frankfurt", "ap-east-1": "Hong Kong",
  "us-central1": "US Central", "europe-west3": "Frankfurt", "asia-east2": "Hong Kong",
  eastus: "US East", germanywestcentral: "Frankfurt", eastasia: "Hong Kong",
  "cn-hangzhou": "Hangzhou", "cn-hongkong": "Hong Kong", "ap-guangzhou": "Guangzhou", "ap-hongkong": "Hong Kong",
  fsn1: "Falkenstein", nbg1: "Nuremberg", "cn-north-4": "Beijing 4", "ap-southeast-1": "Hong Kong",
  nyc3: "New York", fra1: "Frankfurt", "us-ashburn-1": "Ashburn", "eu-frankfurt-1": "Frankfurt",
  "ap-singapore-1": "Singapore", "cn-beijing": "Beijing",
};

const fieldLabels: Record<keyof typeof providerNames, Record<string, string>> = {
  aws: { roleArn: "Delivery role ARN" },
  gcp: { projectId: "Project ID for this order" },
  azure: { tenantId: "Tenant ID", subscriptionId: "Subscription ID" },
  aliyun: { roleArn: "Delivery RAM role ARN" },
  tencent: { roleArn: "Delivery CAM role ARN", appId: "Tencent Cloud APPID" },
  hetzner: { apiToken: "Project API token", s3AccessKey: "Object Storage Access Key", s3SecretKey: "Object Storage Secret Key" },
  huawei: { agencyUrn: "IAM trust agency URN", projectId: "Project ID in the selected region" },
  digitalocean: {
    apiToken: "Custom-scope API token", tokenScopes: "Token scopes shown in the console (separated by commas or spaces)",
    spacesAccessKey: "Spaces Access Key", spacesSecretKey: "Spaces Secret Key",
  },
  oci: {
    tenancyId: "Tenancy OCID", homeRegion: "Tenancy home region ID", compartmentId: "Compartment OCID for this order",
    groupId: "IAM group OCID for this order", userId: "IAM user OCID for this order",
    privateKey: "API signing private key for this order (single-line Base64 of PKCS#8 DER)",
  },
  volcengine: { roleTrn: "IAM role TRN for this order" },
};

export const deliveryGuideEn: DeliveryCloudGuide = {
  providerName: provider => providerNames[provider],
  regionName: (id, original) => regionLabels[id] ?? original,
  fieldName: (provider, key, original) => fieldLabels[provider][key] ?? original,
  steps(provider, orderId, config) {
    const { resource, externalId } = cloudOrderNames(orderId);
    const steps = {
      aws: ["Open the CloudFormation quick-create link in the target account and confirm creation of the named IAM role.",
        "Copy DeliveryRoleArn from the stack outputs. Role sessions last up to one hour."],
      gcp: ["Enter a billing-enabled Google Cloud project dedicated to this order.",
        "Run the script in Cloud Shell for that project to grant temporary service account impersonation."],
      azure: ["Enter the target Entra tenant and Azure subscription IDs.",
        "Run the script in Azure Cloud Shell to grant the MapLayer multitenant app access to this order’s resource group and permission to read subscription quotas."],
      aliyun: ["Use the target account administrator’s Alibaba Cloud CLI to create the RAM role and dedicated policy for this order.",
        "Copy Role.Arn from the CreateRole response."],
      tencent: [`Create the CAM role ${resource} for this order. Set the trusted sub-user to ${config.tencent ?? ""} and enable external ID ${externalId}.`,
        `Enter qcs::cam::uin/<primary account UIN>:roleName/${resource} and the account APPID. Save the policy below as a custom policy with the same name and attach it to the role.`,
        "For first-time disk encryption, enable the separate Cloud Block Storage service role for KMS access in the target region. Submit only this order's CAM role ARN and APPID."],
      hetzner: [`Create an empty project called ${resource} and generate a Read & Write token for this order under Security → API Tokens. The token covers the entire project.`,
        "Create S3 credentials for this order under Object Storage → S3 credentials in the same project. Revoke both credentials after delivery or rollback."],
      huawei: [`Create the trust agency ${resource} for this order in the new IAM console. Apply the trust policy below.`,
        "Save the identity policy below separately and bind it to the agency for this order. Enter the agency URN and the project ID for the target region."],
      digitalocean: [`Create a short-lived Personal Access Token named ${resource} in the dedicated delivery team. Select the Custom Scopes below and copy the actual scopes shown in the console.`,
        "Create a separate Spaces Full Access key with the same name in the same team. Creating a bucket requires team-level permissions. Use a delivery team without other Spaces.",
        "Verify that the selected region has a default VPC. Keep that default VPC so the network created for this order can be removed during rollback."],
      oci: [`Create an empty compartment named ${resource} under the root compartment. Add the free-form tag ${ORDER_TAG}=${orderId}.`,
        "Create an IAM user and group with the same name in the default identity domain. Add the user only to this order’s group. Enter the group and compartment OCIDs, then create a policy of the same name at the tenancy root and enter the statements below.",
        "Create a dedicated RSA API signing key for the user and register its public key. Convert this order’s private key to single-line Base64 of PKCS#8 DER and enter it in the encrypted form."],
      volcengine: [`Create the IAM role ${resource} for this order and authorize the company’s IAM sub-user using the trust policy below.`,
        "Save the second policy below as a custom policy with the same name and attach it to the role. Enter the role TRN. Delivery requests a one-hour STS session for each stage."],
    };
    return steps[provider];
  },
  revocation(provider, orderId, original) {
    const { resource } = cloudOrderNames(orderId);
    const instructions: Partial<Record<keyof typeof providerNames, string>> = {
      tencent: `In CAM, detach the policy from ${resource}, then delete the role and the delivery policy of the same name. Verify that AssumeRole fails. Existing temporary sessions expire within one hour.`,
      hetzner: `In the project dedicated to ${resource}, delete the delivery token under Security → API Tokens and the S3 credentials under Object Storage → S3 credentials.`,
      huawei: `In Huawei Cloud IAM, detach and delete the trust agency ${resource} and this order’s custom identity policy. Verify that AssumeAgency fails. Existing sessions expire within one hour.`,
      digitalocean: `In the delivery team, delete the Personal Access Token ${resource} under API → Tokens and the delivery key of the same name under Spaces → Access Keys.`,
      oci: `In the OCI console, delete the API signing key for ${resource}, then remove the IAM user, group, and delivery policy for this order. Keep the compartment for the customer.`,
      volcengine: `In IAM, detach and delete the role ${resource} and the delivery policy for this order. Verify that AssumeRole fails. Existing sessions expire within one hour.`,
    };
    return instructions[provider] ?? original;
  },
};
