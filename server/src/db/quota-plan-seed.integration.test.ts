import { afterEach, describe, expect, test } from "bun:test";
import { jsonify, Surreal } from "surrealdb";
import { seedQuotaPlans, type QuotaPlanSeedClient } from "./quota-plan-seed";
import {
  MAX_V2_LIMITS,
  MAX_V3_LIMITS,
  SEEDED_PLAN_LIMITS,
  TRIAL_V2_LIMITS,
  TRIAL_V3_LIMITS,
} from "./quota-plan-rules";

/**
 * CV02：seedQuotaPlans 在公司 fork 真机上的幂等验证。
 * quota_plan / quota_plan_revision 是 _system 控制面表；测试实例里用
 * SCHEMALESS 占位（真实字段约束由 shared/sql/system 迁移链保证，seed 只依赖
 * 记录读写）。两次执行后：v1 / v2 / v3 / v4 修订各一行、
 * quota_plan:max.active_revision 指向 max_v4，quota_plan:trial 仍指向 trial_v1。
 */

const localSurrealTest = test.skipIf(process.env.RUN_LOCAL_SURREALDB_TESTS !== "1");
const opened: Surreal[] = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
});

const SURREAL_URL = process.env.LOCAL_SURREAL_URL ?? "ws://127.0.0.1:8000/rpc";
const SURREAL_NS = process.env.LOCAL_SURREAL_NS ?? "main";
const AUTH = {
  username: process.env.LOCAL_SURREAL_ROOT_USER ?? "root",
  password: process.env.LOCAL_SURREAL_ROOT_PASS ?? "root",
};

