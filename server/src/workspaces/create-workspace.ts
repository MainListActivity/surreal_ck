import {
  loadTemplateScripts as loadTemplateScriptsDefault,
  type WorkspaceTemplateScript,
} from "@surreal-ck/shared/workspace-template";
import {
  loadTemplatePackScripts as loadTemplatePackScriptsDefault,
  type TemplatePackScript,
} from "@surreal-ck/shared/template-packs";
import {
  LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
  selectContinuousEligibleMigrations,
} from "@surreal-ck/shared/workspace-migration-manifest";
import { NATIVE_QUOTA_EXPECTED_CONTRACT } from "@surreal-ck/shared/native-quota";
import { DateTime, StringRecordId } from "surrealdb";
import { env } from "../env";
import { withRootDatabaseSessions } from "../db/root-connection";
import { toSurrealNone, toIsoDateTimeString } from "../db/surreal-values";
import { isRuntimeWorkspaceMigration, materializeWorkspaceMigrationSql } from "../db/workspace-migration-execution";
import { AtomicConflictTimeout, isAtomicConflict, retryAtomicConflict } from "../db/atomic-conflict-retry";
import {
  SurrealNativeQuotaClient,
  type NativeQuotaClient,
} from "../db/native-quota/client";
import type { IdpTokenScopeAdapter } from "./idp-scope-adapter";
import { createIdpTokenScopeAdapter } from "./idp-scope-adapter";
import {
  runProvisioningQuotaSaga,
  type ExplicitResourceSource,
  type ProvisioningControlPlane,
  type ProvisioningPlanLookup,
  type ProvisioningStage,
  type ProvisioningWorkspaceRecord,
} from "./provisioning-saga";
import { evaluateWorkspaceScopeGate } from "./scope-gate";
import { WorkspaceProvisioningConflict } from "./provisioning-conflict";
import { runTrialDeliveryStage, trialStageQuery, TrialDeliveryStageError } from "./pro-trial-delivery-stage";
import type { EntitlementBaseCandidate, EntitlementPlanRevision } from "../quota/entitlement-resolver";
import type { ProductQuotaRule } from "@surreal-ck/shared/native-quota";

export type CreateWorkspaceClient = {
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};

export type CreateWorkspaceSessionFactory = (
  database: string,
  namespace: string,
) => Promise<CreateWorkspaceClient>;

export type CreateWorkspaceInput = {
  subject: string;
  /**
   * 当前用户 access token，用于建簿完成后立刻换发带 workspace scope 的新 token。
   * 运营代办开通（/api/ops/invitations）拿不到目标用户会话，缺省时跳过
   * scope 换发：workspace 已 active + 成员索引就绪，用户登录后走常规 scope
   * 交换即可进入。
   */
  subjectToken?: string;
  email: string;
  name: string;
  slug: string;
  /** Explicit resource source; Plus is never implicit. */
  resourceSource: ExplicitResourceSource;
};

export type CreateWorkspaceResult =
  | {
      kind: "created";
      slug: string;
      dbName: string;
      /** subjectToken 缺省（代办开通）时为 null。 */
      accessToken: string | null;
      expiresIn: number | null;
    }
  | {
      kind: "slug-conflict";
    }
  | {
      kind: "no-resource-source";
      code: string;
      message: string;
    }
  | {
      kind: "provisioning_error";
      code: string;
      message: string;
      slug: string;
      dbName: string;
    }
  | {
      kind: "scope-update-failed";
      slug: string;
      dbName: string;
    };

export interface WorkspaceCreator {
  createWorkspace(input: CreateWorkspaceInput): Promise<CreateWorkspaceResult>;
}

export type CreateWorkspaceCreatorOptions = {
  getDbSession?: CreateWorkspaceSessionFactory;
  idpTokenScopeAdapter?: IdpTokenScopeAdapter;
  loadTemplateScripts?: () => Promise<WorkspaceTemplateScript[]>;
  loadTemplatePackScripts?: () => Promise<TemplatePackScript[]>;
  generateId?: () => string;
  namespace?: string;
  nativeQuotaClient?: NativeQuotaClient;
  engineCapabilities?: readonly string[];
  controlPlane?: ProvisioningControlPlane;
  deliverTrial?: (input: { workspaceId: string; dbName: string; subject: string; trial: NonNullable<ExplicitResourceSource["trial"]> }) => Promise<void>;
};

const SYSTEM_DATABASE = "_system";
const MAX_DB_NAME_ATTEMPTS = 5;
const PROVISIONING_QUERY_TIMEOUT_MS = 30_000;
const PROVISIONING_MAX_ATTEMPTS = 6;
// 仅批处理已验证可共用事务的内置迁移；新增迁移先沿用独立执行路径。
const LAST_BATCHABLE_TEMPLATE_VERSION = 91;
// 保留 001 的检查点先于 002：原有流程会先隐式创建 schema_version 表。
const FIRST_BATCHABLE_TEMPLATE_VERSION = 2;
// 084 删除 081 创建的索引，必须在索引定义已提交后单独执行。
const REMOVE_DISTRIBUTION_INDEX_MIGRATION_VERSION = 84;
const MAX_TEMPLATE_BATCH_MIGRATIONS = 10;
const MAX_TEMPLATE_BATCH_DDL_STATEMENTS = 200;
const READ_TEMPLATE_CHECKPOINT = "SELECT version, applied_at FROM schema_version:current;";
const WRITE_TEMPLATE_CHECKPOINT =
  "UPSERT schema_version:current CONTENT { version: $version, applied_at: time::now() };";
const REQUIRE_TEMPLATE_CHECKPOINT = `
  IF (SELECT VALUE applied_at FROM ONLY schema_version:current WHERE version = $previousVersion) != $previousAppliedAt {
    THROW "workspace template checkpoint changed";
  };`;
const FENCE_TEMPLATE_BATCH = `
  UPDATE schema_version:current SET applied_at = time::now()
  WHERE version = $previousVersion AND applied_at = $previousAppliedAt RETURN AFTER;`;

function countTemplateDdl(sql: string): number {
  // 内置模板的 DDL 关键字独占其语句首行；嵌套定义也计入预算。
  return [...sql.matchAll(/^\s*(?:DEFINE|ALTER|REMOVE|REBUILD)\b/gim)].length;
}

export async function runProvisioningTransaction(
  db: CreateWorkspaceClient,
  sql: string,
  params?: Record<string, unknown>,
  maxAttempts?: number,
): Promise<unknown> {
  return retryAtomicConflict(() => db.query(sql, params), undefined, maxAttempts, PROVISIONING_QUERY_TIMEOUT_MS);
}

