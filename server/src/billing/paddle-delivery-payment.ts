import { billingLegalSet } from "@surreal-ck/shared/billing-region";
import { paddleCustomerId, paddleTransactionId, privateCloudPlan } from "@surreal-ck/shared/delivery-order";
import { RecordId } from "surrealdb";
import { z } from "zod";
import type { PaddleEnvironment } from "./paddle-store";
import { deliveryLicenseRenewalRecord } from "./paddle-license-renewal";

export const paddleCountry = z.string().regex(/^[A-Z]{2}$/u);
const checkoutTermsVersion = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const purchaseSchema = z.object({
  id: paddleTransactionId,
  status: z.literal("completed"),
  customer_id: paddleCustomerId,
  currency_code: z.enum(["USD", "EUR", "CNY"]),
  items: z.tuple([z.object({
    quantity: z.literal(1),
    price: z.object({
      billing_cycle: z.null(),
      custom_data: z.object({ plan_code: privateCloudPlan }),
    }),
  })]),
});

export function parseDeliveryPurchase(raw: unknown) {
  const { data } = purchaseSchema.safeParse(raw);
  if (!data) return;
  const [{ price: { custom_data: { plan_code: plan } } }] = data.items;
  if (plan !== `pc_license_${data.currency_code.toLowerCase()}`) return;
  return { id: data.id, customerId: data.customer_id, plan };
}

export function deliveryOrderRecord(environment: PaddleEnvironment, transactionId: string): RecordId {
  return new RecordId("delivery_order", [environment, transactionId]);
}

export const paymentReversal = z.object({
  transaction_id: paddleTransactionId,
  action: z.enum(["refund", "chargeback", "chargeback_warning"]),
  status: z.literal("approved"),
});

export function deliveryPaymentFacts(input: {
  environment: PaddleEnvironment;
  eventType: string;
  data: Record<string, unknown>;
  billingCountry?: string;
  customData?: Record<string, unknown> | null;
}) {
  const { environment, eventType, data, billingCountry } = input;
  const purchase = eventType === "transaction.completed" ? parseDeliveryPurchase(data) : undefined;
  const reversal = eventType === "adjustment.created" || eventType === "adjustment.updated"
    ? paymentReversal.safeParse(data).data
    : undefined;
  return {
    deliveryId: purchase && deliveryOrderRecord(environment, purchase.id),
    delivery: purchase && {
      environment,
      provider_order_id: purchase.id,
      paddle_customer_id: purchase.customerId,
      billing_country: billingCountry,
      legal_set: billingCountry && billingLegalSet(billingCountry),
      plan_code: purchase.plan,
      checkout_terms_version: checkoutTermsVersion.safeParse(input.customData?.terms_version).data,
    },
    reversedDeliveryId: reversal && deliveryOrderRecord(environment, reversal.transaction_id),
    reversedLicenseRenewalId: reversal && deliveryLicenseRenewalRecord(environment, reversal.transaction_id),
  };
}
