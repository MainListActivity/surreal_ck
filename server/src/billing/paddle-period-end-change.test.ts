import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { parsePeriodEndTarget, periodEndChangeRequest, periodEndExecutionWindow, PERIOD_END_CANCEL_GUARD_MS, PERIOD_END_EXECUTION_LEAD_MS, PERIOD_END_PROVIDER_SAFETY_MS } from "./paddle-period-end-change";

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


test("执行时间与权益生效时间分离，T-35 分钟是不可逆截止，仍保留 T-30 分钟供应商安全条件", () => {
  const effectiveAt = new Date("2027-01-19T08:30:00Z");
  const now = new Date("2026-12-19T10:00:00Z");
  const window = periodEndExecutionWindow(effectiveAt, now);
  expect(window.executeAt.getTime()).toBe(effectiveAt.getTime() - PERIOD_END_EXECUTION_LEAD_MS);
  expect(window.cancelDeadlineAt.getTime()).toBe(effectiveAt.getTime() - PERIOD_END_CANCEL_GUARD_MS);
  expect(window.canExecute).toBe(true);
  expect(window.providerSafe).toBe(true);

  const atThirtyFive = new Date(effectiveAt.getTime() - PERIOD_END_CANCEL_GUARD_MS);
  const late = periodEndExecutionWindow(effectiveAt, atThirtyFive);
  expect(late.canExecute).toBe(false);
  expect(late.providerSafe).toBe(true);
  expect(effectiveAt.getTime() - atThirtyFive.getTime()).toBe(35 * 60_000);
  expect(PERIOD_END_CANCEL_GUARD_MS).toBeGreaterThan(PERIOD_END_PROVIDER_SAFETY_MS);
});

test("距离账期结束不足两小时但仍在硬截止前时立即执行，不能延到权益生效时间", () => {
  const effectiveAt = new Date("2027-01-19T08:30:00Z");
  const now = new Date("2027-01-19T05:00:00Z");
  const window = periodEndExecutionWindow(effectiveAt, now);
  expect(window.executeAt).toEqual(now);
  expect(window.canExecute).toBe(true);
  expect(window.providerSafe).toBe(true);
});


test("Paddle 提前 webhook 只保留账单快照，不在 effective_at 前降低本地权益", async () => {
  const sql = await readFile(new URL("../../../shared/sql/system/097-paddle-period-end-webhook-deferral.surql", import.meta.url), "utf8");
  expect(sql).toContain('state INSIDE ["pending", "executing", "retryable", "applied"]');
  expect(sql).toContain("$periodEnd.effective_at > time::now()");
  expect(sql).toContain("AND $snapshot.hosted_price_code = $periodEnd.target_plan");
  expect(sql).toContain("RETURN NONE;");
});