async function compensateProvisioningConflict(
  systemDb: CreateWorkspaceClient,
  workspace: ProvisioningWorkspaceRecord,
  ownsDatabase: boolean,
  trial?: ExplicitResourceSource["trial"],
) {
  const { dbName } = workspace;
  if (!/^ws_[a-z0-9_]+$/u.test(dbName)) throw new Error("invalid provisioning database name");
  // 复用测试拆除的 DELETE 豁免，但标记与 workspace 一起在同一事务中消失，不会被 reaper 看到。
  await runProvisioningTransaction(systemDb, `
    BEGIN TRANSACTION;
    IF $trialClaim != NONE {
      LET $claims = (UPDATE $trialClaim SET lease = $trialLease
        WHERE lease = $trialLease AND lease_until > time::now() AND state = "provisioning" RETURN AFTER);
      IF array::len($claims) != 1 {
        THROW "trial-provisioning-compensation-fence-lost";
      };
    };
    LET $claimed = (UPDATE $workspace SET test_expires_at = time::now()
      WHERE status INSIDE ["provisioning", "provisioning_error"] AND db_name = $dbName
        AND (provisioning_stage = NONE OR provisioning_stage != "completed") RETURN AFTER);
    IF array::len($claimed) != 1 { THROW "workspace-provisioning-compensation-fence-lost"; };
    ${ownsDatabase ? `REMOVE DATABASE IF EXISTS ${dbName};` : ""}
    DELETE user_workspace_index WHERE workspace = $workspace;
    DELETE content_grant WHERE workspace = $workspace;
    DELETE workspace_product_entitlement WHERE workspace = $workspace;
    DELETE product_entitlement_audit WHERE workspace = $workspace;
    DELETE quota_materialization_operation WHERE workspace = $workspace;
    DELETE entitlement_operation WHERE workspace = $workspace;
    DELETE quota_policy_projection WHERE workspace = $workspace;
    DELETE resource_entitlement WHERE workspace = $workspace;
    DELETE workspace_quota_runtime WHERE workspace = $workspace;
    DELETE quota_subscription_item WHERE workspace = $workspace;
    DELETE $subscription;
    DELETE $workspace;
    COMMIT TRANSACTION;
  `, {
    workspace: workspace.id,
    dbName,
    subscription: new StringRecordId(`quota_subscription:provision_${dbName}`),
    trialClaim: toSurrealNone(trial ? new StringRecordId(trial.claimId) : null),
    trialLease: toSurrealNone(trial?.leaseId),
  });
}

type ProvisioningReservation = {
  workspace?: ProvisioningWorkspaceRecord;
  ownsDatabase: boolean;
  trialDeliveryStarted?: boolean;
};

function defaultGenerateId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function rowCount(result: unknown): number {
  const rows = Array.isArray(result) ? result[0] : undefined;
  return Array.isArray(rows) ? rows.length : 0;
}

function firstRow(result: unknown): Record<string, unknown> | null {
  const rows = Array.isArray(result) ? result[0] : undefined;
  const row = Array.isArray(rows) ? rows[0] : rows;
  return typeof row === "object" && row !== null
    ? (row as Record<string, unknown>)
    : null;
}

function makeWorkspaceDbName(id: string): string {
  const dbName = `ws_${id}`;
  if (!/^[a-z0-9_]+$/.test(dbName)) {
    throw new Error("generated workspace db name is invalid");
  }
  return dbName;
}

function asRecordId(value: unknown, fallback: string): StringRecordId {
  if (value instanceof StringRecordId) return value;
  if (typeof value === "string" && value.length > 0) {
    return new StringRecordId(value);
  }
  if (typeof value === "object" && value !== null && "toString" in value) {
    return new StringRecordId(String(value));
  }
  return new StringRecordId(fallback);
}

function provisioningWorkspaceFromRow(
  row: Record<string, unknown>,
  fallback: {
    dbName: string;
    slug: string;
    name: string;
    ownerSubject: string;
  },
): ProvisioningWorkspaceRecord {
  const status =
    row.status === "active" || row.status === "provisioning_error"
      ? row.status
      : "provisioning";
  const quotaMigrationState =
    row.quota_migration_state === "native_applied"
    || row.quota_migration_state === "native_policy_active"
    || row.quota_migration_state === "native_verified"
    || row.quota_migration_state === "cleanup_done"
      ? row.quota_migration_state
      : "not_started";
  return {
    id: asRecordId(row.id, `workspace:${fallback.dbName}`),
    dbName: typeof row.db_name === "string" ? row.db_name : fallback.dbName,
    slug: typeof row.slug === "string" ? row.slug : fallback.slug,
    name: typeof row.name === "string" ? row.name : fallback.name,
    ownerSubject:
      typeof row.owner_subject === "string"
        ? row.owner_subject
        : fallback.ownerSubject,
    status,
    stage:
      typeof row.provisioning_stage === "string"
        ? (row.provisioning_stage as ProvisioningStage)
        : "reserved",
    quotaMigrationState,
    desiredEntitlement:
      row.desired_entitlement === undefined
        ? undefined
        : asRecordId(row.desired_entitlement, "resource_entitlement:unknown"),
    appliedEntitlement:
      row.applied_entitlement === undefined
        ? undefined
        : asRecordId(row.applied_entitlement, "resource_entitlement:unknown"),
    desiredQuotaProjection:
      row.desired_quota_projection === undefined
        ? undefined
        : asRecordId(row.desired_quota_projection, "quota_policy_projection:unknown"),
    appliedQuotaProjection:
      row.applied_quota_projection === undefined
        ? undefined
        : asRecordId(row.applied_quota_projection, "quota_policy_projection:unknown"),
    legacyCleanupAfter:
      row.legacy_cleanup_after instanceof DateTime
        ? row.legacy_cleanup_after
        : typeof row.legacy_cleanup_after === "string"
          ? new DateTime(row.legacy_cleanup_after)
          : undefined,
  };
}

