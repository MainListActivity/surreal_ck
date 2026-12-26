import { env } from "../env";
import { getRootDatabaseSession } from "./root-connection";
import { retryAtomicConflict } from "./atomic-conflict-retry";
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

type PlanKey = SeedQuotaPlansResult["planKeys"][number];
type SeededRevision = {
  planKey: PlanKey;
  revisionKey: string;
  revision: number;
  templateKind: "commercial" | "trial" | "retention";
  rules: ReturnType<typeof commercialProductRules>;
  correlationId: string;
};

type SeededPlan = {
  planKey: PlanKey;
  displayName: string;
  visibility: "public" | "internal";
  activeRevisionKey: string;
};

function catalogForDeployment(): { plans: SeededPlan[]; revisions: SeededRevision[] } {
  const hosted = env.DEPLOYMENT_MODE !== "self-host";
  const specs = hosted ? PLAN_SPECS : [{
    planKey: SELF_HOSTED_PLAN_KEY, displayName: "自部署版", visibility: "internal", templateKind: "commercial",
  } as const];
  const plans = specs.map(({ planKey, displayName, visibility }) => ({
    planKey, displayName, visibility,
    activeRevisionKey: planKey === "max" ? MAX_V4_REVISION_KEY : `${planKey}_v1`,
  }));
  const revisions: SeededRevision[] = specs.map(({ planKey, templateKind }) => ({
    planKey, revisionKey: `${planKey}_v1`, revision: 1, templateKind,
    rules: commercialProductRules(planKey === SELF_HOSTED_PLAN_KEY
      ? { tables: "unlimited", fields: "unlimited", records: "unlimited" }
      : SEEDED_PLAN_LIMITS[planKey]),
    correlationId: `seed-plan-${planKey}-v1`,
  }));
  if (hosted) {
    const historical = [
      { planKey: "max", revisionKey: MAX_V2_REVISION_KEY, revision: 2, templateKind: "commercial", limits: MAX_V2_LIMITS },
      { planKey: "trial", revisionKey: TRIAL_V2_REVISION_KEY, revision: 2, templateKind: "trial", limits: TRIAL_V2_LIMITS },
      { planKey: "max", revisionKey: MAX_V3_REVISION_KEY, revision: 3, templateKind: "commercial", limits: MAX_V3_LIMITS },
      { planKey: "trial", revisionKey: TRIAL_V3_REVISION_KEY, revision: 3, templateKind: "trial", limits: TRIAL_V3_LIMITS },
      { planKey: "max", revisionKey: MAX_V4_REVISION_KEY, revision: 4, templateKind: "commercial", limits: MAX_V4_LIMITS },
      { planKey: "trial", revisionKey: TRIAL_V4_REVISION_KEY, revision: 4, templateKind: "trial", limits: TRIAL_V4_LIMITS },
    ] as const;
    for (const { planKey, revisionKey, revision, templateKind, limits } of historical) {
      revisions.push({ planKey, revisionKey, revision, templateKind, rules: commercialProductRules(limits),
        correlationId: `seed-plan-${planKey}-v${revision}` });
    }
  }
  return { plans, revisions };
}

// Validate catalog identities and final pointers, not current regenerated rule
// text against historical immutable rule rows. Existing historical revisions
// retain their original rules and attribution.
const VERIFY_CATALOG_SQL = `
  FOR $revision IN $revisions {
    LET $stored = (SELECT plan, revision, template_kind, rules FROM ONLY type::record("quota_plan_revision", $revision.revisionKey));
    IF $stored = NONE OR $stored.plan != type::record("quota_plan", $revision.planKey)
      OR $stored.revision != $revision.revision OR $stored.template_kind != $revision.templateKind
      OR array::len($stored.rules) = 0 {
      THROW "quota plan catalog revision is not ready";
    };
  };
  FOR $plan IN $plans {
    LET $stored = (SELECT plan_key, display_name, visibility, status, active_revision FROM ONLY type::record("quota_plan", $plan.planKey));
    IF $stored = NONE OR $stored.plan_key != $plan.planKey OR $stored.display_name != $plan.displayName
      OR $stored.visibility != $plan.visibility OR $stored.status != "active"
      OR $stored.active_revision != type::record("quota_plan_revision", $plan.activeRevisionKey) {
      THROW "quota plan catalog pointer is not ready";
    };
  };`;

async function getSeedDatabase(options: SeedQuotaPlansOptions) {
  const namespace = options.namespace ?? env.SURREAL_NS;
  const getDbSession = options.getDbSession ?? ((database: string, ns: string) => getRootDatabaseSession(database, ns));
  return getDbSession(SYSTEM_DATABASE, namespace);
}

/** Read-only readiness check for a startup that waited on another origin's lease. */
export async function assertQuotaPlansReady(options: SeedQuotaPlansOptions = {}): Promise<void> {
  const { plans, revisions } = catalogForDeployment();
  const systemDb = await getSeedDatabase(options);
  await retryAtomicConflict(() => systemDb.query(`BEGIN TRANSACTION;
${VERIFY_CATALOG_SQL}
COMMIT TRANSACTION;`, {
    plans, revisions: revisions.map(({ rules: _rules, ...identity }) => identity),
  }));
}

/** Prepare all immutable revisions before publishing final pointers in the same
 * transaction. The complete catalog is either visible together or not at all. */
export async function seedQuotaPlans(options: SeedQuotaPlansOptions = {}): Promise<SeedQuotaPlansResult> {
  const { plans, revisions } = catalogForDeployment();
  const createdBySubject = options.createdBySubject ?? "system:seed";
  const systemDb = await getSeedDatabase(options);
  await retryAtomicConflict(() => systemDb.query(`BEGIN TRANSACTION;
    FOR $plan IN $plans {
      LET $planId = type::record("quota_plan", $plan.planKey);
      LET $stored = (SELECT id FROM ONLY $planId);
      IF $stored = NONE {
        CREATE $planId CONTENT { plan_key: $plan.planKey, display_name: $plan.displayName, visibility: $plan.visibility, status: "active" };
      };
    };
    FOR $revision IN $revisions {
      LET $revisionId = type::record("quota_plan_revision", $revision.revisionKey);
      LET $stored = (SELECT id FROM ONLY $revisionId);
      IF $stored = NONE {
        CREATE $revisionId CONTENT {
          plan: type::record("quota_plan", $revision.planKey), revision: $revision.revision,
          template_kind: $revision.templateKind, rules: $revision.rules,
          created_by_subject: $createdBySubject, published_at: time::now(), correlation_id: $revision.correlationId
        };
      };
    };
    FOR $plan IN $plans {
      LET $planId = type::record("quota_plan", $plan.planKey);
      LET $stored = (SELECT display_name, visibility, status, active_revision FROM ONLY $planId);
      LET $active = type::record("quota_plan_revision", $plan.activeRevisionKey);
      IF $stored.display_name != $plan.displayName OR $stored.visibility != $plan.visibility
        OR $stored.status != "active" OR $stored.active_revision != $active {
        UPDATE $planId SET display_name = $plan.displayName, visibility = $plan.visibility,
          status = "active", active_revision = $active;
      };
    };
    ${VERIFY_CATALOG_SQL}
    COMMIT TRANSACTION;`, { plans, revisions, createdBySubject }));
  return { planKeys: plans.map(({ planKey }) => planKey) };
}