describe("seedQuotaPlans — Max v2/v3/v4 修订（公司 fork 真机）", () => {
  localSurrealTest("两次 seed 幂等：max_v1/v2/v3/v4 各一行、active_revision 指向 max_v4，trial 保留 v1/v2/v3/v4", async () => {
    const database = `cv02_seed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const db = new Surreal();
    opened.push(db);
    await db.connect(SURREAL_URL, { authentication: AUTH });
    await db.query(
      `DEFINE NAMESPACE IF NOT EXISTS ${SURREAL_NS}; USE NS ${SURREAL_NS}; DEFINE DATABASE IF NOT EXISTS ${database};`,
    ).collect();
    await db.use({ namespace: SURREAL_NS, database });
    await db.query(`
      DEFINE TABLE quota_plan SCHEMALESS;
      DEFINE TABLE quota_plan_revision SCHEMALESS;
    `).collect();

    const client: QuotaPlanSeedClient = {
      query: async (sql, params) => await db.query(sql, params),
    };
    const runSeed = () => seedQuotaPlans({
      namespace: SURREAL_NS,
      createdBySubject: "system:test",
      getDbSession: async () => client,
    });
    await runSeed();
    await runSeed();

    const revisions = jsonify(
      (await db.query<[unknown[]]>(
        "SELECT id, revision FROM quota_plan_revision WHERE id IN [quota_plan_revision:max_v1, quota_plan_revision:max_v2, quota_plan_revision:max_v3, quota_plan_revision:max_v4];",
      ))[0],
    ) as Array<{ id: string; revision: number }>;
    expect(revisions).toHaveLength(4);
    expect(revisions.map((row) => row.id).sort()).toEqual([
      "quota_plan_revision:max_v1",
      "quota_plan_revision:max_v2",
      "quota_plan_revision:max_v3",
      "quota_plan_revision:max_v4",
    ]);

    const entLimit = (rules: Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>, resource: string) =>
      rules.find((rule) => rule.resource === resource && rule.selector.kind === "regex" && rule.selector.value === "^ent_")
        ?.limit;

    const v2Rules = jsonify(
      (await db.query<[{ rules: unknown[] }]>(
        "SELECT rules FROM ONLY quota_plan_revision:max_v2;",
      ))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(v2Rules, "table")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.tables });
    expect(entLimit(v2Rules, "field")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.fields });
    expect(entLimit(v2Rules, "record")).toEqual({ kind: "finite", value: MAX_V2_LIMITS.records });

    const v3Rules = jsonify(
      (await db.query<[{ rules: unknown[] }]>(
        "SELECT rules FROM ONLY quota_plan_revision:max_v3;",
      ))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(v3Rules, "table")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.tables });
    expect(entLimit(v3Rules, "field")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.fields });
    expect(entLimit(v3Rules, "record")).toEqual({ kind: "finite", value: MAX_V3_LIMITS.records });

    const plan = jsonify(
      (await db.query<[{ active_revision: string }]>(
        "SELECT active_revision FROM ONLY quota_plan:max;",
      ))[0],
    );
    expect(plan?.active_revision).toBe("quota_plan_revision:max_v4");

    // 其他套餐仍指向各自 v1，未受影响。
    for (const key of ["plus", "pro", "trial"] as const) {
      const row = jsonify(
        (await db.query<[{ active_revision: string }]>(
          `SELECT active_revision FROM ONLY quota_plan:${key};`,
        ))[0],
      );
      expect(row?.active_revision).toBe(`quota_plan_revision:${key}_v1`);
      expect(SEEDED_PLAN_LIMITS[key]).toBeDefined();
    }

    // 试用容量匹配：trial_v2（3/11/12）与 trial_v3（8/14/100）只新增不可变行，trial_v1 保留（1/3/2）。
    const trialRevisions = jsonify(
      (await db.query<[unknown[]]>(
        "SELECT id, revision, template_kind FROM quota_plan_revision WHERE id IN [quota_plan_revision:trial_v1, quota_plan_revision:trial_v2, quota_plan_revision:trial_v3, quota_plan_revision:trial_v4];",
      ))[0],
    ) as Array<{ id: string; revision: number; template_kind: string }>;
    expect(trialRevisions.map((row) => row.id).sort()).toEqual([
      "quota_plan_revision:trial_v1",
      "quota_plan_revision:trial_v2",
      "quota_plan_revision:trial_v3",
      "quota_plan_revision:trial_v4",
    ]);
    expect(trialRevisions.find((row) => row.id.endsWith("trial_v2"))).toMatchObject({ revision: 2, template_kind: "trial" });
    expect(trialRevisions.find((row) => row.id.endsWith("trial_v3"))).toMatchObject({ revision: 3, template_kind: "trial" });
    const trialV2 = jsonify(
      (await db.query<[{ rules: unknown[] }]>("SELECT rules FROM ONLY quota_plan_revision:trial_v2;"))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(trialV2, "table")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.tables });
    expect(entLimit(trialV2, "field")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.fields });
    expect(entLimit(trialV2, "record")).toEqual({ kind: "finite", value: TRIAL_V2_LIMITS.records });

    const trialV3 = jsonify(
      (await db.query<[{ rules: unknown[] }]>("SELECT rules FROM ONLY quota_plan_revision:trial_v3;"))[0]?.rules,
    ) as Array<{ resource: string; selector: { kind: string; value: string }; limit: { kind: string; value?: number } }>;
    expect(entLimit(trialV3, "table")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.tables });
    expect(entLimit(trialV3, "field")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.fields });
    expect(entLimit(trialV3, "record")).toEqual({ kind: "finite", value: TRIAL_V3_LIMITS.records });
    for (const revision of ["max_v4", "trial_v4"]) {
      const [record] = await db.query<[{ revision: number; rules: unknown[] }]>(
        "SELECT revision, rules FROM ONLY type::record('quota_plan_revision', $revision);", { revision },
      );
      expect(record.revision).toBe(4);
      const rules = jsonify(record.rules) as Parameters<typeof entLimit>[0];
      expect(["table", "field", "record"].map((resource) => entLimit(rules, resource)?.value)).toEqual([20, 24, 5000]);
    }
  }, 30_000);
});