function createSurrealControlPlane(
  systemDb: CreateWorkspaceClient,
  trial?: ExplicitResourceSource["trial"],
): ProvisioningControlPlane {
  return {
    async reserveWorkspace(input) {
      const fallback = {
        dbName: input.dbName,
        slug: input.slug,
        name: input.name,
        ownerSubject: input.ownerSubject,
      };
      const loadExistingBySlug = async () =>
        firstRow(
          await systemDb.query(
            `
              SELECT *
              FROM workspace
              WHERE slug = $slug
              LIMIT 1;
            `,
            { slug: input.slug },
          ),
        );

      try {
        const existing = await loadExistingBySlug();
        if (existing) {
          if (
            existing.owner_subject === input.ownerSubject
            && (
              existing.status === "provisioning"
              || existing.status === "provisioning_error"
            )
          ) {
            return {
              kind: "reserved",
              workspace: provisioningWorkspaceFromRow(existing, fallback),
              resumed: true,
            };
          }
          return { kind: "slug-conflict" };
        }

        // 创建者是未到期的测试主体 → workspace 带同样的到期时间，reaper 统一回收。
        const testSubjectRows = await systemDb.query(
          `SELECT expires_at, origin FROM test_subject WHERE subject = $subject LIMIT 1;`,
          { subject: input.ownerSubject },
        );
        const testSubjectExpiry = (firstRow(testSubjectRows) as
          { expires_at?: string; origin?: string } | undefined) ?? null;

        const dbNameResult = await systemDb.query(
          "SELECT VALUE id FROM workspace WHERE db_name = $dbName LIMIT 1;",
          { dbName: input.dbName },
        );
        if (rowCount(dbNameResult) > 0) return { kind: "db-name-conflict" };

        const result = await runProvisioningTransaction(systemDb,
          `
            CREATE ONLY workspace CONTENT {
              db_name: $dbName,
              owner_subject: $subject,
              slug: $slug,
              name: $name,
              status: "provisioning",
              provisioning_stage: "reserved",
              quota_migration_state: "not_started",
              test_expires_at: $testExpiresAt,
              test_origin: $testOrigin
            };
          `,
          {
            dbName: input.dbName,
            subject: input.ownerSubject,
            slug: input.slug,
            name: input.name,
            testExpiresAt: toSurrealNone(testSubjectExpiry?.expires_at ?? null),
            testOrigin: toSurrealNone(testSubjectExpiry?.origin ?? null),
          },
        );
        const row = firstRow(result);
        if (!row) {
          throw new Error("workspace reserve returned no row");
        }
        return {
          kind: "reserved",
          workspace: provisioningWorkspaceFromRow(row, fallback),
          resumed: false,
        };
      } catch (cause) {
        if (isSlugConflict(cause)) {
          const existing = await loadExistingBySlug();
          if (
            existing?.owner_subject === input.ownerSubject
            && (
              existing.status === "provisioning"
              || existing.status === "provisioning_error"
            )
          ) {
            return {
              kind: "reserved",
              workspace: provisioningWorkspaceFromRow(existing, fallback),
              resumed: true,
            };
          }
          return { kind: "slug-conflict" };
        }
        if (isDbNameConflict(cause)) return { kind: "db-name-conflict" };
        throw cause;
      }
    },

    async loadPlan(planKey, revisionId) {
      const result = await systemDb.query(
        `
          SELECT id, active_revision
          FROM quota_plan
          WHERE plan_key = $planKey AND status = "active"
          LIMIT 1;
        `,
        { planKey },
      );
      const planRow = firstRow(result);
      // 套餐不存在一律拒绝——即使给了 revisionId 也不能用别的套餐的修订顶上。
      if (!planRow) return null;

      const revisionResult = await systemDb.query(
        "SELECT * FROM ONLY $revision;",
        { revision: revisionId ? new StringRecordId(revisionId) : planRow.active_revision },
      );
      const revisionRow = firstRow(revisionResult);
      if (!revisionRow) return null;
      // 修订必须属于该套餐：修订缺 plan 链接或指向别的套餐都按 plan not found 处理。
      const revisionPlanId = (revisionRow.plan as { toString(): string } | undefined)?.toString();
      if (revisionPlanId !== String(planRow.id)) return null;

      const planRevision: EntitlementPlanRevision = {
        id: asRecordId(revisionRow.id, `quota_plan_revision:${planKey}_v1`),
        template_kind: revisionRow.template_kind as EntitlementPlanRevision["template_kind"],
        rules: (revisionRow.rules ?? []) as ProductQuotaRule[],
      };
      const lookup: ProvisioningPlanLookup = {
        planRevision,
        rules: planRevision.rules,
      };
      return lookup;
    },

    async persistResourceSource(input) {
      const loadExistingCandidate = async (): Promise<EntitlementBaseCandidate | null> => {
        const itemResult = await systemDb.query(
          `
            SELECT * FROM quota_subscription_item
            WHERE workspace = $workspace
              AND status = "active"
            LIMIT 1;
          `,
          { workspace: input.workspace.id },
        );
        const itemRow = firstRow(itemResult);
        if (!itemRow) return null;
        if (
          asRecordId(
            itemRow.plan_revision,
            "quota_plan_revision:unknown",
          ).toString() !== input.planRevision.id.toString()
        ) {
          throw new Error(
            "existing provisioning source does not match requested plan revision",
          );
        }
        const subResult = await systemDb.query(
          "SELECT * FROM ONLY $subscription;",
          { subscription: itemRow.subscription },
        );
        const subRow = firstRow(subResult);
        if (!subRow) {
          throw new Error("provisioning subscription item has no subscription");
        }
        if (input.trial && (
          String(subRow.billing_account) !== input.trial.billingAccountId
          || subRow.status !== "trialing"
          || String(itemRow.product_plan_revision) !== input.trial.productRevisionId
          || toIsoDateTimeString(subRow.trial_start) !== input.trial.startsAt
          || toIsoDateTimeString(subRow.trial_end) !== input.trial.endsAt
          || toIsoDateTimeString(itemRow.effective_until) !== input.trial.endsAt
        )) throw new Error("existing-trial-source-does-not-match-claim");
        const asOptionalDateTime = (value: unknown): DateTime | undefined => {
          if (value instanceof DateTime) return value;
          if (typeof value === "string") return new DateTime(value);
          return undefined;
        };
        return {
          subscription: {
            id: asRecordId(subRow.id, "quota_subscription:unknown"),
            billing_account: asRecordId(
              subRow.billing_account,
              "billing_account:unknown",
            ),
            source:
              subRow.source as EntitlementBaseCandidate["subscription"]["source"],
            status:
              subRow.status as EntitlementBaseCandidate["subscription"]["status"],
            trial_start: asOptionalDateTime(subRow.trial_start),
            trial_end: asOptionalDateTime(subRow.trial_end),
          },
          item: {
            id: asRecordId(itemRow.id, "quota_subscription_item:unknown"),
            subscription: asRecordId(
              itemRow.subscription,
              "quota_subscription:unknown",
            ),
            workspace: input.workspace.id,
            plan_revision: input.planRevision.id,
            status: "active",
            effective_from:
              asOptionalDateTime(itemRow.effective_from) ?? DateTime.now(),
            effective_until: asOptionalDateTime(itemRow.effective_until),
          },
          planRevision: input.planRevision,
        };
      };

      const existing = await loadExistingCandidate();
      if (existing) return existing;

      const accountKey = `personal:${input.ownerSubject}`;
      if (input.sourceKind === "trial" && !input.trial) throw new Error("explicit-pro-trial-claim-required");
      const subscriptionSource =
        input.sourceKind === "trial"
          ? "manual"
          : input.sourceKind === "paid"
            ? "provider"
            : input.sourceKind;

      await runProvisioningTransaction(systemDb,
        `
          BEGIN TRANSACTION;

          LET $billing = IF $billingAccount != NONE {
            SELECT * FROM ONLY $billingAccount
          } ELSE { (
            INSERT INTO billing_account {
              account_key: $accountKey,
              name: $accountName,
              kind: "personal",
              status: "active"
            }
            ON DUPLICATE KEY UPDATE
              name = $accountName,
              status = "active"
          )[0] };

          IF $billingAccount = NONE { INSERT INTO billing_account_member {
            billing_account: $billing.id,
            subject: $subject,
            role: "owner",
            status: "active"
          }
          ON DUPLICATE KEY UPDATE role = "owner", status = "active"; };

          LET $subscription = CREATE ONLY type::record(
            "quota_subscription",
            $subscriptionKey
          ) CONTENT {
            billing_account: $billing.id,
            source: $subscriptionSource,
            status: $subscriptionStatus,
            revision: 1,
            trial_start: $trialStart,
            trial_end: $trialEnd,
            correlation_id: $correlationId
          };

          CREATE ONLY type::record(
            "quota_subscription_item",
            $itemKey
          ) CONTENT {
            subscription: $subscription.id,
            workspace: $workspace,
            plan_revision: $planRevision,
            product_plan_revision: $productRevision,
            effective_until: $trialEnd,
            revision: 1,
            status: "active",
            effective_from: $effectiveAt,
            correlation_id: $correlationId,
            causation_id: $correlationId
          };

          COMMIT TRANSACTION;
        `,
        {
          billingAccount: toSurrealNone(input.trial ? new StringRecordId(input.trial.billingAccountId) : null),
          productRevision: toSurrealNone(input.trial ? new StringRecordId(input.trial.productRevisionId) : null),
          accountKey,
          accountName: input.email || input.ownerSubject,
          subject: input.ownerSubject,
          subscriptionSource,
          subscriptionStatus: input.sourceKind === "trial" ? "trialing" : "active",
          trialStart:
            input.trial ? new DateTime(input.trial.startsAt) : undefined,
          trialEnd: input.trial ? new DateTime(input.trial.endsAt) : undefined,
          effectiveAt: input.trial ? new DateTime(input.trial.startsAt) : input.effectiveAt,
          correlationId: input.correlationId,
          subscriptionKey: `provision_${input.workspace.dbName}`,
          itemKey: `provision_${input.workspace.dbName}`,
          workspace: input.workspace.id,
          planRevision: input.planRevision.id,
        },
      );

      const persisted = await loadExistingCandidate();
      if (!persisted) {
        throw new Error("failed to persist subscription item for provisioning");
      }
      return persisted;
    },

    async persistEntitlementAndProjection(input) {
      const entitlement = input.entitlement;
      const projection = input.projection;
      const existingResult = await systemDb.query(
        `
          SELECT id FROM ONLY $entitlementId;
          SELECT id, canonical_digest FROM ONLY $projectionId;
        `,
        {
          entitlementId: entitlement.id,
          projectionId: projection.id,
        },
      );
      const existingEntitlementRows = Array.isArray(existingResult)
        ? existingResult[0]
        : undefined;
      const existingProjectionRows = Array.isArray(existingResult)
        ? existingResult[1]
        : undefined;
      const existingEntitlement = Array.isArray(existingEntitlementRows)
        ? existingEntitlementRows[0]
        : existingEntitlementRows;
      const existingProjection = Array.isArray(existingProjectionRows)
        ? existingProjectionRows[0]
        : existingProjectionRows;
      if (existingEntitlement && existingProjection) {
        if (
          typeof existingProjection === "object"
          && existingProjection !== null
          && "canonical_digest" in existingProjection
          && existingProjection.canonical_digest
            !== projection.canonical_digest
        ) {
          throw new Error(
            "existing provisioning projection digest does not match",
          );
        }
        return {
          entitlementId: entitlement.id,
          projectionId: projection.id,
        };
      }
      if (existingEntitlement || existingProjection) {
        throw new Error(
          "partial provisioning entitlement/projection state requires operator repair",
        );
      }

      await runProvisioningTransaction(systemDb,
        `
          BEGIN TRANSACTION;

            CREATE $entitlementId CONTENT $entitlement;
            CREATE $projectionId CONTENT $projection;
            CREATE entitlement_operation CONTENT {
              workspace: $workspace,
              operation_kind: "workspace_provisioning",
              outcome: "succeeded",
              entitlement: $entitlementId,
              projection: $projectionId,
              idempotency_key: $idempotencyKey,
              actor_kind: "system",
              actor_subject: $actor,
              effective_at: time::now(),
              correlation_id: $correlationId,
              causation_id: $causationId
            };
            LET $runtime = (
              SELECT VALUE id
              FROM workspace_quota_runtime
              WHERE workspace = $workspace
              LIMIT 1
            )[0];
            IF $runtime = NONE {
              CREATE workspace_quota_runtime CONTENT {
                workspace: $workspace,
                sync_state: "pending",
                service_mode: $serviceMode,
                quota_compliance: "unknown",
                capacity_state: "unknown",
                auto_reconcile: true,
                usage_trusted: false
              };
            } ELSE {
              UPDATE $runtime SET
                sync_state = "pending",
                service_mode = $serviceMode,
                auto_reconcile = true;
            };
            UPDATE $workspace SET
              desired_entitlement = $entitlementId,
              desired_quota_projection = $projectionId;

          COMMIT TRANSACTION;
        `,
        {
          entitlementId: entitlement.id,
          projectionId: projection.id,
          entitlement: {
            workspace: entitlement.workspace,
            revision: entitlement.revision,
            source_type: entitlement.source_type,
            subscription_item: entitlement.subscription_item,
            plan_revision: entitlement.plan_revision,
            override_revision: entitlement.override_revision,
            service_mode: entitlement.service_mode,
            rules: entitlement.rules,
            source_digest: entitlement.source_digest,
            effective_at: entitlement.effective_at,
            effective_until: entitlement.effective_until,
            correlation_id: entitlement.correlation_id,
            causation_id: entitlement.causation_id,
          },
          projection: {
            workspace: projection.workspace,
            entitlement: projection.entitlement,
            revision: projection.revision,
            compiler_version: projection.compiler_version,
            native_capability: projection.native_capability,
            native_contract_major: projection.native_contract_major,
            info_format_version: projection.info_format_version,
            rules: projection.rules,
            rule_labels: projection.rule_labels,
            canonical_digest: projection.canonical_digest,
            correlation_id: projection.correlation_id,
            causation_id: projection.causation_id,
          },
          workspace: input.workspace.id,
          idempotencyKey: `provision:${input.workspace.dbName}:${projection.id.toString()}`,
          actor: input.workspace.ownerSubject,
          correlationId: input.correlationId,
          causationId: entitlement.id.toString(),
          serviceMode: entitlement.service_mode,
        },
      );

      return {
        entitlementId: entitlement.id,
        projectionId: projection.id,
      };
    },

    async markStage(input) {
      await runProvisioningTransaction(systemDb,
        `
          BEGIN;
          IF $activateTrial {
            LET $claim = (SELECT * FROM ONLY $trialClaim);
            IF $claim = NONE OR $claim.lease != $trialLease OR $claim.lease_until <= time::now() OR $claim.ends_at <= time::now() {
              THROW "trial-activation-fence-lost";
            };
            LET $authorized = (SELECT id FROM billing_account_member WHERE billing_account = $claim.billing_account
              AND subject = $claim.subject AND status = "active" AND role INSIDE ["owner", "admin"]
              AND billing_account.status = "active"
              AND billing_account IN (SELECT VALUE billing_account FROM pro_trial_eligibility WHERE enabled = true) LIMIT 1)[0];
            IF $authorized = NONE { THROW "trial-billing-authority-revoked"; };
          };
          UPDATE $workspace SET
            provisioning_stage = $stage,
            status = IF $status = NONE THEN status ELSE $status END,
            quota_migration_state = IF $quotaMigrationState = NONE THEN quota_migration_state ELSE $quotaMigrationState END,
            provisioning_error_code = $errorCode,
            provisioning_error = $error,
            desired_entitlement = IF $desiredEntitlement = NONE THEN desired_entitlement ELSE $desiredEntitlement END,
            applied_entitlement = IF $appliedEntitlement = NONE THEN applied_entitlement ELSE $appliedEntitlement END,
            desired_quota_projection = IF $desiredQuotaProjection = NONE THEN desired_quota_projection ELSE $desiredQuotaProjection END,
            applied_quota_projection = IF $appliedQuotaProjection = NONE THEN applied_quota_projection ELSE $appliedQuotaProjection END,
            legacy_cleanup_after = IF $legacyCleanupAfter = NONE THEN legacy_cleanup_after ELSE $legacyCleanupAfter END,
            updated_at = time::now();
          IF $activateTrial {
            UPDATE $trialClaim SET state = "active", lease = NONE, lease_until = NONE;
          };
          COMMIT;
        `,
        {
          activateTrial: Boolean(trial && input.stage === "completed" && input.status === "active"),
          trialClaim: toSurrealNone(trial ? new StringRecordId(trial.claimId) : null),
          trialLease: toSurrealNone(trial?.leaseId),
          workspace: input.workspaceId,
          stage: input.stage,
          status: toSurrealNone(input.status),
          quotaMigrationState: toSurrealNone(input.quotaMigrationState),
          errorCode: toSurrealNone(input.errorCode),
          error: toSurrealNone(input.error),
          desiredEntitlement: toSurrealNone(input.desiredEntitlement),
          appliedEntitlement: toSurrealNone(input.appliedEntitlement),
          desiredQuotaProjection: toSurrealNone(input.desiredQuotaProjection),
          appliedQuotaProjection: toSurrealNone(input.appliedQuotaProjection),
          legacyCleanupAfter: toSurrealNone(input.legacyCleanupAfter),
        },
      );
    },

    async markAppliedFromNative(input) {
      await runProvisioningTransaction(systemDb,
        `
          BEGIN;
          UPDATE $workspace SET
            applied_entitlement = $entitlementId,
            applied_quota_projection = $projectionId,
            desired_entitlement = $entitlementId,
            desired_quota_projection = $projectionId,
            updated_at = time::now();
          LET $runtime = (
            SELECT VALUE id
            FROM workspace_quota_runtime
            WHERE workspace = $workspace
            LIMIT 1
          )[0];
          IF $runtime = NONE {
            CREATE workspace_quota_runtime CONTENT {
              workspace: $workspace,
              sync_state: "in_sync",
              service_mode: "standard",
              quota_compliance: "compliant",
              capacity_state: "normal",
              auto_reconcile: true,
              last_native_audit_at: time::now(),
              native_observed_at: time::now(),
              native_observed_generation: $generation,
              native_observed_digest: $digest,
              ledger_state: $ledgerState,
              usage_trusted: $usageTrusted
            };
          } ELSE {
            UPDATE $runtime SET
              sync_state = "in_sync",
              service_mode = "standard",
              quota_compliance = "compliant",
              capacity_state = "normal",
              auto_reconcile = true,
              last_native_audit_at = time::now(),
              native_observed_at = time::now(),
              native_observed_generation = $generation,
              native_observed_digest = $digest,
              ledger_state = $ledgerState,
              usage_trusted = $usageTrusted;
          };
          COMMIT;
        `,
        {
          workspace: input.workspaceId,
          entitlementId: input.entitlementId,
          projectionId: input.projectionId,
          generation: toSurrealNone(input.generation),
          digest: input.digest,
          ledgerState: input.ledgerState,
          usageTrusted: input.usageTrusted,
        },
      );
    },

    async createPhysicalDatabase(dbName, resumed) {
      try {
        const guard = resumed ? " IF NOT EXISTS" : "";
        await runProvisioningTransaction(systemDb, `DEFINE DATABASE${guard} ${dbName};`);
        return { kind: "created" };
      } catch (cause) {
        if (cause instanceof AtomicConflictTimeout) throw cause;
        if (isDbNameConflict(cause)) return { kind: "db-name-conflict" };
        throw new Error(`workspace database create failed for ${dbName}`, { cause });
      }
    },

    async dropPhysicalDatabase(dbName) {
      await dropWorkspaceDatabase(systemDb, dbName);
    },

    async releaseReservation(workspace) {
      await systemDb.query(
        `
          DELETE user_workspace_index WHERE workspace = $workspace;
          DELETE $workspace;
        `,
        { workspace: workspace.id },
      );
    },
  };
}

