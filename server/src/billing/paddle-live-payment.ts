import type { PaddleLiveReviewReason } from "@surreal-ck/shared/ops-legal-billing";
import { z } from "zod";
import { paddleCatalog, type CatalogProduct } from "../../scripts/billing/paddle-catalog";

const hostedPrices = paddleCatalog
  .filter((product) => product.plan_code === "team" || product.plan_code === "business")
  .flatMap((product) => [...product.prices]);
export const recurringHostedPrices: CatalogProduct["prices"] = hostedPrices.filter((price) => price.unit_price.currency_code === "USD" && price.billing_cycle !== null);
export const annualHostedPrices: CatalogProduct["prices"] = hostedPrices.filter((price) => price.unit_price.currency_code === "CNY" && price.billing_cycle === null);

const planHint = z.object({ plan_code: z.string() });
const itemHint = z.object({ price: z.object({ custom_data: planHint }) });
const priceItem = z.object({
  quantity: z.int(),
  recurring: z.boolean().optional(),
  price: z.object({
    id: z.string().regex(/^pri_[a-z0-9]+$/u),
    type: z.literal("standard"),
    custom_data: planHint,
    billing_cycle: z.object({ interval: z.string(), frequency: z.number() }).nullable(),
    unit_price: z.object({ currency_code: z.string(), amount: z.unknown() }),
    tax_mode: z.unknown(),
  }),
});
const minorUnits = z.string().regex(/^\d{1,18}$/u).transform((value) => BigInt(value));
const paymentDetails = z.object({ details: z.object({ totals: z.object({
  currency_code: z.string(), subtotal: minorUnits, tax: minorUnits, total: minorUnits,
  grand_total: minorUnits, discount: minorUnits, credit: minorUnits, balance: minorUnits,
}) }) });
type VerifiedPrice = { priceId: string; planCode: string; quantity: number; currency: string };

export function checkPaddleLivePrice(
  data: Record<string, unknown>, kind: "subscription" | "recurring_payment" | "annual_payment", hasClaim: boolean,
  checkCheckoutPlan = true,
): { candidate: boolean; issue: PaddleLiveReviewReason; price?: never } | { candidate: true; price: VerifiedPrice; issue?: undefined } {
  const checkoutPlan = planHint.safeParse(data.custom_data).data?.plan_code;
  const items: unknown[] = Array.isArray(data.items) ? data.items : [];
  const planHints = [checkoutPlan, ...items.map((item) => itemHint.safeParse(item).data?.price.custom_data.plan_code)];
  const candidate = hasClaim || hostedPrices.some((price) => planHints.includes(price.plan_code));
  const item = items.length === 1 ? priceItem.safeParse(items[0]).data : undefined;
  const catalog = kind === "annual_payment" ? annualHostedPrices : recurringHostedPrices;
  const expected = catalog.find((price) => price.plan_code === item?.price.custom_data.plan_code);
  if (!item || !expected || (checkCheckoutPlan && expected.plan_code !== checkoutPlan) || (kind === "subscription" && item.recurring !== true)
    || item.price.billing_cycle?.interval !== expected.billing_cycle?.interval
    || item.price.billing_cycle?.frequency !== expected.billing_cycle?.frequency
    || item.quantity < expected.quantity.minimum || item.quantity > expected.quantity.maximum) {
    return { candidate, issue: "plan_mismatch" };
  }
  const { currency_code: currency, amount } = expected.unit_price;
  if (item.price.unit_price.currency_code !== currency || data.currency_code !== currency) {
    return { candidate, issue: "currency_mismatch" };
  }
  if (item.price.unit_price.amount !== amount || item.price.tax_mode !== expected.tax_mode) {
    return { candidate, issue: "amount_mismatch" };
  }
  if (kind !== "subscription") {
    const totals = paymentDetails.safeParse(data).data?.details.totals;
    if (totals && totals.currency_code !== currency) return { candidate, issue: "currency_mismatch" };
    const price = BigInt(amount) * BigInt(item.quantity);
    const total = totals && (expected.tax_mode === "internal" ? price : price + totals.tax);
    if (!totals || totals.discount !== 0n || totals.credit !== 0n || totals.balance !== 0n
      || totals.total !== total || totals.grand_total !== total || totals.tax > totals.total
      || (expected.tax_mode === "external" && totals.subtotal !== price)) {
      return { candidate, issue: "amount_mismatch" };
    }
  }
  return { candidate: true, price: { priceId: item.price.id, planCode: expected.plan_code, quantity: item.quantity, currency } };
}
