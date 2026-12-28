import { describe, expect, test } from "bun:test";
import { assertQuotaPlansReady, seedQuotaPlans, type QuotaPlanSeedClient } from "./quota-plan-seed";
import {
  MAX_V2_LIMITS, MAX_V3_LIMITS, MAX_V4_REVISION_KEY, SEEDED_PLAN_LIMITS,
  TRIAL_V2_LIMITS, TRIAL_V2_REVISION_KEY, TRIAL_V3_LIMITS, TRIAL_V3_REVISION_KEY, TRIAL_V4_REVISION_KEY,
} from "./quota-plan-rules";
import type { ProductQuotaRule } from "@surreal-ck/shared/native-quota";
import { env } from "../env";

type Revision = { planKey: string; revisionKey: string; revision: number; templateKind: string; rules: ProductQuotaRule[]; correlationId: string };
type Plan = { planKey: string; displayName: string; visibility: string; activeRevisionKey: string };
type Captured = { sql: string; params?: Record<string, unknown> };
function fakeClient(): { client: QuotaPlanSeedClient; calls: Captured[] } {
  const calls: Captured[] = [];
  return { calls, client: { query: async (sql, params) => { calls.push({ sql, params }); return []; } } };
}
function entityRuleValue(rules: ProductQuotaRule[], resource: string): number {
  const rule = rules.find(candidate => candidate.resource === resource && candidate.selector.kind === "regex" && candidate.selector.value === "^ent_");
  if (!rule || rule.limit.kind !== "finite") throw new Error(`missing finite ${resource} rule`);
  return Number(rule.limit.value);
}
function assertLimits(revision: Revision, limits: { tables: number; fields: number; records: number }) {
  expect(["table", "field", "record"].map(resource => entityRuleValue(revision.rules, resource)))
    .toEqual([limits.tables, limits.fields, limits.records]);
}
async function seeded() {
  const { client, calls } = fakeClient();
  const outcome = await seedQuotaPlans({ getDbSession: async () => client, namespace: "main" });
  expect(calls).toHaveLength(1);
  const call = calls[0]!;
  const plans = call.params!.plans as Plan[];
  const revisions = call.params!.revisions as Revision[];
  return { outcome, call, plans, revisions, client, calls };
}

