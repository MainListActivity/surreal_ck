import { expect, test } from "bun:test";
import { matchesConfirmedUpgradeQuote, pickImmediateChange, sandboxChangeRequest, validateChargedUpgradeQuote } from "./paddle-subscription-change-plan";

test("只允许同一账期的升级和加席，轴上另一个值保持不变", () => {
  for (const period of ["monthly", "annual"] as const) {
    expect(pickImmediateChange({ planCode: "team_usd_" + period, seats: 3 }, { kind: "plan", tier: "business" }))
      .toEqual({ planCode: "business_usd_" + period, seats: 3 });
    expect(pickImmediateChange({ planCode: "business_usd_" + period, seats: 4 }, { kind: "seats", seats: 100 }))
      .toEqual({ planCode: "business_usd_" + period, seats: 100 });
  }
});

test("降档和减席 fail closed，不能伪装成下期扣款；没有变化不提交", () => {
  const before = { planCode: "business_usd_monthly", seats: 5 };
  for (const request of [{ kind: "plan", tier: "team" }, { kind: "seats", seats: 4 }] as const) {
    expect(() => pickImmediateChange(before, request)).toThrow(expect.objectContaining({ code: "paddle-change-period-end-unavailable" }));
  }
  expect(() => pickImmediateChange(before, { kind: "seats", seats: 5 })).toThrow();
  for (const input of [
    { kind: "plan", tier: "business", seats: 4 },
    { kind: "seats", seats: 2 },
    { kind: "seats", seats: 101 },
    { kind: "seats", seats: 3.5 },
    { kind: "plan", tier: "business", billingInterval: "annual" },
    { kind: "plan", tier: "business", effectiveFrom: "next_billing_period" },
    { kind: "seats", seats: 5, priceId: "pri_any" },
  ]) expect(sandboxChangeRequest.safeParse(input).success).toBe(false);
});

test("不显示或执行无法证明立即收款的非正数、贷记或缺额预览", () => {
  const valid = { immediateDueMinor: "40", immediateCreditMinor: "0", nextDueMinor: "100", recurringMinor: "100" };
  expect(() => validateChargedUpgradeQuote(valid)).not.toThrow();
  for (const override of [{ immediateDueMinor: "0" }, { immediateDueMinor: "-1" },
    { nextDueMinor: null }, { immediateCreditMinor: "5" }, { recurringMinor: "" },
  ]) expect(() => validateChargedUpgradeQuote({ ...valid, ...override })).toThrow();
});

test("确认时仅允许当前金额不升，精确比较整数分币并保持续费、币种和单价不变", () => {
  const shown = { immediateMinor: "90071992547409930", nextMinor: "100", recurringMinor: "101", currency: "USD", unitMinor: "80" };
  const fresh = { immediateDueMinor: shown.immediateMinor, nextDueMinor: "100", recurringMinor: "101", currency: "USD", unitMinor: "80" };
  expect(matchesConfirmedUpgradeQuote(shown, fresh)).toBe(true);
  expect(matchesConfirmedUpgradeQuote(shown, { ...fresh, immediateDueMinor: "90071992547409929" })).toBe(true);
  for (const drift of [
    { immediateDueMinor: "90071992547409931" }, { nextDueMinor: "101" },
    { recurringMinor: "102" }, { currency: "EUR" }, { unitMinor: "81" }, { immediateDueMinor: "garbage" },
  ]) expect(matchesConfirmedUpgradeQuote(shown, { ...fresh, ...drift })).toBe(false);
  expect(matchesConfirmedUpgradeQuote({ ...shown, currency: undefined, unitMinor: undefined }, fresh)).toBe(false);
});
