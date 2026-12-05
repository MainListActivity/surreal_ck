import type { CloudGrant, CloudProvider } from "@surreal-ck/shared/delivery-cloud-authorization";
import {
  type DeliveryLease, type DeliveryOrderView, type DeliveryPlan, deliveryResource,
} from "@surreal-ck/shared/delivery-order";
import type { z } from "zod";

export type Cloud = DeliveryLease["cloud"];
export type CloudResource = z.infer<typeof deliveryResource>;
export type OrderCloud = Pick<DeliveryLease, "orderId" | "cloud" | "plan">;
export type InstanceLocation = { zone: string; image: string };
export type Quota = { vcpu: number; ipv4: number };
export type Permissions = NonNullable<DeliveryOrderView["permissions"]>;
export type Env = Record<string, string>;
export type Inbound = DeliveryPlan["inbound"];

export type InventoryItem = CloudResource & {
  orderTag: string | undefined;
  rank: number;
  // 随父资源创建/删除的子资源没有独立的 OpenTofu 状态地址。
  implicit?: boolean;
  remove: () => Promise<void>;
};

export type CloudSession = {
  accountId: string;
  environment: Env;
  identity: "root" | "temporary";
  permissions: () => Promise<Permissions>;
  location: (type: string) => Promise<InstanceLocation | undefined>;
  quota: (type: string, location: InstanceLocation) => Promise<Quota | undefined>;
  // 返回本单标签匹配的资源，以及仍存在但标签已改变的已知资源。
  inventory: (known?: readonly CloudResource[]) => Promise<InventoryItem[]>;
  confirmSshClosed?: (firewallId: string) => Promise<void>;
  console?: (instanceId: string) => Promise<string>;
};

export type CloudAdapter<P extends CloudProvider> = {
  open: (order: OrderCloud, grant: Extract<CloudGrant, { provider: P }>, signal: AbortSignal) => Promise<CloudSession>;
};
export type CloudAdapters = { [P in CloudProvider]?: CloudAdapter<P> };

export class CloudError extends Error {
  constructor(readonly code: NonNullable<DeliveryOrderView["failure"]>, readonly permissions?: Permissions) {
    super(code);
  }
}

export function apiFailure(): never {
  throw new CloudError("adapter_failed");
}
