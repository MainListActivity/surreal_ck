import { expect, test } from "bun:test";
import { periodEndCancelDeadline, periodEndControls, periodEndErrorKey, periodEndInFlight } from "./sandbox-period-end";

test("期末状态机覆盖 pending/executing/retryable/applied marker 前后", () => {
  for (const state of ["pending", "executing", "retryable"] as const) {
    expect(periodEndInFlight(state, null)).toBe(true);
  }
  expect(periodEndInFlight("applied", null)).toBe(true);
  expect(periodEndInFlight("applied", "2027-01-20T07:07:00.000Z")).toBe(false);
  expect(periodEndInFlight("canceled", null)).toBe(false);

  expect(periodEndControls({ enabled: false, checked: false, needsRefresh: false, inFlight: false, cancelable: false }))
    .toMatchObject({ unverified: false, canImmediate: true, canSchedule: true, canCancel: false });
  expect(periodEndControls({ enabled: true, checked: false, needsRefresh: true, inFlight: false, cancelable: true }))
    .toMatchObject({ unverified: true, canImmediate: false, canSchedule: false, canCancel: false });
  expect(periodEndControls({ enabled: true, checked: true, needsRefresh: false, inFlight: true, cancelable: true }))
    .toMatchObject({ unverified: false, canImmediate: false, canSchedule: false, canCancel: true });
});

test("所有后端错误码映射到客户可读分类，未知结果归 generic", () => {
  const cases = {
    "paddle-change-unavailable": "unavailable",
    "paddle-change-forbidden": "forbidden",
    "paddle-change-ineligible": "ineligible",
    "paddle-change-period-end-only": "periodEndOnly",
    "paddle-change-price-unavailable": "priceUnavailable",
    "paddle-change-period-ended": "periodEnded",
    "paddle-change-seats-in-use": "seatsInUse",
    "paddle-change-members-unavailable": "membersUnavailable",
    "paddle-change-period-end-pending": "pending",
    "paddle-change-immediate-pending": "immediatePending",
    "paddle-change-conflict": "conflict",
    "paddle-change-cancel-window-closed": "windowClosed",
    "paddle-change-provider-mismatch": "providerMismatch",
    "paddle-change-cancel-unverified": "cancelUnverified",
    "paddle-change-cancel-race": "cancelRace",
    "paddle-change-no-pending": "noPending",
  } as const;
  for (const [code, key] of Object.entries(cases)) expect(periodEndErrorKey(code)).toBe(key);
  expect(periodEndErrorKey("network_unknown")).toBe("generic");
});

test("撤回截止是 effectiveAt 前 35 分钟", () => {
  expect(periodEndCancelDeadline("2027-01-20T07:07:00.000Z")).toBe("2027-01-20T06:32:00.000Z");
  expect(periodEndCancelDeadline(null)).toBeNull();
  expect(periodEndCancelDeadline("not-a-date")).toBeNull();
});
