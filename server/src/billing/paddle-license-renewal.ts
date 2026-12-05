import { deliveryLicenseId, paddleCustomerId, paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { RecordId, type DateTime } from "surrealdb";
import { z } from "zod";
import { paddleTimestamp, type PaddleEnvironment } from "./paddle-api";

export const CNY_SUPPORT_PLAN = "pc_support_cny_once";
const supportPlans = z.enum(["pc_support_usd_annual", "pc_support_eur_annual", CNY_SUPPORT_PLAN]);
const priceMarker = z.object({ price: z.object({ custom_data: z.object({ plan_code: supportPlans }) }) });
const supportItem = priceMarker.extend({
  quantity: z.literal(1),
  price: priceMarker.shape.price.extend({
    type: z.literal("standard"),
    unit_price: z.object({ currency_code: z.enum(["USD", "EUR", "CNY"]) }),
    billing_cycle: z.object({ interval: z.literal("year"), frequency: z.literal(1) }).nullable(),
  }),
});
const binding = z.object({
  delivery_order_id: paddleTransactionId.optional(),
  license_id: deliveryLicenseId.optional(),
  renewal_for_updates_until: z.iso.date().optional(),
});
const capturedPayment = z.object({ status: z.literal("captured"), captured_at: paddleTimestamp });
const subscriptionId = z.string().regex(/^sub_[a-z0-9]{26}$/u);

export function deliveryLicenseRenewalRecord(environment: PaddleEnvironment, transactionId: string): RecordId<"delivery_license_renewal"> {
  return new RecordId("delivery_license_renewal", [environment, transactionId]);
}

export function parseDeliveryLicenseRenewal(
  data: Record<string, unknown>, occurredAt: DateTime, customData?: Record<string, unknown> | null,
) {
  const transactionId = paddleTransactionId.safeParse(data.id).data;
  if (!transactionId || data.status !== "completed") return;
  const recurring = data.origin === "subscription_recurring";
  if (!recurring && data.subscription_id != null) return;
  const items: unknown[] = Array.isArray(data.items) ? data.items : [];
  const support = items.filter((item) => priceMarker.safeParse(item).success);
  if (!support.length && !supportPlans.safeParse(customData?.plan_code).success) return;

  const line = support.length === 1 ? supportItem.safeParse(support[0]).data : undefined;
  const currency = line?.price.unit_price.currency_code;
  const validPrice = currency && currency === data.currency_code && (
    recurring ? currency !== "CNY" && Boolean(line.price.billing_cycle)
      && subscriptionId.safeParse(data.subscription_id).success
      && line.price.custom_data.plan_code === `pc_support_${currency.toLowerCase()}_annual`
      : currency === "CNY" && line.price.billing_cycle === null && line.price.custom_data.plan_code === CNY_SUPPORT_PLAN
  );
  const ids = binding.safeParse(customData ?? {}).data;
  const customerId = paddleCustomerId.safeParse(data.customer_id).data;
  const reviewReason = !ids ? "binding_mismatch"
    : !ids.delivery_order_id && !ids.license_id ? "missing_binding"
    : !validPrice || !customerId ? "invalid_payment" : undefined;

  let captured: DateTime | undefined;
  const payments: unknown[] = Array.isArray(data.payments) ? data.payments : [];
  for (const payment of payments) {
    const at = capturedPayment.safeParse(payment).data?.captured_at;
    if (at && (!captured || at.nanoseconds > captured.nanoseconds)) captured = at;
  }
  return {
    transaction_id: transactionId,
    order_id: ids?.delivery_order_id,
    license_id: ids?.license_id,
    expected_updates_until: ids?.renewal_for_updates_until,
    customer_id: customerId,
    license_plan: currency && `pc_license_${currency.toLowerCase()}`,
    paid_at: captured ?? occurredAt,
    review_reason: reviewReason,
  };
}
