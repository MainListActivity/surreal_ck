import { WORKSPACE_QUOTA_DEFINITION_FAILED } from "./provisioning-conflict";
import {
  NATIVE_QUOTA_EXPECTED_CONTRACT,
  type ProductQuotaRule,
  type ResourceEntitlementRecord,
} from "@surreal-ck/shared/native-quota";
import type { WorkspaceQuotaMigrationState } from "@surreal-ck/shared/workspace-migration-manifest";
import { DateTime, StringRecordId } from "surrealdb";
import { AtomicConflictTimeout, isAtomicConflict } from "../db/atomic-conflict-retry";
import type { NativeQuotaClient } from "../db/native-quota/client";
import {
  canonicalNativePolicyDigest,
  compileQuotaPolicy,
  type CompiledQuotaPolicy,
} from "../quota/policy-compiler";
import {
  resolveResourceEntitlement,
  type EntitlementBaseCandidate,
  type EntitlementPlanRevision,
  type ResourceEntitlementResolution,
} from "../quota/entitlement-resolver";

export type ProvisioningStage =
  | "reserved"
  | "entitlement_resolved"
  | "policy_applied"
  | "template_applied"
  | "owner_seeded"
  | "index_ready"
  | "completed";

export type ProvisioningWorkspaceRecord = Readonly<{
  id: StringRecordId;
  poolVersion?: number;
  discardOnly?: boolean;
  dbName: string;
  slug: string;
  name: string;
  ownerSubject: string;
  status: "provisioning" | "active" | "provisioning_error";
  stage: ProvisioningStage | null;
  quotaMigrationState: WorkspaceQuotaMigrationState;
  desiredEntitlement?: StringRecordId;
  appliedEntitlement?: StringRecordId;
  desiredQuotaProjection?: StringRecordId;
  appliedQuotaProjection?: StringRecordId;
  legacyCleanupAfter?: DateTime;
}>;

export type ExplicitResourceSource = Readonly<{
  /** Seeded or published plan key (trial / plus / pro / max). */
  planKey: string;
  /** 显式指定的 quota_plan_revision 记录 id；缺省用套餐 active_revision。
   *  manual 来源选择 trial 模板修订（如代办开通选 trial_v2）必须显式指定，
   *  loadPlan 会校验修订归属该套餐。 */
  revisionId?: string;
  /** Server-owned claimed trial only; never parsed from a customer body. */
  trial?: { claimId: string; billingAccountId: string; productRevisionId: string; resourceRevisionId: string; researchRate: number; rateRevision: number; fixture: boolean; leaseId: string; startsAt: string; endsAt: string };
  /**
   * commercial paid/manual/contract or trial. Defaults:
   * trial plan → trial; others → manual (explicit assignment).
   */
  sourceKind?: "trial" | "manual" | "paid" | "contract";
}>;

export type ProvisioningPlanLookup = Readonly<{
  planRevision: EntitlementPlanRevision;
  rules: readonly ProductQuotaRule[];
}>;

