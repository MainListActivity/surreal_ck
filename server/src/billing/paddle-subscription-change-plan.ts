import { z } from "zod";
import { HttpError } from "../http-error";

const hostedTier = z.enum(["team", "business"]);
const planCode = z.enum(["team_usd_monthly", "team_usd_annual", "business_usd_monthly", "business_usd_annual"]);

export const sandboxChangeRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), tier: hostedTier }),
  z.strictObject({ kind: z.literal("seats"), seats: z.int().min(3).max(100) }),
]);

export function pickImmediateChange(
  current: { planCode: string; seats: number },
  input: z.infer<typeof sandboxChangeRequest>,
) {
  const recognized = planCode.safeParse(current.planCode);
  if (!recognized.success || !Number.isInteger(current.seats) || current.seats < 3 || current.seats > 100) {
    throw new HttpError(409, "paddle-change-ineligible", "当前套餐不支持沙盒变更。");
  }
  if ((input.kind === "seats" && input.seats < current.seats)
    || (input.kind === "plan" && current.planCode.startsWith("business_") && input.tier === "team")) {
    // Paddle update proration determines charge timing, not the date the items change.
    // Do not dispatch a reduction until a true end-of-period mechanism is available.
    throw new HttpError(409, "paddle-change-period-end-unavailable", "期末降档或减席暂不可办理；本次没有变更或扣款。");
  }
  if (input.kind === "seats" && input.seats > current.seats) {
    return { planCode: recognized.data, seats: input.seats };
  }
  if (input.kind === "plan" && recognized.data.startsWith("team_") && input.tier === "business") {
    const next = recognized.data.endsWith("_annual") ? "business_usd_annual" : "business_usd_monthly";
    return { planCode: next, seats: current.seats };
  }
  throw new HttpError(409, "paddle-change-no-op", "套餐或席位数没有变化。");
}

const positiveMinorAmount = /^[1-9]\d{0,17}$/u;

export function matchesConfirmedUpgradeQuote(
  confirmed: { immediateMinor: string; nextMinor: string; recurringMinor: string; currency?: string; unitMinor?: string },
  fresh: { immediateDueMinor: string; nextDueMinor: string | null; recurringMinor: string; currency: string; unitMinor: string },
) {
  return positiveMinorAmount.test(confirmed.immediateMinor)
    && positiveMinorAmount.test(fresh.immediateDueMinor)
    && BigInt(fresh.immediateDueMinor) <= BigInt(confirmed.immediateMinor)
    && fresh.nextDueMinor === confirmed.nextMinor
    && fresh.recurringMinor === confirmed.recurringMinor
    && fresh.currency === confirmed.currency
    && fresh.unitMinor === confirmed.unitMinor;
}

export function validateChargedUpgradeQuote(quote: {
  immediateDueMinor: string; immediateCreditMinor: string; nextDueMinor: string | null; recurringMinor: string;
}) {
  // No deferred or zero-dollar substitutions for this pilot. We also exclude unexpected credit or missing totals.
  if (!positiveMinorAmount.test(quote.immediateDueMinor) || quote.immediateCreditMinor !== "0"
    || quote.nextDueMinor === null || !positiveMinorAmount.test(quote.nextDueMinor)
    || !positiveMinorAmount.test(quote.recurringMinor)) {
    throw new HttpError(409, "paddle-change-unexpected-billing-timing", "暂时无法确认立即扣款，未提交任何变更。");
  }
}
