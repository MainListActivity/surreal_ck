import { env } from "../env";
import { getRootDatabaseSession } from "./root-connection";
import {
  commercialProductRules,
  MAX_V2_LIMITS,
  MAX_V2_REVISION_KEY,
  MAX_V3_LIMITS,
  MAX_V3_REVISION_KEY,
  MAX_V4_LIMITS,
  MAX_V4_REVISION_KEY,
  SEEDED_PLAN_LIMITS,
  TRIAL_V2_LIMITS,
  TRIAL_V2_REVISION_KEY,
  TRIAL_V3_LIMITS,
  TRIAL_V3_REVISION_KEY,
  TRIAL_V4_LIMITS,
  TRIAL_V4_REVISION_KEY,
  type SeededPlanKey,
} from "./quota-plan-rules";

export type QuotaPlanSeedClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type SeedQuotaPlansOptions = {
  getDbSession?: (database: string, namespace: string) => Promise<QuotaPlanSeedClient>;
  namespace?: string;
  createdBySubject?: string;
};

export type SeedQuotaPlansResult = {
  planKeys: (SeededPlanKey | typeof SELF_HOSTED_PLAN_KEY)[];
};

const SYSTEM_DATABASE = "_system";
export const SELF_HOSTED_PLAN_KEY = "self_host";

const PLAN_SPECS: ReadonlyArray<{
  planKey: SeededPlanKey;
  displayName: string;
  visibility: "public" | "internal";
  templateKind: "commercial" | "trial" | "retention";
}> = [
  { planKey: "trial", displayName: "Trial", visibility: "public", templateKind: "trial" },
  { planKey: "plus", displayName: "Plus", visibility: "public", templateKind: "commercial" },
  { planKey: "pro", displayName: "Pro", visibility: "public", templateKind: "commercial" },
  { planKey: "max", displayName: "Max", visibility: "public", templateKind: "commercial" },
  {
    planKey: "retention",
    displayName: "Retention",
    visibility: "internal",
    templateKind: "retention",
  },
];

/**
 * Idempotently seed catalog plans and revision 1 for provisioning. Rules match
 * compiler coverage; values mirror legacy 020 tiers until product publishes
 * new immutable revisions.
 */