export function createWorkspaceCreator(
  options: CreateWorkspaceCreatorOptions = {},
): WorkspaceCreator {
  const idpTokenScopeAdapter =
    options.idpTokenScopeAdapter ?? createIdpTokenScopeAdapter();
  const loadScripts =
    options.loadTemplateScripts
    ?? (() => loadTemplateScriptsDefault({ oidcJwksUrl: env.OIDC_JWKS_URL }));
  const loadPackScripts =
    options.loadTemplatePackScripts
    ?? (() =>
      loadTemplatePackScriptsDefault({ selectedPacks: env.WORKSPACE_TEMPLATE_PACKS }));
  const generateId = options.generateId ?? defaultGenerateId;
  const namespace = options.namespace ?? env.SURREAL_NS;
  const injectedGetDbSession = options.getDbSession;
  const withDbSessions = injectedGetDbSession
    ? <T>(run: (get: CreateWorkspaceSessionFactory) => Promise<T>) => run(injectedGetDbSession)
    : withRootDatabaseSessions;
  const engineCapabilities = options.engineCapabilities ?? [
    NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName,
  ];

  return {
    async createWorkspace(input) {
      if (!input.resourceSource?.planKey?.trim()) {
        return {
          kind: "no-resource-source",
          code: "workspace-resource-source-required",
          message:
            "explicit resource source (planKey) is required; Plus is never implicit",
        };
      }

      // 建库和应用模板共用本次开通的独占会话，不受空闲会话缓存淘汰影响。
      return withDbSessions(async (getDbSession) => {
        const systemDb = await getDbSession(SYSTEM_DATABASE, namespace);

        for (let attempt = 0; attempt < MAX_DB_NAME_ATTEMPTS; attempt += 1) {
          const dbName = makeWorkspaceDbName(generateId());
          const reservation: ProvisioningReservation = { ownsDatabase: false };
          const result = await tryCreateWorkspace({
            systemDb,
            getDbSession,
            namespace,
            input,
            dbName,
            loadScripts,
            useAtomicTemplates: options.loadTemplateScripts === undefined,
            loadPackScripts,
            idpTokenScopeAdapter,
            nativeQuotaClient: options.nativeQuotaClient,
            engineCapabilities,
            controlPlane: options.controlPlane,
            deliverTrial: options.deliverTrial,
          }, reservation).catch(async (cause: unknown) => {
            if (!isAtomicConflict(cause)) throw cause;
            if (reservation.workspace) {
              await compensateProvisioningConflict(systemDb, reservation.workspace, reservation.ownsDatabase, input.resourceSource.trial);
              if (reservation.trialDeliveryStarted) {
                const catalog = firstRow(await runProvisioningTransaction(systemDb, "INFO FOR NS;"));
                if (catalog?.databases && Object.hasOwn(catalog.databases, env.CONTENT_DATABASE)) {
                  const contentDb = await getDbSession(env.CONTENT_DATABASE, namespace);
                  await runProvisioningTransaction(contentDb, `
                    BEGIN TRANSACTION;
                    DELETE content_read_gate WHERE workspace_id = $dbName;
                    DELETE content_authorization_projection WHERE workspace_id = $dbName;
                    COMMIT TRANSACTION;
                  `, { dbName: reservation.workspace.dbName });
                }
              }
            }
            throw new WorkspaceProvisioningConflict(cause);
          });

          if (result.kind !== "db-name-conflict") {
            return result;
          }
        }

        throw new Error(
          `workspace db_name allocation failed after ${MAX_DB_NAME_ATTEMPTS} attempts`,
        );
      });
    },
  };
}

