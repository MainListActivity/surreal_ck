import { expect, test } from "bun:test";
import { leaseDelay } from "./lease-delay";

test("renew with time for retries even after a slow connect or a shortened grant", () => {
  expect(leaseDelay(120_000, 0)).toBe(80_000);
  expect(leaseDelay(120_000, 30_000)).toBe(50_000);
  expect(leaseDelay(120_000, 100_000)).toBe(10_000);
  expect(leaseDelay(120_000, 101_000, true)).toBe(5_000);
  expect(leaseDelay(120_000, 119_000, true)).toBe(1_000);
});