describe("seedQuotaPlans", () => {
  test("CV02：补齐不可变的 max_v2 修订，Max 最终指针一次发布", async () => {
    const { call, plans, revisions } = await seeded();
    const v2 = revisions.find(revision => revision.revisionKey === "max_v2")!;
    expect(v2).toMatchObject({ planKey: "max", revision: 2, templateKind: "commercial", correlationId: "seed-plan-max-v2" });
    assertLimits(v2, MAX_V2_LIMITS); assertLimits(v2, { tables: 3, fields: 11, records: 12 });
    expect(plans.find(plan => plan.planKey === "max")?.activeRevisionKey).toBe(MAX_V4_REVISION_KEY);
    expect(call.sql).toContain("BEGIN TRANSACTION;");
    expect(call.sql).toContain('type::record("quota_plan_revision", $revision.revisionKey)');
    expect(call.sql).toContain("IF $stored = NONE");
    expect(call.sql).toContain("CREATE $revisionId CONTENT");
    expect(call.sql).not.toMatch(/UPDATE\s+\$revisionId/);
    expect(call.sql.indexOf("CREATE $revisionId CONTENT")).toBeLessThan(call.sql.indexOf("active_revision = $active"));
    expect(call.sql.match(/active_revision = \$active/g)).toHaveLength(1);
    expect(call.sql.trim().endsWith("COMMIT TRANSACTION;")).toBeTrue();
  });
  test("试用容量匹配：保留 trial_v2 与 trial_v1 激活选择", async () => {
    const { plans, revisions } = await seeded();
    const v2 = revisions.find(revision => revision.revisionKey === TRIAL_V2_REVISION_KEY)!;
    expect(v2).toMatchObject({ planKey: "trial", revision: 2, templateKind: "trial", correlationId: "seed-plan-trial-v2" });
    assertLimits(v2, TRIAL_V2_LIMITS); assertLimits(v2, { tables: 3, fields: 11, records: 12 });
    expect(plans.find(plan => plan.planKey === "trial")?.activeRevisionKey).toBe("trial_v1");
  });
  test("CV02：补齐不可变的 max_v3（8/14/100），保留 max_v2", async () => {
    const { plans, revisions } = await seeded();
    const v3 = revisions.find(revision => revision.revisionKey === "max_v3")!;
    expect(v3).toMatchObject({ planKey: "max", revision: 3, templateKind: "commercial", correlationId: "seed-plan-max-v3" });
    assertLimits(v3, MAX_V3_LIMITS); assertLimits(v3, { tables: 8, fields: 14, records: 100 });
    expect(revisions.find(revision => revision.revisionKey === "max_v2")).toBeDefined();
    expect(plans.find(plan => plan.planKey === "max")?.activeRevisionKey).toBe(MAX_V4_REVISION_KEY);
  });
  test("试用容量匹配：保留 trial_v3（8/14/100），及 trial_v1 指针", async () => {
    const { plans, revisions } = await seeded();
    const v3 = revisions.find(revision => revision.revisionKey === TRIAL_V3_REVISION_KEY)!;
    expect(v3).toMatchObject({ planKey: "trial", revision: 3, templateKind: "trial", correlationId: "seed-plan-trial-v3" });
    assertLimits(v3, TRIAL_V3_LIMITS); assertLimits(v3, { tables: 8, fields: 14, records: 100 });
    expect(plans.find(plan => plan.planKey === "trial")?.activeRevisionKey).toBe("trial_v1");
  });
  test("v1 修订数值不变（既有订阅/审计对照不动）", async () => {
    const { outcome, plans, revisions } = await seeded();
    expect(outcome.planKeys).toEqual(["trial", "plus", "pro", "max", "retention"]);
    expect(revisions).toHaveLength(11);
    for (const [key, limits] of Object.entries(SEEDED_PLAN_LIMITS)) {
      const row = revisions.find(revision => revision.revisionKey === `${key}_v1`)!;
      expect(row).toMatchObject({ planKey: key, revision: 1, correlationId: `seed-plan-${key}-v1` });
      assertLimits(row, limits);
      expect(plans.find(plan => plan.planKey === key)?.activeRevisionKey).toBe(key === "max" ? MAX_V4_REVISION_KEY : `${key}_v1`);
    }
  });
  test("Max 和试用的 v4 容量均为 20 表、每表 24 物理字段、5000 条记录", async () => {
    const { revisions, plans } = await seeded();
    for (const key of [MAX_V4_REVISION_KEY, TRIAL_V4_REVISION_KEY]) {
      const row = revisions.find(revision => revision.revisionKey === key)!;
      expect(row.revision).toBe(4);
      assertLimits(row, { tables: 20, fields: 24, records: 5000 });
    }
    expect(plans.map(plan => plan.activeRevisionKey).filter(key => key.endsWith("_v4"))).toEqual([MAX_V4_REVISION_KEY]);
  });
  test("幂等：两次相同目录执行各一个完整事务，只创建缺失修订，等待方只读核对", async () => {
    const { client, call, calls } = await seeded();
    await seedQuotaPlans({ getDbSession: async () => client, namespace: "main" });
    expect(calls).toHaveLength(2); expect(calls[1]).toEqual(call);
    await assertQuotaPlansReady({ getDbSession: async () => client, namespace: "main" });
    const check = calls[2]!;
    expect(check.sql).not.toMatch(/\b(CREATE|UPDATE|DELETE|INSERT|UPSERT)\b/);
    expect(check.sql).toContain("quota plan catalog revision is not ready");
    expect(check.sql).toContain("quota plan catalog pointer is not ready");
    expect(check.params?.plans).toEqual(call.params?.plans);
    expect((check.params?.revisions as Revision[]).map(row => row.revisionKey)).toEqual((call.params?.revisions as Revision[]).map(row => row.revisionKey));
  });
  test("自部署仅保留 self_host_v1 与不限量规则，等待方使用同一目录", async () => {
    const original = env.DEPLOYMENT_MODE;
    try {
      env.DEPLOYMENT_MODE = "self-host";
      const { outcome, plans, revisions, client, calls } = await seeded();
      expect(outcome.planKeys).toEqual(["self_host"]);
      expect(plans).toEqual([{ planKey: "self_host", displayName: "自部署版", visibility: "internal", activeRevisionKey: "self_host_v1" }]);
      expect(revisions).toHaveLength(1);
      expect(revisions[0]).toMatchObject({ planKey: "self_host", revisionKey: "self_host_v1", revision: 1,
        templateKind: "commercial", correlationId: "seed-plan-self_host-v1" });
      expect(["table", "field", "record"].map(resource => revisions[0]!.rules.find(rule => rule.resource === resource && rule.selector.value === "^ent_")?.limit.kind)).toEqual(["unlimited", "unlimited", "unlimited"]);
      await assertQuotaPlansReady({ getDbSession: async () => client, namespace: "main" });
      expect(calls[1]?.params?.plans).toEqual(plans);
    } finally { env.DEPLOYMENT_MODE = original; }
  });
});
