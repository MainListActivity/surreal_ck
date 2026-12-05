import { deliveryLease, paddleTransactionId, type DeliveryLease } from "@surreal-ck/shared/delivery-order";
import type { DeliveryControlClient } from "@surreal-ck/shared/delivery-upload-service";
import type { IdentityProvisioningInput } from "./identity";

/** 复用订单执行租约。控制面在每次续约时重新校验付款和退款状态。 */
export function paidDeliveryAuthorization(control: Pick<DeliveryControlClient, "claim" | "renew">) {
  let lease: DeliveryLease | undefined;
  return async ({ orderId, appDomain }: IdentityProvisioningInput): Promise<boolean> => {
    if (!paddleTransactionId.safeParse(orderId).success) return false;
    if (!lease) {
      lease = deliveryLease.safeParse(await control.claim({ orderId })).data;
    }
    if (!lease || lease.orderId !== orderId || !lease.consent
      || (lease.stage !== "provisioning" && lease.stage !== "deploying")
      || (lease.cloud.domain !== undefined && lease.cloud.domain !== appDomain)) return false;
    return await control.renew(orderId, lease.leaseId) === true;
  };
}