type TryCreateWorkspaceInput = {
  systemDb: CreateWorkspaceClient;
  getDbSession: CreateWorkspaceSessionFactory;
  namespace: string;
  input: CreateWorkspaceInput;
  dbName: string;
  loadScripts: () => Promise<WorkspaceTemplateScript[]>;
  useAtomicTemplates: boolean;
  loadPackScripts: () => Promise<TemplatePackScript[]>;
  idpTokenScopeAdapter: IdpTokenScopeAdapter;
  nativeQuotaClient?: NativeQuotaClient;
  engineCapabilities: readonly string[];
  controlPlane?: ProvisioningControlPlane;
  deliverTrial?: (input: { workspaceId: string; dbName: string; subject: string; trial: NonNullable<ExplicitResourceSource["trial"]> }) => Promise<void>;
};

type TryCreateWorkspaceResult =
  | CreateWorkspaceResult
  | { kind: "db-name-conflict" };

async function tryCreateWorkspace({
  systemDb,
  getDbSession,
  namespace,
  input,
  dbName,
  loadScripts,
  useAtomicTemplates,
  loadPackScripts,
  idpTokenScopeAdapter,
  nativeQuotaClient,
  engineCapabilities,
  controlPlane: injectedControlPlane,
  deliverTrial,
}: TryCreateWorkspaceInput, reservation: ProvisioningReservation): Promise<TryCreateWorkspaceResult> {
  const controlPlane =
    injectedControlPlane
    ?? createSurrealControlPlane(systemDb, input.resourceSource.trial);

  const native =
    nativeQuotaClient
    ?? new SurrealNativeQuotaClient({
      async query<T = unknown>(
        sql: string,
        params?: Record<string, unknown>,
      ): Promise<T> {
        // Root client already scoped per session; native DDL uses ON DATABASE.
        return runProvisioningTransaction(systemDb, sql, params) as Promise<T>;
      },
    });

  // Trial boundary is claimed by the authoritative DB clock. Use that clock
  // for eligibility too: SDK DateTime.now() uses a process hrtime anchor and
  // can lag wall-clock time after an adjustment (new claims otherwise flake).
  let trialNow: DateTime | undefined;
  if (input.resourceSource.trial) {
    const clock = await systemDb.query("RETURN time::now();");
    const value = Array.isArray(clock) ? clock[0] : undefined;
    if (!(value instanceof DateTime)) throw new Error("trial-authoritative-clock-unavailable");
    trialNow = value;
  }
  const sagaResult = await runProvisioningQuotaSaga(controlPlane, native, {
    subject: input.subject,
    email: input.email,
    name: input.name,
    slug: input.slug,
    dbName,
    resourceSource: input.resourceSource,
  }, {
    now: trialNow,
    onReserved(workspace, resumed) {
      reservation.workspace = workspace;
      reservation.ownsDatabase = resumed;
    },
    onDatabaseCreated() { reservation.ownsDatabase = true; },
  });

  if (sagaResult.kind === "slug-conflict") return { kind: "slug-conflict" };
  if (sagaResult.kind === "db-name-conflict") return { kind: "db-name-conflict" };
  if (sagaResult.kind === "no-resource-source") {
    return {
      kind: "no-resource-source",
      code: sagaResult.code,
      message: sagaResult.message,
    };
  }
  if (sagaResult.kind === "provisioning_error") {
    return {
      kind: "provisioning_error",
      code: sagaResult.code,
      message: sagaResult.message,
      slug: input.slug,
      dbName: sagaResult.dbName,
    };
  }

  const workspace = sagaResult.workspace;
  const provisionedDbName = workspace.dbName;
  const trial = input.resourceSource.trial;

  let templateVersion = 0;
  const templateStarted = performance.now();
  try {
    const workspaceDb = await getDbSession(provisionedDbName, namespace);
    const scripts = await loadScripts();
    const selection = selectContinuousEligibleMigrations(scripts, {
      engineCapabilities,
      quotaMigrationState: workspace.quotaMigrationState,
      // Greenfield databases have never served legacy traffic and therefore
      // do not need the existing-workspace rollback observation window.
      legacyCleanupEligible: true,
    });

    if (trial && sagaResult.resumed) {
      const checkpoint = firstRow(await workspaceDb.query(READ_TEMPLATE_CHECKPOINT));
      if (typeof checkpoint?.version === "number") templateVersion = checkpoint.version;
    }

    const canRunAtomically = (script: WorkspaceTemplateScript) => useAtomicTemplates
      && script.version >= FIRST_BATCHABLE_TEMPLATE_VERSION
      && script.version <= LAST_BATCHABLE_TEMPLATE_VERSION
      && script.version !== REMOVE_DISTRIBUTION_INDEX_MIGRATION_VERSION
      && !isRuntimeWorkspaceMigration(script.version);
    const applySingleMigration = async (script: WorkspaceTemplateScript, atomic = canRunAtomically(script)) => {
      templateVersion = script.version;
      const sql = await materializeWorkspaceMigrationSql(workspaceDb, script);
      if (atomic) {
        await runProvisioningTransaction(workspaceDb,
          ["BEGIN TRANSACTION;", sql, WRITE_TEMPLATE_CHECKPOINT, "COMMIT TRANSACTION;"].join("\n"),
          { version: script.version }, PROVISIONING_MAX_ATTEMPTS,
        );
      } else {
        // 外部脚本不保证可包进事务；已封装整笔事务的运行时迁移可安全重试。
        const attempts = sql.trimStart().startsWith("BEGIN TRANSACTION;") ? PROVISIONING_MAX_ATTEMPTS : 1;
        await retryAtomicConflict(() => workspaceDb.query(sql), undefined, attempts, PROVISIONING_QUERY_TIMEOUT_MS);
        await runProvisioningTransaction(workspaceDb, WRITE_TEMPLATE_CHECKPOINT, { version: script.version });
      }
    };

    const pending = selection.eligible.filter(script => script.version > templateVersion);
    const canBatch = (script: WorkspaceTemplateScript) => trial !== undefined && canRunAtomically(script);
    for (let i = 0; i < pending.length;) {
      const script = pending[i++]!;
      if (script.version <= templateVersion) continue;
      let ddlStatements = canBatch(script) ? countTemplateDdl(script.sql) : undefined;
      if (ddlStatements === undefined || ddlStatements > MAX_TEMPLATE_BATCH_DDL_STATEMENTS) {
        await applySingleMigration(script);
        continue;
      }
      const batch = [script];
      while (i < pending.length && batch.length < MAX_TEMPLATE_BATCH_MIGRATIONS && canBatch(pending[i]!)) {
        const next = pending[i]!;
        const nextDdl = countTemplateDdl(next.sql);
        if (ddlStatements + nextDdl > MAX_TEMPLATE_BATCH_DDL_STATEMENTS) break;
        batch.push(next);
        ddlStatements += nextDdl;
        i++;
      }

      const version = batch[batch.length - 1]!.version;
      const readCheckpoint = async () =>
        firstRow(await runProvisioningTransaction(workspaceDb, READ_TEMPLATE_CHECKPOINT));
      const previous = await readCheckpoint();
      if (previous?.version !== templateVersion || !(previous.applied_at instanceof DateTime)) {
        throw new Error("workspace template batch checkpoint unavailable");
      }
      const guard = { previousVersion: templateVersion, previousAppliedAt: previous.applied_at };
      const startedAt = performance.now();
      const batchLog = () => ({
        claim: trial?.claimId, dbName: provisionedDbName,
        fromVersion: script.version, toVersion: version, migrations: batch.length, ddlStatements,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      let recovered = false;
      try {
        await runProvisioningTransaction(workspaceDb,
          ["BEGIN TRANSACTION;", REQUIRE_TEMPLATE_CHECKPOINT, ...batch.map(({ sql }) => sql),
            WRITE_TEMPLATE_CHECKPOINT, "COMMIT TRANSACTION;"].join("\n"),
          { ...guard, version }, PROVISIONING_MAX_ATTEMPTS,
        );
      } catch (cause) {
        if (isAtomicConflict(cause)) throw cause;
        let checkpoint = await readCheckpoint();
        if (checkpoint?.version === guard.previousVersion) {
          // 客户端超时不会取消服务端事务。先更新同一检查点，阻止未结束或迟到的事务提交。
          const fenced = firstRow(await runProvisioningTransaction(workspaceDb, FENCE_TEMPLATE_BATCH, guard));
          if (fenced?.version === guard.previousVersion &&
            fenced.applied_at instanceof DateTime && !fenced.applied_at.equals(guard.previousAppliedAt)) {
            const batchElapsedMs = batchLog().elapsedMs;
            try {
              for (const migration of batch) await applySingleMigration(migration, false);
            } finally {
              console.warn("[pro-trial] template batch fallback", { ...batchLog(), batchElapsedMs });
            }
            continue;
          }
          checkpoint = await readCheckpoint();
        }
        if (typeof checkpoint?.version !== "number" || checkpoint.version < version) throw cause;
        templateVersion = checkpoint.version;
        recovered = true;
      }
      if (!recovered) templateVersion = version;
      console.info("[pro-trial] template batch completed", { ...batchLog(), recovered });
    }

    const cleanupInTemplateSet = scripts.some(
      (script) => script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
    );
    const cleanupApplied = selection.eligible.some(
      (script) => script.version === LEGACY_QUOTA_CLEANUP_MIGRATION_VERSION,
    );
    // Production templates include 021. When present, new workspaces must
    // finish cleanup under native_verified before active/scope.
    if (cleanupInTemplateSet && !cleanupApplied) {
      await controlPlane.markStage({
        workspaceId: workspace.id,
        stage: "policy_applied",
        status: "provisioning_error",
        errorCode: "workspace-legacy-cleanup-required",
        error:
          "new workspace must complete legacy quota cleanup before becoming active",
      }).catch(() => undefined);
      return {
        kind: "provisioning_error",
        code: "workspace-legacy-cleanup-required",
        message:
          "new workspace must complete legacy quota cleanup before becoming active",
        slug: input.slug,
        dbName: provisionedDbName,
      };
    }

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "template_applied",
      quotaMigrationState: cleanupApplied ? "cleanup_done" : workspace.quotaMigrationState,
    });

    const packScripts = await loadPackScripts();
    for (const script of packScripts) {
      await workspaceDb.query(script.sql);
    }

    await runProvisioningTransaction(workspaceDb,
      `INSERT INTO user {
         subject: $subject,
         email: $email,
         display_name: $displayName,
         kind: "human",
         is_admin: true,
         last_seen_at: time::now()
       }
       ON DUPLICATE KEY UPDATE is_admin = true, last_seen_at = time::now();`,
      {
        subject: input.subject,
        email: input.email,
        displayName: input.email || input.subject,
      },
    );

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "owner_seeded",
    });
  } catch (cause) {
    if (cause instanceof AtomicConflictTimeout || isAtomicConflict(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    const code = "workspace-template-apply-failed";
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "policy_applied",
      status: "provisioning_error",
      errorCode: code,
      error: message,
    }).catch(() => undefined);
    // Keep physical db + control-plane tombstone for idempotent retry; do not
    // drop after native policy was applied (fail-closed retention).
    return {
      kind: "provisioning_error",
      code,
      message,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  } finally {
    if (trial) console.info("[pro-trial] template phase ended", {
      claim: trial.claimId, dbName: provisionedDbName, templateVersion, elapsedMs: Math.round(performance.now() - templateStarted),
    });
  }

  try {
    await createMembershipIndex(
      systemDb,
      input,
      provisionedDbName,
      workspace.id,
    );
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "index_ready",
    });
  } catch (cause) {
    if (cause instanceof AtomicConflictTimeout || isAtomicConflict(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "owner_seeded",
      status: "provisioning_error",
      errorCode: "workspace-index-failed",
      error: message,
    }).catch(() => undefined);
    if (isSlugConflict(cause)) return { kind: "slug-conflict" };
    if (isDbNameConflict(cause)) return { kind: "db-name-conflict" };
    return {
      kind: "provisioning_error",
      code: "workspace-index-failed",
      message,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }

  // Evaluate gate while still provisioning; only then flip to active.
  const deliveryContext = trial ? { claim: trial.claimId, dbName: provisionedDbName } : undefined;
  const readGate = (db: CreateWorkspaceClient) => loadScopeGateSnapshot(db, workspace.id, { statusOverride: "active" });
  const gateSnapshot = deliveryContext
    ? await runTrialDeliveryStage(deliveryContext, "scope-gate", signal => readGate(trialStageQuery(systemDb, signal)))
    : await readGate(systemDb);
  const gate = evaluateWorkspaceScopeGate(gateSnapshot);
  if (!gate.ok) {
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "index_ready",
      status: "provisioning_error",
      errorCode: `workspace-scope-gate-${gate.reason}`,
      error: `scope gate denied before activate: ${gate.reason}`,
    }).catch(() => undefined);
    return {
      kind: "provisioning_error",
      code: `workspace-scope-gate-${gate.reason}`,
      message: `scope gate denied: ${gate.reason}`,
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }

  if (trial) {
    try {
      if (!deliverTrial) throw new Error("trial-product-delivery-not-wired");
      reservation.trialDeliveryStarted = true;
      await deliverTrial({ workspaceId: workspace.id.toString(), dbName: provisionedDbName, subject: input.subject, trial });
    } catch (error) {
      if (error instanceof TrialDeliveryStageError || isAtomicConflict(error)) throw error;
      await controlPlane.markStage({ workspaceId: workspace.id, stage: "index_ready", status: "provisioning_error", errorCode: "trial-delivery-pending", error: "trial product/content/allowance delivery incomplete" });
      return { kind: "provisioning_error", code: "trial-delivery-pending", message: "trial delivery incomplete", slug: input.slug, dbName: provisionedDbName };
    }
  }

  const activate = (plane: ProvisioningControlPlane) => plane.markStage({
    workspaceId: workspace.id,
    stage: "completed",
    status: "active",
    errorCode: null,
    error: null,
  });
  if (deliveryContext) {
    await runTrialDeliveryStage(deliveryContext, "activation", signal =>
      activate(injectedControlPlane ?? createSurrealControlPlane(trialStageQuery(systemDb, signal), trial)));
  } else {
    await activate(controlPlane);
  }

  try {
    if (!input.subjectToken) {
      // 代办开通：无目标用户会话可换票；workspace 已 active，成员索引已建，
      // 用户自行登录后按既有 scope 交换进入。
      return {
        kind: "created",
        slug: input.slug,
        dbName: provisionedDbName,
        accessToken: null,
        expiresIn: null,
      };
    }
    const scopeToken = await idpTokenScopeAdapter.updateUserScope({
      subjectToken: input.subjectToken,
      scope: { db: provisionedDbName, ac: "admin" },
    });
    return {
      kind: "created",
      slug: input.slug,
      dbName: provisionedDbName,
      accessToken: scopeToken.accessToken,
      expiresIn: scopeToken.expiresIn,
    };
  } catch {
    return {
      kind: "scope-update-failed",
      slug: input.slug,
      dbName: provisionedDbName,
    };
  }
}