export type ProvisioningControlPlane = {
  reserveWorkspace(input: {
    slug: string;
    name: string;
    ownerSubject: string;
    email: string;
    dbName: string;
  }): Promise<
    | {
        kind: "reserved";
        workspace: ProvisioningWorkspaceRecord;
        resumed: boolean;
      }
    | { kind: "slug-conflict" }
    | { kind: "legacy-provisioning"; dbName: string }
    | { kind: "db-name-conflict" }
  >;
  loadPlan(planKey: string, revisionId?: string): Promise<ProvisioningPlanLookup | null>;
  persistResourceSource(input: {
    workspace: ProvisioningWorkspaceRecord;
    planKey: string;
    sourceKind: "trial" | "manual" | "paid" | "contract";
    planRevision: EntitlementPlanRevision;
    ownerSubject: string;
    email: string;
    /** Same effective timestamp used by entitlement resolution. */
    effectiveAt: DateTime;
    correlationId: string;
    trial?: ExplicitResourceSource["trial"];
  }): Promise<EntitlementBaseCandidate>;
  persistEntitlementAndProjection(input: {
    workspace: ProvisioningWorkspaceRecord;
    entitlement: ResourceEntitlementRecord;
    projection: CompiledQuotaPolicy["projection"];
    correlationId: string;
  }): Promise<{
    entitlementId: StringRecordId;
    projectionId: StringRecordId;
  }>;
  markStage(input: {
    workspaceId: StringRecordId;
    stage: ProvisioningStage;
    status?: "provisioning" | "active" | "provisioning_error";
    quotaMigrationState?: WorkspaceQuotaMigrationState;
    errorCode?: string | null;
    error?: string | null;
    desiredEntitlement?: StringRecordId;
    appliedEntitlement?: StringRecordId;
    desiredQuotaProjection?: StringRecordId;
    appliedQuotaProjection?: StringRecordId;
    legacyCleanupAfter?: DateTime;
  }): Promise<void>;
  markAppliedFromNative(input: {
    workspaceId: StringRecordId;
    entitlementId: StringRecordId;
    projectionId: StringRecordId;
    digest: string;
    generation?: number | bigint;
    ledgerState: string;
    usageTrusted: boolean;
  }): Promise<void>;
  createPhysicalDatabase(dbName: string, resumed: boolean, workspace?: ProvisioningWorkspaceRecord): Promise<
    | { kind: "created" }
    | { kind: "db-name-conflict" }
  >;
  dropPhysicalDatabase?(dbName: string): Promise<void>;
  /** Optional: free slug/db_name reservation after a physical name collision. */
  releaseReservation?(workspace: ProvisioningWorkspaceRecord): Promise<void>;
};

export type ProvisioningSagaInput = Readonly<{
  subject: string;
  email: string;
  name: string;
  slug: string;
  dbName: string;
  resourceSource: ExplicitResourceSource;
  correlationId?: string;
}>;

export type ProvisioningSagaResult =
  | {
      kind: "ready_for_template";
      timing: { reserveMs: number; sourceMs: number; entitlementMs: number; nativeMs: number; writebackMs: number };
      workspace: ProvisioningWorkspaceRecord;
      resumed: boolean;
      entitlementId: StringRecordId;
      projectionId: StringRecordId;
      correlationId: string;
    }
  | { kind: "slug-conflict" }
  | { kind: "legacy-provisioning"; dbName: string }
  | { kind: "db-name-conflict" }
  | {
      kind: "no-resource-source";
      code: string;
      message: string;
      workspaceId?: string;
      dbName?: string;
    }
  | {
      kind: "provisioning_error";
      code: string;
      message: string;
      workspaceId?: string;
      dbName: string;
    };

function defaultSourceKind(
  planKey: string,
  explicit?: ExplicitResourceSource["sourceKind"],
): "trial" | "manual" | "paid" | "contract" {
  if (explicit) return explicit;
  if (planKey === "trial") return "trial";
  return "manual";
}

function isReadyLedger(info: {
  ledger: { state: string; usage_trusted: boolean };
  usage: unknown;
}): boolean {
  return (
    info.ledger.state === "ready"
    && info.ledger.usage_trusted
    && info.usage !== null
  );
}

/**
 * Fail-closed stages before workspace templates:
 * reserve → resolve entitlement → compile projection → define db →
 * apply native policy → INFO/ledger ready.
 *
 * Template / owner / index / active / scope remain in create-workspace so
 * existing template loaders stay at that boundary.
 */