export async function seedQuotaPlans(
  options: SeedQuotaPlansOptions = {},
): Promise<SeedQuotaPlansResult> {
  const namespace = options.namespace ?? env.SURREAL_NS;
  const getDbSession = options.getDbSession
    ?? ((database: string, ns: string) => getRootDatabaseSession(database, ns));
  const createdBySubject = options.createdBySubject ?? "system:seed";
  const systemDb = await getDbSession(SYSTEM_DATABASE, namespace);

  const seedPlan = async (spec: {
    planKey: string;
    displayName: string;
    visibility: "public" | "internal";
    templateKind: "commercial" | "trial" | "retention";
  }, rules: ReturnType<typeof commercialProductRules>) => {

    await systemDb.query(
      `
        INSERT INTO quota_plan {
          id: type::record("quota_plan", $planKey),
          plan_key: $planKey,
          display_name: $displayName,
          visibility: $visibility,
          status: "active"
        }
        ON DUPLICATE KEY UPDATE
          display_name = $displayName,
          visibility = $visibility,
          status = "active";
      `,
      {
        planKey: spec.planKey,
        displayName: spec.displayName,
        visibility: spec.visibility,
      },
    );

    // Immutable revision: only insert when missing.
    await systemDb.query(
      `
        LET $existing = (
          SELECT VALUE id FROM type::record("quota_plan_revision", $revisionKey) LIMIT 1
        );
        IF array::len($existing) = 0 {
          CREATE type::record("quota_plan_revision", $revisionKey) CONTENT {
            plan: type::record("quota_plan", $planKey),
            revision: 1,
            template_kind: $templateKind,
            rules: $rules,
            created_by_subject: $createdBySubject,
            published_at: time::now(),
            correlation_id: $correlationId
          };
        };
        UPDATE type::record("quota_plan", $planKey) SET
          active_revision = type::record("quota_plan_revision", $revisionKey);
      `,
      {
        planKey: spec.planKey,
        revisionKey: `${spec.planKey}_v1`,
        templateKind: spec.templateKind,
        rules,
        createdBySubject,
        correlationId: `seed-plan-${spec.planKey}-v1`,
      },
    );
  };

  if (env.DEPLOYMENT_MODE === "self-host") {
    await seedPlan({ planKey: SELF_HOSTED_PLAN_KEY, displayName: "自部署版", visibility: "internal", templateKind: "commercial" },
      commercialProductRules({ tables: "unlimited", fields: "unlimited", records: "unlimited" }));
    return { planKeys: [SELF_HOSTED_PLAN_KEY] };
  }
  for (const spec of PLAN_SPECS) {
    await seedPlan(spec, commercialProductRules(SEEDED_PLAN_LIMITS[spec.planKey]));
  }

  // 历史修订供既有订阅与审计引用。Max 默认供给指向最新修订，试用按产品配置显式引用修订。
  const seedImmutableRevision = async (opts: {
    planKey: "max" | "trial";
    revisionKey: string;
    revision: number;
    templateKind: "commercial" | "trial";
    limits: { tables: number; fields: number; records: number };
    correlationId: string;
    updateActiveRevision?: boolean;
  }) => {
    const updateSql = opts.updateActiveRevision
      ? `
      UPDATE type::record("quota_plan", "${opts.planKey}") SET
        active_revision = type::record("quota_plan_revision", $revisionKey);`
      : "";
    await systemDb.query(
      `
      LET $existing = (
        SELECT VALUE id FROM type::record("quota_plan_revision", $revisionKey) LIMIT 1
      );
      IF array::len($existing) = 0 {
        CREATE type::record("quota_plan_revision", $revisionKey) CONTENT {
          plan: type::record("quota_plan", "${opts.planKey}"),
          revision: ${opts.revision},
          template_kind: "${opts.templateKind}",
          rules: $rules,
          created_by_subject: $createdBySubject,
          published_at: time::now(),
          correlation_id: $correlationId
        };
      };${updateSql}
    `,
      {
        revisionKey: opts.revisionKey,
        rules: commercialProductRules(opts.limits),
        createdBySubject,
        correlationId: opts.correlationId,
      },
    );
  };

  await seedImmutableRevision({
    planKey: "max",
    revisionKey: MAX_V2_REVISION_KEY,
    revision: 2,
    templateKind: "commercial",
    limits: MAX_V2_LIMITS,
    correlationId: "seed-plan-max-v2",
    updateActiveRevision: true,
  });

  await seedImmutableRevision({
    planKey: "trial",
    revisionKey: TRIAL_V2_REVISION_KEY,
    revision: 2,
    templateKind: "trial",
    limits: TRIAL_V2_LIMITS,
    correlationId: "seed-plan-trial-v2",
  });

  await seedImmutableRevision({
    planKey: "max",
    revisionKey: MAX_V3_REVISION_KEY,
    revision: 3,
    templateKind: "commercial",
    limits: MAX_V3_LIMITS,
    correlationId: "seed-plan-max-v3",
    updateActiveRevision: true,
  });

  await seedImmutableRevision({
    planKey: "trial",
    revisionKey: TRIAL_V3_REVISION_KEY,
    revision: 3,
    templateKind: "trial",
    limits: TRIAL_V3_LIMITS,
    correlationId: "seed-plan-trial-v3",
  });

  await seedImmutableRevision({
    planKey: "max",
    revisionKey: MAX_V4_REVISION_KEY,
    revision: 4,
    templateKind: "commercial",
    limits: MAX_V4_LIMITS,
    correlationId: "seed-plan-max-v4",
    updateActiveRevision: true,
  });

  await seedImmutableRevision({
    planKey: "trial",
    revisionKey: TRIAL_V4_REVISION_KEY,
    revision: 4,
    templateKind: "trial",
    limits: TRIAL_V4_LIMITS,
    correlationId: "seed-plan-trial-v4",
  });

  return { planKeys: PLAN_SPECS.map((spec) => spec.planKey) };
}
