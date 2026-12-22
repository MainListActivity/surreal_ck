import { expect, test } from "bun:test";
import { activationPhase, checkoutReturnFromHash, checkoutReturnPollDelay } from "./billing-checkout-return";

const orderId = "txn_" + "a".repeat(26);
const reference = "b".repeat(64);
const paidAt = "2026-12-22T01:00:00.000Z";
const at = Date.parse(paidAt);
const receipt = { kind: "received", orderId, paidAt } as const;

test("return fragment is only a candidate and rejects arbitrary query markers/duplicate values", () => {
  expect(checkoutReturnFromHash("?paid=true")).toBeNull();
  expect(checkoutReturnFromHash(`#checkout_transaction=${orderId}&checkout_reference=${reference}`)).toEqual({ transaction: orderId, reference });
  expect(checkoutReturnFromHash(`#checkout_transaction=${orderId}&checkout_reference=${reference}&checkout_reference=${reference}`)).toBeNull();
});

test("confirmed payment remains pending on first reads, then enters support without resetting on refresh", () => {
  expect(activationPhase(receipt, at + 10_000, false)).toBe("pending");
  expect(activationPhase(receipt, at + 179_999, false)).toBe("pending");
  expect(activationPhase(receipt, at + 180_000, false)).toBe("support");
  expect(activationPhase(receipt, at + 200_000, true)).toBe("activated");
  expect(checkoutReturnPollDelay("pending", at + 179_999, at)).toBe(1);
  expect(checkoutReturnPollDelay("support", at + 180_000, at)).toBeNull();
  expect(checkoutReturnPollDelay("activated", at + 20_000, at)).toBeNull();
});
