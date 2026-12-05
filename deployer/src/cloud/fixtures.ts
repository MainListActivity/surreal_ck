import { cloudOrderNames, type CloudAuthorizationConfig, type CloudGrant } from "@surreal-ck/shared/delivery-cloud-authorization";
import type { DeliveryLease } from "@surreal-ck/shared/delivery-order";
import type { ProvisionedCloud } from "./tofu";

export const orderId = "txn_000000000000000000000000ab";
export const otherOrder = "txn_000000000000000000000000ac";
export const orderNames = cloudOrderNames(orderId);
export const customerAccount = "111122223333";
export const aliAccount = "1111222233334444";
export const orderToken = "00000000-0000-4000-8000-000000000001";
export const leaseToken = "00000000-0000-4000-8000-000000000002";
export const tenant = "00000000-0000-4000-8000-000000000003";
export const subscription = "00000000-0000-4000-8000-000000000004";

export const authorization: CloudAuthorizationConfig = {
  aws: { principal: "arn:aws:iam::111111111111:role/fixture", templateUrl: "https://delivery.example.test/aws-template.json" },
  gcp: "fixture@maplayer-fixture.iam.gserviceaccount.com",
  azure: "00000000-0000-4000-8000-000000000005",
  aliyun: "acs:ram::1111111111111111:user/fixture",
};
export const grants = {
  aws: { provider: "aws", roleArn: "arn:aws:iam::" + customerAccount + ":role/" + orderNames.awsRole },
  gcp: { provider: "gcp", projectId: "customer-fixture" },
  azure: { provider: "azure", tenantId: tenant, subscriptionId: subscription },
  aliyun: { provider: "aliyun", roleArn: "acs:ram::" + aliAccount + ":role/" + orderNames.resource },
} satisfies { [P in CloudGrant["provider"]]: Extract<CloudGrant, { provider: P }> };

export const clouds = {
  aws: { provider: "aws", region: "us-east-1", size: "S" },
  gcp: { provider: "gcp", region: "us-central1", size: "S" },
  azure: { provider: "azure", region: "eastus", size: "S" },
  aliyun: { provider: "aliyun", region: "cn-hongkong", size: "S" },
} satisfies Record<CloudGrant["provider"], DeliveryLease["cloud"]>;

export const output: ProvisionedCloud = {
  public_ip: "203.0.113.11", ssh_user: "ubuntu", instance_id: "server-fixture",
  resource_ids: [{ kind: "server", id: "server-fixture" }, { kind: "disk", id: "disk-fixture" }],
  bucket: { endpoint: "https://backup.example.test", name: "bucket-fixture", access: "s3" },
};
