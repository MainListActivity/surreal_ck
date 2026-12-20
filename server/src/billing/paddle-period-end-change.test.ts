import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { parsePeriodEndTarget, periodEndChangeInFlight, periodEndChangeRequest, periodEndExecutionWindow, PERIOD_END_CANCEL_GUARD_MS, PERIOD_END_EXECUTION_LEAD_MS, PERIOD_END_PROVIDER_SAFETY_MS } from "./paddle-period-end-change";

test("期末 state 的 inFlight 只由未完成状态或缺失投影 marker 决定", () => {
  for (const state of ["pending", "executing", "retryable"]) {
    expect(periodEndChangeInFlight({ state })).toBe(true);
  }
  expect(periodEndChangeInFlight({ state: "applied" })).toBe(true);
  expect(periodEndChangeInFlight({ state: "applied", effective_projection_at: new Date() as never })).toBe(false);
  expect(periodEndChangeInFlight({ state: "canceled" })).toBe(false);
  expect(periodEndChangeInFlight({ state: "failed" })).toBe(false);
});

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
  const now = new Date("2027-01-19T07:00:00Z");
  const window = periodEndExecutionWindow(effectiveAt, now);
  expect(window.executeAt).toEqual(now);
  expect(window.canExecute).toBe(true);
  expect(window.providerSafe).toBe(true);
});


test("Paddle 提前 webhook 只保留账单快照，不在 effective_at 前降低本地权益", async () => {
  const sql = await readFile(new URL("../../../shared/sql/system/097-paddle-period-end-webhook-deferral.surql", import.meta.url), "utf8");
  expect(sql).toContain('state INSIDE ["pending", "executing", "retryable", "applied"]');
  expect(sql).toContain("$periodEnd.effective_at > $now");
  expect(sql).toContain("$snapshot.hosted_price_code = $periodEnd.target_plan");
  expect(sql).toContain("$snapshot.seat_quantity = $periodEnd.target_seats");
  expect(sql).toContain("OR");
  expect(sql).toContain("RETURN NONE;");
});


test("097 以 086 的最新投影为底，取消/暂停先于延后权益判定", async () => {
  const sql = await readFile(new URL("../../../shared/sql/system/097-paddle-period-end-webhook-deferral.surql", import.meta.url), "utf8");
  expect(sql).toContain("cancel_at_period_end = ($snapshot.scheduled_action = \"cancel\")");
  expect(sql).toContain('cancel_at = IF $snapshot.scheduled_action = "cancel"');
  expect(sql).toContain('$current.subscription.source = "manual"');
  expect(sql).toContain('$current.subscription.status = "active"');
  expect(sql).toContain('$current.plan_revision.template_kind = "trial"');
  expect(sql).toContain("LET $deferPlanSeat =");
  expect(sql).toContain("fn::project_paddle_period_end_due");
  expect(sql.indexOf('IF $status INSIDE ["paused", "canceled"]')).toBeLessThan(sql.indexOf("IF $deferPlanSeat {"));
  expect(sql).not.toContain("IF $deferPlanSeat {\\n    RETURN NONE;");
});

test("执行器使用原子 claim 后的 attempts，并回收 executing 与未知结果", async () => {
  const source = await readFile(new URL("./paddle-period-end-change.ts", import.meta.url), "utf8");
  expect(source).toContain("const active = claimed?.[0]");
  expect(source).toContain('state = "executing"');
  expect(source).toContain("EXECUTING_TIMEOUT_MS");
  expect(source).toContain("state INSIDE [\"pending\", \"retryable\", \"executing\"]");
  expect(source).toContain("fn::project_paddle_period_end_due");
  expect(source).not.toContain("RETRY_MS[Math.min(row.attempts - 1");
  expect(source).toContain("members-exceed-target");
});

test("执行中的预约必须 THROW 终止事务，不能由 RETURN false 继续 UPSERT", async () => {
  const source = await readFile(new URL("./paddle-period-end-change.ts", import.meta.url), "utf8");
  expect(source).toContain('state = "executing"');
  expect(source).toContain('state = "applied"');
  expect(source).toContain('$old.effective_projection_at = NONE');
  expect(source).toContain('THROW "paddle-period-end-change-conflict"');
  const guard = source.indexOf('THROW "paddle-period-end-change-conflict"');
  const upsert = source.indexOf("UPSERT $id CONTENT", guard);
  expect(guard).toBeGreaterThanOrEqual(0);
  expect(upsert).toBeGreaterThan(guard);
});


test("完成且已重投影的旧记录可重新预约并保留审计历史", async () => {
  const source = await readFile(new URL("./paddle-period-end-change.ts", import.meta.url), "utf8");
  expect(source).toContain('AND ($old.effective_at > time::now() OR $old.effective_projection_at = NONE)');
  expect(source).toContain('array::append($old.change_history ?? []');
  expect(source).toContain('requested_by: $old.requested_by');
  expect(source).toContain('change_history: $history');
});

test("重投影缺失订阅发出固定类别告警，第三次未知结果保留 executing", async () => {
  const source = await readFile(new URL("./paddle-period-end-change.ts", import.meta.url), "utf8");
  expect(source).toContain('paddle-period-end-subscription-missing');
  expect(source).toContain('effective-reprojection-subscription-missing');
  expect(source).toContain('provider-result-unknown-retained-executing');
  expect(source).toContain('providerResultUnknown && active.attempts >= MAX_ATTEMPTS');
});