async function createMembershipIndex(
  systemDb: CreateWorkspaceClient,
  input: CreateWorkspaceInput,
  dbName: string,
  workspaceId: StringRecordId,
): Promise<void> {
  await runProvisioningTransaction(systemDb,
    `
      INSERT INTO user_workspace_index {
        subject: $subject,
        email: $email,
        workspace: $workspace,
        db_name: $dbName,
        role: $role,
        last_selected_at: time::now()
      }
      ON DUPLICATE KEY UPDATE role = $role, db_name = $dbName, last_selected_at = time::now();
    `,
    {
      dbName,
      subject: input.subject,
      email: input.email,
      workspace: workspaceId,
      role: "admin",
    },
  );
}

async function loadScopeGateSnapshot(
  systemDb: CreateWorkspaceClient,
  workspaceId: StringRecordId,
  options: { statusOverride?: string } = {},
) {
  const result = await systemDb.query(
    `
      SELECT status,
        desired_entitlement,
        applied_entitlement,
        desired_quota_projection,
        applied_quota_projection
      FROM ONLY $workspace;
      SELECT ledger_state, usage_trusted, last_native_audit_at
      FROM ONLY workspace_quota_runtime WHERE workspace = $workspace;
    `,
    { workspace: workspaceId },
  );
  const workspaceRow = firstRow(result);
  // second statement
  const runtimeRows = Array.isArray(result) ? result[1] : undefined;
  const runtimeRow = Array.isArray(runtimeRows)
    ? (runtimeRows[0] as Record<string, unknown> | undefined)
    : (runtimeRows as Record<string, unknown> | undefined);

  return {
    status: options.statusOverride
      ?? String(workspaceRow?.status ?? "provisioning"),
    desiredEntitlement: workspaceRow?.desired_entitlement as string | undefined,
    appliedEntitlement: workspaceRow?.applied_entitlement as string | undefined,
    desiredQuotaProjection: workspaceRow?.desired_quota_projection as
      | string
      | undefined,
    appliedQuotaProjection: workspaceRow?.applied_quota_projection as
      | string
      | undefined,
    ledgerState: runtimeRow?.ledger_state as string | undefined,
    usageTrusted: runtimeRow?.usage_trusted as boolean | undefined,
    lastNativeAuditAt: runtimeRow?.last_native_audit_at as string | undefined,
  };
}

function isSlugConflict(cause: unknown): boolean {
  const message = errorMessage(cause).toLowerCase();
  return (
    message.includes("workspace-slug-conflict")
    || message.includes("workspace_slug_unique")
  );
}

function isDbNameConflict(cause: unknown): boolean {
  const message = errorMessage(cause).toLowerCase();
  return (
    message.includes("workspace-db-conflict")
    || message.includes("workspace_db_name_unique")
    || (message.includes("database") && message.includes("already exists"))
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function dropWorkspaceDatabase(
  client: CreateWorkspaceClient,
  dbName: string,
): Promise<void> {
  try {
    await client.query(`REMOVE DATABASE IF EXISTS ${dbName};`);
  } catch {
    console.error(
      "[create-workspace]",
      `compensation drop failed for ${dbName}; manual cleanup required`,
    );
  }
}

// re-export for callers / tests
export type { ExplicitResourceSource };
