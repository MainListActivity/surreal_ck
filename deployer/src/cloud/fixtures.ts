import { cloudOrderNames, type CloudAuthorizationConfig, type CloudGrant } from "@surreal-ck/shared/delivery-cloud-authorization";
import { digitalOceanScopes } from "@surreal-ck/shared/delivery-cloud-policy";
import type { DeliveryLease } from "@surreal-ck/shared/delivery-order";
import type { CloudProvisioner, ProvisionedCloud } from "./tofu";
import type { CloudSession, InventoryItem } from "./types";

export const orderId = "txn_000000000000000000000000ab";
export const otherOrder = "txn_000000000000000000000000ac";
export const orderNames = cloudOrderNames(orderId);
export const customerAccount = "111122223333";
export const aliAccount = "1111222233334444";
export const huaweiCompany = "1".repeat(32);
export const huaweiAccount = "2".repeat(32);
export const huaweiProject = "3".repeat(32);
export const orderToken = "00000000-0000-4000-8000-000000000001";
export const leaseToken = "00000000-0000-4000-8000-000000000002";
export const tenant = "00000000-0000-4000-8000-000000000003";
export const subscription = "00000000-0000-4000-8000-000000000004";

export const authorization: CloudAuthorizationConfig = {
  aws: { principal: "arn:aws:iam::111111111111:role/fixture", templateUrl: "https://delivery.example.test/aws-template.json" },
  gcp: "fixture@maplayer-fixture.iam.gserviceaccount.com",
  azure: "00000000-0000-4000-8000-000000000005",
  aliyun: "acs:ram::1111111111111111:user/fixture",
  tencent: "qcs::cam::uin/111111111111:uin/111111111112",
  hetzner: true,
  huawei: "iam::" + huaweiCompany + ":user:fixture",
  digitalocean: true,
  oci: true,
  volcengine: "trn:iam::1111111111:user/fixture",
};
export const grants = {
  aws: { provider: "aws", roleArn: "arn:aws:iam::" + customerAccount + ":role/" + orderNames.awsRole },
  gcp: { provider: "gcp", projectId: "customer-fixture" },
  azure: { provider: "azure", tenantId: tenant, subscriptionId: subscription },
  aliyun: { provider: "aliyun", roleArn: "acs:ram::" + aliAccount + ":role/" + orderNames.resource },
  tencent: { provider: "tencent", roleArn: "qcs::cam::uin/" + customerAccount + ":roleName/" + orderNames.resource, appId: "1234567890" },
  hetzner: { provider: "hetzner", apiToken: "FakeHetznerToken".repeat(4), s3AccessKey: "FakeS3AccessKeyOnly",
    s3SecretKey: "FakeS3SecretOnlyForOfflineTests" },
  huawei: { provider: "huawei", agencyUrn: "iam::" + huaweiAccount + ":agency:" + orderNames.resource, projectId: huaweiProject },
  digitalocean: { provider: "digitalocean", apiToken: "dop_v1_" + "1a".repeat(32), tokenScopes: digitalOceanScopes.join(", "),
    spacesAccessKey: "FAKEDIGITALOCEANSPACEKEY", spacesSecretKey: "FakeDigitalOceanSpacesSecret" },
  oci: { provider: "oci", tenancyId: "ocid1.tenancy.oc1..fixture", userId: "ocid1.user.oc1..fixture",
    compartmentId: "ocid1.compartment.oc1..fixture", groupId: "ocid1.group.oc1..fixture", homeRegion: "us-ashburn-1",
    privateKey: "FakeOciCredential".repeat(40) },
  volcengine: { provider: "volcengine", roleTrn: "trn:iam::" + customerAccount + ":role/" + orderNames.resource },
} satisfies { [P in CloudGrant["provider"]]: Extract<CloudGrant, { provider: P }> };

export const clouds = {
  aws: { provider: "aws", region: "us-east-1", size: "S" },
  gcp: { provider: "gcp", region: "us-central1", size: "S" },
  azure: { provider: "azure", region: "eastus", size: "S" },
  aliyun: { provider: "aliyun", region: "cn-hongkong", size: "S" },
  tencent: { provider: "tencent", region: "ap-hongkong", size: "S" },
  hetzner: { provider: "hetzner", region: "fsn1", size: "S" },
  huawei: { provider: "huawei", region: "ap-southeast-1", size: "S" },
  digitalocean: { provider: "digitalocean", region: "nyc3", size: "S" },
  oci: { provider: "oci", region: "us-ashburn-1", size: "S", architecture: "arm64" },
  volcengine: { provider: "volcengine", region: "cn-hongkong", size: "S" },
} satisfies Record<CloudGrant["provider"], DeliveryLease["cloud"]>;

export const output: ProvisionedCloud = {
  public_ip: "203.0.113.11", ssh_user: "ubuntu", instance_id: "server-fixture",
  resource_ids: [{ kind: "server", id: "server-fixture" }, { kind: "disk", id: "disk-fixture" }],
  bucket: { endpoint: "https://backup.example.test", name: "bucket-fixture", access: "s3" },
};

type ApplyInput = Parameters<CloudProvisioner["apply"]>[0];

export function fakeCloud(cloud: DeliveryLease["cloud"], id: string, options: {
  includeForeignInventory?: boolean;
  onApply?: (input: ApplyInput) => void;
  onCloseSsh?: () => void;
} = {}) {
  const events: string[] = [];
  const inventory = new Map<string, InventoryItem>();
  let sshOpen = false;
  const insert = (resource: string, kind: InventoryItem["kind"], rank: number, tag = id) => inventory.set(resource, {
    id: resource, kind, rank, orderTag: tag, remove: async () => {
      events.push("remove:" + resource);
      inventory.delete(resource);
      if (resource === output.instance_id) sshOpen = false;
    },
  });
  const session: CloudSession = {
    accountId: "fixture", environment: {}, identity: "temporary",
    permissions: async () => { events.push("permissions"); return { missing: [], excess: false }; },
    location: async () => { events.push("location"); return { zone: cloud.region + "-a", image: "image-fixture" }; },
    quota: async () => { events.push("quota"); return cloud.provider === "hetzner" ? undefined : { vcpu: 32, ipv4: 1 }; },
    inventory: async known => {
      events.push("inventory");
      return [...inventory.values()].filter(item => options.includeForeignInventory || item.orderTag === id
        || known?.some(resource => resource.id === item.id));
    },
    console: async () => "",
  };
  const adapter = { open: async () => session };
  return {
    events, inventory, insert, session,
    get sshOpen() { return sshOpen; },
    adapters: { aws: adapter, gcp: adapter, azure: adapter, aliyun: adapter, tencent: adapter, hetzner: adapter,
      huawei: adapter, digitalocean: adapter, oci: adapter, volcengine: adapter },
    provisioner: {
      digest: async () => "a".repeat(64),
      apply: async (input: ApplyInput) => {
        events.push("apply");
        for (const [index, item] of output.resource_ids.entries()) insert(item.id, item.kind, (index + 1) * 10);
        sshOpen = true;
        options.onApply?.(input);
        return output;
      },
      closeSsh: async () => {
        options.onCloseSsh?.();
        events.push("close-22");
        sshOpen = false;
      },
    },
  };
}
