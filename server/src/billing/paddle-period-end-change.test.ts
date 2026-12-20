import { expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { parsePeriodEndTarget, periodEndChangeRequest } from "./paddle-period-end-change";

test("期末策略只接受 Business 降 Team 或减席", () => {
  expect(parsePeriodEndTarget(
    { planCode: "business_usd_monthly", seats: 10 },
    { kind: "plan", tier: "team" },
  )).toEqual({ planCode: "team_usd_monthly", seats: 10 });
  expect(parsePeriodEndTarget(
    { planCode: "business_usd_annual", seats: 10 },
    { kind: "seats", seats: 3 },
  )).toEqual({ planCode: "business_usd_annual", seats: 3 });
});

test("期末策略不接受升档、加席或无变化", () => {
  for (const input of [
    { kind: "plan", tier: "business" },
    { kind: "seats", seats: 11 },
    { kind: "seats", seats: 10 },
  ] as const) {
    expect(() => parsePeriodEndTarget({ planCode: "business_usd_monthly", seats: 10 }, input))
      .toThrow(HttpError);
  }
  expect(periodEndChangeRequest.safeParse({ kind: "seats", seats: 2 }).success).toBe(false);
  expect(periodEndChangeRequest.safeParse({ kind: "plan", tier: "team", extra: true }).success).toBe(false);
});