export async function runProvisioningQuotaSaga(
  controlPlane: ProvisioningControlPlane,
  native: NativeQuotaClient,
  input: ProvisioningSagaInput,
  options: Readonly<{
    now?: DateTime;
    onReserved?: (workspace: ProvisioningWorkspaceRecord, resumed: boolean) => void;
    assertOwned?: (workspace: ProvisioningWorkspaceRecord) => Promise<unknown>;
    nextIds?: () => {
      entitlementId: StringRecordId;
      projectionId: StringRecordId;
      entitlementRevision: number;
      projectionRevision: number;
    };
  }> = {},
): Promise<ProvisioningSagaResult> {
  const correlationId = input.correlationId ?? crypto.randomUUID();
  const now = options.now ?? DateTime.now();

  if (!input.resourceSource?.planKey?.trim()) {
    return {
      kind: "no-resource-source",
      code: "workspace-resource-source-required",
      message: "explicit resource source (planKey) is required; Plus is never implicit",
    };
  }

  const started = performance.now();
  const reserved = await controlPlane.reserveWorkspace({
    slug: input.slug,
    name: input.name,
    ownerSubject: input.subject,
    email: input.email,
    dbName: input.dbName,
  });
  if (reserved.kind !== "reserved") return reserved;
  const reservedAt = performance.now();
  options.onReserved?.(reserved.workspace, reserved.resumed);

  let workspace = reserved.workspace;
  const failedDefinition = (): ProvisioningSagaResult => ({
    kind: "provisioning_error", code: WORKSPACE_QUOTA_DEFINITION_FAILED,
    message: "工作区配额配置失败，请重新开通。",
    workspaceId: workspace.id.toString(), dbName: workspace.dbName,
  });
  if (workspace.discardOnly) return failedDefinition();
  const plan = await controlPlane.loadPlan(
    input.resourceSource.planKey,
    input.resourceSource.trial?.resourceRevisionId ?? input.resourceSource.revisionId,
  );
  if (!plan) {
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "reserved",
      status: "provisioning_error",
      errorCode: "workspace-plan-not-found",
      error: `plan not found: ${input.resourceSource.planKey}`,
    });
    return {
      kind: "no-resource-source",
      code: "workspace-plan-not-found",
      message: `plan not found: ${input.resourceSource.planKey}`,
      workspaceId: workspace.id.toString(),
      dbName: workspace.dbName,
    };
  }

  const sourceKind = defaultSourceKind(
    input.resourceSource.planKey,
    input.resourceSource.sourceKind,
  );
  // manual 来源默认只能选 commercial 模板；trial 模板修订（容量）仅在
  // 显式指定 revisionId 时允许（代办开通选 trial_v2，操作可审计），无修订
  // 指定的 manual + trial 仍然拒绝，防止把 trial 计划静默当商业套餐用。
  const validSourceForTemplate =
    (sourceKind === "trial" && plan.planRevision.template_kind === "trial")
    || (
      sourceKind !== "trial"
      && plan.planRevision.template_kind === "commercial"
    )
    || (
      sourceKind === "manual"
      && plan.planRevision.template_kind === "trial"
      && input.resourceSource.revisionId !== undefined
    );
  if (!validSourceForTemplate) {
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: workspace.stage ?? "reserved",
      status: "provisioning_error",
      errorCode: "workspace-resource-source-mismatch",
      error: "resource source kind does not match the selected plan",
    });
    return {
      kind: "no-resource-source",
      code: "workspace-resource-source-mismatch",
      message: "resource source kind does not match the selected plan",
      workspaceId: workspace.id.toString(),
      dbName: workspace.dbName,
    };
  }

  try {
    const candidate = await controlPlane.persistResourceSource({
      workspace,
      planKey: input.resourceSource.planKey,
      sourceKind,
      planRevision: plan.planRevision,
      ownerSubject: input.subject,
      email: input.email,
      effectiveAt: now,
      correlationId,
      trial: input.resourceSource.trial,
    });

    const sourceAt = performance.now();
    const ids = options.nextIds?.() ?? {
      entitlementId: new StringRecordId(
        `resource_entitlement:${workspace.dbName}_v1`,
      ),
      projectionId: new StringRecordId(
        `quota_policy_projection:${workspace.dbName}_v1`,
      ),
      entitlementRevision: 1,
      projectionRevision: 1,
    };

    const resolution: ResourceEntitlementResolution = resolveResourceEntitlement({
      workspace: workspace.id,
      at: now,
      previouslyActivated: false,
      candidates: [candidate],
      nextEntitlement: {
        id: ids.entitlementId,
        revision: ids.entitlementRevision,
      },
      correlationId,
      causationId: `provision:${workspace.dbName}`,
    });

    if (resolution.kind !== "resolved") {
      await controlPlane.markStage({
        workspaceId: workspace.id,
        stage: "reserved",
        status: "provisioning_error",
        errorCode: "workspace-no-eligible-source",
        error: "no eligible resource entitlement source",
      });
      return {
        kind: "no-resource-source",
        code: "workspace-no-eligible-source",
        message: "no eligible resource entitlement source",
        workspaceId: workspace.id.toString(),
        dbName: workspace.dbName,
      };
    }

    // Compiler requires full managed coverage; prefer plan rules when candidate
    // only carries a partial slice (resolver returns plan rules as-is).
    const entitlement: ResourceEntitlementRecord = {
      ...resolution.entitlement,
      rules: resolution.entitlement.rules.length > 0
        ? resolution.entitlement.rules
        : plan.rules,
    };

    const compiled = compileQuotaPolicy({
      projection: {
        id: ids.projectionId,
        revision: ids.projectionRevision,
        createdAt: now,
      },
      entitlement,
    });

    await controlPlane.persistEntitlementAndProjection({
      workspace,
      entitlement,
      projection: compiled.projection,
      correlationId,
    });

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "entitlement_resolved",
      status: "provisioning",
      desiredEntitlement: entitlement.id,
      desiredQuotaProjection: compiled.projection.id,
      errorCode: null,
      error: null,
    });

    const physical = await controlPlane.createPhysicalDatabase(workspace.dbName, reserved.resumed, workspace);
    if (physical.kind === "db-name-conflict") {
      // Free the reserved slug/db_name so the outer allocator can retry with a
      // new physical name without permanent slug capture.
      if (!reserved.resumed) await controlPlane.releaseReservation?.(workspace).catch(() => undefined);
      return { kind: "db-name-conflict" };
    }

    const entitlementAt = performance.now();
    // INFO-first makes a resumed operation idempotent and refuses to overwrite
    // unexpected native drift without an explicit operator action.
    await options.assertOwned?.(workspace);
    let info = await native.info(workspace.dbName);
    // A killed DEFINE can leave a committed fence. Never resume that database:
    // the owner must compensate it, even if a policy is already visible.
    if (info.ledger.state === "rebuilding") return failedDefinition();
    const initialDigest = info.policy
      ? canonicalNativePolicyDigest(info.policy.rules)
      : undefined;
    if (!info.policy) {
      await options.assertOwned?.(workspace);
      let applied;
      try {
        applied = await native.applyPolicy({
          database: workspace.dbName,
          rules: compiled.projection.rules,
        });
      } catch (cause) {
        console.error("[provisioning] DEFINE QUOTA failed", {
          dbName: workspace.dbName, error: cause instanceof Error ? cause.message.slice(0, 300) : "unknown",
        });
        return failedDefinition();
      }
      await options.assertOwned?.(workspace);
      info = await native.info(workspace.dbName);
      if (info.ledger.state === "rebuilding") return failedDefinition();
      // 读回的最新变更必须是本次写入自己：operation_id 或 generation 不符说明写入与
      // 读回之间有并发写介入（换轮后旧轮迟到写入的典型形态）。抛出后由续跑收敛——
      // INFO-first 幂等会在重投时按 digest 决定跳过或拒绝，不会重复定义。
      const appliedGeneration = applied.after.generation;
      if (
        info.latest_change?.operation_id !== applied.operation_id
        || (appliedGeneration != null
          && info.policy?.generation !== undefined
          && BigInt(info.policy.generation) !== BigInt(appliedGeneration))
      ) {
        throw new Error("native quota policy write interleaved with a concurrent writer");
      }
    } else if (initialDigest !== compiled.projection.canonical_digest) {
      throw new Error(
        "existing native quota policy does not match the provisioning projection",
      );
    }

    // 备用库种子的初始用量由 TiKV 集成测试在写入 owner 前逐项对照。
    // DEFINE 后已取得可信账本时，无需再排空写入并执行无变化的 REBUILD。
    if (!isReadyLedger(info)) {
      const rebuildStart = performance.now();
      await options.assertOwned?.(workspace);
      const rebuild = await native.rebuild(workspace.dbName);
      if (workspace.poolVersion !== undefined && rebuild.operation === "rebuild_quota") console.info("[reserve] quota rebuild", {
        changed: rebuild.changed, before: rebuild.before.ledger_state, after: rebuild.after.ledger_state,
        engineMs: Number(rebuild.duration_ms), scanned: rebuild.scanned,
        dbName: workspace.dbName, elapsedMs: Math.round(performance.now() - rebuildStart),
      });
      await options.assertOwned?.(workspace);
      info = await native.info(workspace.dbName);
    }

    const observedDigest = info.policy
      ? canonicalNativePolicyDigest(info.policy.rules)
      : undefined;
    if (
      !info.policy
      || observedDigest !== compiled.projection.canonical_digest
      || !isReadyLedger(info)
    ) {
      await controlPlane.markStage({
        workspaceId: workspace.id,
        stage: "entitlement_resolved",
        status: "provisioning_error",
        errorCode: "workspace-policy-readback-failed",
        error: "native policy INFO readback did not match desired projection",
        quotaMigrationState: "native_applied",
      });
      return {
        kind: "provisioning_error",
        code: "workspace-policy-readback-failed",
        message: "native policy INFO readback did not match desired projection",
        workspaceId: workspace.id.toString(),
        dbName: workspace.dbName,
      };
    }

    const nativeAt = performance.now();
    await controlPlane.markAppliedFromNative({
      workspaceId: workspace.id,
      entitlementId: entitlement.id,
      projectionId: compiled.projection.id,
      digest: compiled.projection.canonical_digest,
      generation: info.policy.generation,
      ledgerState: info.ledger.state,
      usageTrusted: info.ledger.usage_trusted,
    });

    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: "policy_applied",
      status: "provisioning",
      // Greenfield: INFO match ⇒ native_verified so cleanup migration may run
      // before scope opens.
      quotaMigrationState: "native_verified",
      desiredEntitlement: entitlement.id,
      appliedEntitlement: entitlement.id,
      desiredQuotaProjection: compiled.projection.id,
      appliedQuotaProjection: compiled.projection.id,
      legacyCleanupAfter: now,
      errorCode: null,
      error: null,
    });

    return {
      kind: "ready_for_template",
      timing: {
        reserveMs: Math.round(reservedAt - started),
        sourceMs: Math.round(sourceAt - reservedAt),
        entitlementMs: Math.round(entitlementAt - sourceAt),
        nativeMs: Math.round(nativeAt - entitlementAt),
        writebackMs: Math.round(performance.now() - nativeAt),
      },
      resumed: reserved.resumed,
      workspace: {
        ...workspace,
        stage: "policy_applied",
        quotaMigrationState: "native_verified",
        desiredEntitlement: entitlement.id,
        appliedEntitlement: entitlement.id,
        desiredQuotaProjection: compiled.projection.id,
        appliedQuotaProjection: compiled.projection.id,
        legacyCleanupAfter: now,
      },
      entitlementId: entitlement.id,
      projectionId: compiled.projection.id,
      correlationId,
    };
  } catch (cause) {
    if (cause instanceof AtomicConflictTimeout || isAtomicConflict(cause)) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    const code = message.includes("workspace-provisioning-database-unverified")
      ? "workspace-provisioning-database-unverified"
      : "workspace-provisioning-failed";
    await controlPlane.markStage({
      workspaceId: workspace.id,
      stage: workspace.stage ?? "reserved",
      status: "provisioning_error",
      errorCode: code,
      error: message,
    }).catch(() => undefined);

    // Capability / contract mismatch: do not leave an unlimited accessible db.
    if (
      message.includes("native_quota")
      || message.includes(NATIVE_QUOTA_EXPECTED_CONTRACT.capabilityName)
    ) {
      await controlPlane.dropPhysicalDatabase?.(workspace.dbName).catch(() => undefined);
    }

    return {
      kind: "provisioning_error",
      code,
      message,
      workspaceId: workspace.id.toString(),
      dbName: workspace.dbName,
    };
  }
}
