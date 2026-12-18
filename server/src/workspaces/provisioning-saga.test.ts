import { describe, expect, test } from "bun:test";
import { DateTime, StringRecordId } from "surrealdb";
import { commercialProductRules, SEEDED_PLAN_LIMITS } from "../db/quota-plan-rules";
import type { NativeQuotaClient } from "../db/native-quota/client";
import {
  runProvisioningQuotaSaga,
  type ProvisioningControlPlane,
  type ProvisioningWorkspaceRecord,
} from "./provisioning-saga";
import type { EntitlementBaseCandidate } from "../quota/entitlement-resolver";
import { compileQuotaPolicy } from "../quota/policy-compiler";

function plan() {
  const rules = commercialProductRules(SEEDED_PLAN_LIMITS.trial);
  return {
    planRevision: {
      id: new StringRecordId("quota_plan_revision:trial_v1"),
      template_kind: "trial" as const,
      rules,
    },
    rules,
  };
}

function controlPlane(overrides: Partial<ProvisioningControlPlane> = {}): ProvisioningControlPlane & {
  stages: string[];
} {
  const stages: string[] = [];
  const workspace: ProvisioningWorkspaceRecord = {
    id: new StringRecordId("workspace:ws_test"),
    dbName: "ws_test",
    slug: "test",
    name: "Test",
    ownerSubject: "user-1",
    status: "provisioning",
    stage: "reserved",
    quotaMigrationState: "not_started",
  };
  const base: ProvisioningControlPlane & { stages: string[] } = {
    stages,
    async reserveWorkspace() {
      return { kind: "reserved", workspace, resumed: false };
    },
    async loadPlan(planKey) {
      if (planKey === "missing") return null;
      return plan();
    },
    async persistResourceSource(input) {
      const subscriptionId = new StringRecordId("quota_subscription:1");
      const candidate: EntitlementBaseCandidate = {
        subscription: {
          id: subscriptionId,
          billing_account: new StringRecordId("billing_account:1"),
          source: "manual",
          status: "trialing",
          trial_start: new DateTime("2026-07-01T00:00:00.000Z"),
          trial_end: new DateTime("2026-08-15T00:00:00.000Z"),
        },
        item: {
          id: new StringRecordId("quota_subscription_item:1"),
          subscription: subscriptionId,
          workspace: input.workspace.id,
          plan_revision: input.planRevision.id,
          status: "active",
          effective_from: new DateTime("2026-07-01T00:00:00.000Z"),
        },
        planRevision: input.planRevision,
      };
      return candidate;
    },
    async persistEntitlementAndProjection(input) {
      return {
        entitlementId: input.entitlement.id,
        projectionId: input.projection.id,
      };
    },
    async markStage(input) {
      stages.push(`${input.stage}:${input.status ?? ""}:${input.quotaMigrationState ?? ""}`);
    },
    async markAppliedFromNative() {
      stages.push("applied-native");
    },
    async createPhysicalDatabase() {
      return { kind: "created" };
    },
    async dropPhysicalDatabase() {
      stages.push("dropped");
    },
    ...overrides,
  };
  return base;
}

function nativeMatching(): NativeQuotaClient {
  const p = plan();
  const entitlement = {
    id: new StringRecordId("resource_entitlement:ws_test_v1"),
    workspace: new StringRecordId("workspace:ws_test"),
    revision: 1,
    source_type: "trial" as const,
    plan_revision: p.planRevision.id,
    service_mode: "standard" as const,
    rules: p.rules,
    source_digest: "x",
    effective_at: new DateTime("2026-07-01T00:00:00.000Z"),
    resolved_at: new DateTime("2026-07-01T00:00:00.000Z"),
    correlation_id: "c",
  };
  const compiled = compileQuotaPolicy({
    projection: {
      id: new StringRecordId("quota_policy_projection:ws_test_v1"),
      revision: 1,
      createdAt: new DateTime("2026-07-01T00:00:00.000Z"),
    },
    entitlement,
  });
  return {
    async info(database) {
      return {
        database,
        format_version: 1,
        latest_change: null,
        observed_at: "2026-07-26T00:00:00.000Z",
        policy: { generation: 1, rules: compiled.projection.rules },
        ledger: { state: "ready", usage_trusted: true, active_epoch: 1 },
        usage: {
          table_buckets: [],
          tables: [],
          unmatched: { table: [], field: [], record: [] },
        },
      } as any;
    },
    async applyPolicy() {
      return {
        format_version: 1,
        operation_id: "op",
        operation: "define_quota",
        database: "ws_test",
        changed: true,
        before: { active_epoch: null, generation: null, ledger_state: "uninitialized" },
        after: { active_epoch: 1, generation: 1, ledger_state: "ready" },
      } as any;
    },
    async rebuild() {
      return {
        format_version: 1,
        operation_id: "rb",
        operation: "rebuild_quota",
        database: "ws_test",
        changed: true,
        before: { active_epoch: null, generation: null, ledger_state: "uninitialized" },
        after: { active_epoch: 1, generation: 1, ledger_state: "ready" },
        duration_ms: 1,
        scanned: { table: 0, field: 0, record: 0 },
      } as any;
    },
  };
}

describe("runProvisioningQuotaSaga", () => {
  test("requires explicit planKey", async () => {
    const result = await runProvisioningQuotaSaga(
      controlPlane(),
      nativeMatching(),
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: { planKey: "" },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("no-resource-source");
  });

  test("中断后无策略且账本 rebuilding 时，先重建再定义并复核", async () => {
    const native = nativeMatching();
    const read = native.info.bind(native);
    const apply = native.applyPolicy.bind(native);
    const rebuild = native.rebuild.bind(native);
    const calls: string[] = [];
    native.info = async database => {
      calls.push("info");
      const ready = await read(database);
      if (!calls.includes("rebuild")) return { ...ready, policy: null, usage: null,
        ledger: { ...ready.ledger, state: "rebuilding", usage_trusted: false } };
      if (!calls.includes("define")) return { ...ready, policy: null };
      return { ...ready, latest_change: { operation_id: "op", action: "define_quota", actor: "test", generation: 1, changed_at: ready.observed_at } };
    };
    native.applyPolicy = input => { calls.push("define"); return apply(input); };
    native.rebuild = database => { calls.push("rebuild"); return rebuild(database); };
    const result = await runProvisioningQuotaSaga(controlPlane(), native, {
      subject: "user-1", email: "a@b.c", name: "Test", slug: "test", dbName: "ws_test",
      resourceSource: { planKey: "trial", sourceKind: "trial" },
    }, { now: new DateTime("2026-07-26T00:00:00.000Z") });
    expect(calls).toEqual(["info", "rebuild", "info", "define", "info"]);
    expect(result.kind).toBe("ready_for_template");
  });

  test("applies native policy and marks native_verified before templates", async () => {
    const cp = controlPlane();
    const result = await runProvisioningQuotaSaga(
      cp,
      nativeMatching(),
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "trial" },
      },
      {
        now: new DateTime("2026-07-26T00:00:00.000Z"),
        nextIds: () => ({
          entitlementId: new StringRecordId("resource_entitlement:ws_test_v1"),
          projectionId: new StringRecordId("quota_policy_projection:ws_test_v1"),
          entitlementRevision: 1,
          projectionRevision: 1,
        }),
      },
    );

    expect(result.kind).toBe("ready_for_template");
    if (result.kind !== "ready_for_template") throw new Error("expected ready");
    expect(Object.keys(result.timing)).toEqual(["reserveMs", "sourceMs", "entitlementMs", "nativeMs", "writebackMs"]);
    for (const ms of Object.values(result.timing)) expect(ms).toBeGreaterThanOrEqual(0);
    expect(result.workspace.quotaMigrationState).toBe("native_verified");
    expect(cp.stages.some((s) => s.includes("policy_applied") && s.includes("native_verified"))).toBe(
      true,
    );
    expect(cp.stages).toContain("applied-native");
  });

  test("manual + trial 模板 + 显式 revisionId 放行（代办开通选 trial_v2）", async () => {
    const cp = controlPlane();
    const result = await runProvisioningQuotaSaga(
      cp,
      nativeMatching(),
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: {
          planKey: "trial",
          sourceKind: "manual",
          revisionId: "quota_plan_revision:trial_v2",
        },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("ready_for_template");
  });

  test("manual + trial 模板但未指定修订仍拒绝，不静默放行", async () => {
    const cp = controlPlane();
    const result = await runProvisioningQuotaSaga(
      cp,
      nativeMatching(),
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "manual" },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("no-resource-source");
    if (result.kind !== "no-resource-source") throw new Error("expected no-resource-source");
    expect(result.code).toBe("workspace-resource-source-mismatch");
  });

  test("不存在的套餐显式拒绝为 workspace-plan-not-found，即使给了 revisionId", async () => {
    const cp = controlPlane();
    const result = await runProvisioningQuotaSaga(
      cp,
      nativeMatching(),
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: {
          planKey: "missing",
          sourceKind: "manual",
          revisionId: "quota_plan_revision:trial_v2",
        },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("no-resource-source");
    if (result.kind !== "no-resource-source") throw new Error("expected no-resource-source");
    expect(result.code).toBe("workspace-plan-not-found");
  });

  test("resumes its persisted reservation and accepts its existing physical database", async () => {
    const resumedWorkspace: ProvisioningWorkspaceRecord = {
      id: new StringRecordId("workspace:ws_test"),
      dbName: "ws_test",
      slug: "test",
      name: "Test",
      ownerSubject: "user-1",
      status: "provisioning_error",
      stage: "entitlement_resolved",
      quotaMigrationState: "not_started",
    };
    let applyCalls = 0;
    const native = nativeMatching();
    const cp = controlPlane({
      async reserveWorkspace() {
        return {
          kind: "reserved",
          workspace: resumedWorkspace,
          resumed: true,
        };
      },
      async createPhysicalDatabase() {
        return { kind: "created" };
      },
    });

    const result = await runProvisioningQuotaSaga(
      cp,
      {
        ...native,
        async applyPolicy(input) {
          applyCalls += 1;
          return native.applyPolicy(input);
        },
      },
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        // A retry may generate a different candidate, but the reservation owns
        // and resumes the original database name.
        dbName: "ws_new_candidate",
        resourceSource: { planKey: "trial", sourceKind: "trial" },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );

    expect(result.kind).toBe("ready_for_template");
    if (result.kind !== "ready_for_template") throw new Error("expected ready");
    expect(result.workspace.dbName).toBe("ws_test");
    expect(applyCalls).toBe(0);
  });

  test("apply 后读回 operation_id 不符判定为并发写交织，不收尾", async () => {
    let applied = false;
    const interleaved: NativeQuotaClient = {
      ...nativeMatching(),
      async info(database) {
        const base = await nativeMatching().info(database);
        if (!applied) return { ...base, policy: null, latest_change: null } as any;
        // 写入后读回：策略在，但最新变更属于别的写入者
        return { ...base, latest_change: { action: "define_quota", actor: "other", changed_at: "2026-07-26T00:00:00.000Z", generation: 1, operation_id: "foreign-op" } } as any;
      },
      async applyPolicy() {
        applied = true;
        return nativeMatching().applyPolicy();
      },
    };
    const result = await runProvisioningQuotaSaga(
      controlPlane(),
      interleaved,
      { subject: "user-1", email: "a@b.c", name: "Test", slug: "test", dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "trial" } },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("provisioning_error");
    if (result.kind === "provisioning_error") {
      expect(result.code).not.toBe("workspace-policy-readback-failed");
    }
  });

  test("apply 后读回 generation 不符判定为并发写交织，不收尾", async () => {
    let applied = false;
    const interleaved: NativeQuotaClient = {
      ...nativeMatching(),
      async info(database) {
        const base = await nativeMatching().info(database);
        if (!applied) return { ...base, policy: null, latest_change: null } as any;
        return {
          ...base,
          latest_change: { action: "define_quota", actor: "root", changed_at: "2026-07-26T00:00:00.000Z", generation: 2, operation_id: "op" },
          policy: { generation: 2, rules: base.policy!.rules },
        } as any;
      },
      async applyPolicy() {
        applied = true;
        return nativeMatching().applyPolicy();
      },
    };
    const result = await runProvisioningQuotaSaga(
      controlPlane(),
      interleaved,
      { subject: "user-1", email: "a@b.c", name: "Test", slug: "test", dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "trial" } },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("provisioning_error");
  });

  test("apply 后读回与本写一致正常收尾", async () => {
    let applied = false;
    const consistent: NativeQuotaClient = {
      ...nativeMatching(),
      async info(database) {
        const base = await nativeMatching().info(database);
        if (!applied) return { ...base, policy: null, latest_change: null } as any;
        return {
          ...base,
          latest_change: { action: "define_quota", actor: "root", changed_at: "2026-07-26T00:00:00.000Z", generation: 1, operation_id: "op" },
        } as any;
      },
      async applyPolicy() {
        applied = true;
        return nativeMatching().applyPolicy();
      },
    };
    const result = await runProvisioningQuotaSaga(
      controlPlane(),
      consistent,
      { subject: "user-1", email: "a@b.c", name: "Test", slug: "test", dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "trial" } },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );
    expect(result.kind).toBe("ready_for_template");
  });

  test("readback mismatch stays provisioning_error and never ready_for_template", async () => {
    const badNative: NativeQuotaClient = {
      ...nativeMatching(),
      async info(database) {
        return {
          database,
          format_version: 1,
          latest_change: null,
          observed_at: "2026-07-26T00:00:00.000Z",
          policy: null,
          ledger: { state: "ready", usage_trusted: true, active_epoch: 1 },
          usage: {
            table_buckets: [],
            tables: [],
            unmatched: { table: [], field: [], record: [] },
          },
        } as any;
      },
    };

    const result = await runProvisioningQuotaSaga(
      controlPlane(),
      badNative,
      {
        subject: "user-1",
        email: "a@b.c",
        name: "Test",
        slug: "test",
        dbName: "ws_test",
        resourceSource: { planKey: "trial", sourceKind: "trial" },
      },
      { now: new DateTime("2026-07-26T00:00:00.000Z") },
    );

    expect(result.kind).toBe("provisioning_error");
  });
});
