import { describe, expect, mock, spyOn, test } from "bun:test";
import { loadTemplateScripts, type WorkspaceTemplateScript } from "@surreal-ck/shared/workspace-template";
import type { TemplatePackScript } from "@surreal-ck/shared/template-packs";
import { NATIVE_QUOTA_EXPECTED_CONTRACT, type NativeQuotaInfo } from "@surreal-ck/shared/native-quota";
import { DateTime, QueryError, StringRecordId } from "surrealdb";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTemplatePhaseGate,
  createWorkspaceCreator,
  runProvisioningTransaction,
  type CreateWorkspaceClient,
  type CreateWorkspaceSessionFactory,
  withSelectiveConcurrentIndexBuilds,
} from "./create-workspace";
import { ProvisioningBudget } from "./provisioning-budget";
import type { IdpTokenScopeAdapter } from "./idp-scope-adapter";
import type { SurrealTokenScope } from "./workspace-scope";
import type { NativeQuotaClient } from "../db/native-quota/client";
import { AtomicConflictTimeout, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { WorkspaceProvisioningConflict } from "./provisioning-conflict";
import type {
  ProvisioningControlPlane,
  ProvisioningWorkspaceRecord,
} from "./provisioning-saga";
import { commercialProductRules, SEEDED_PLAN_LIMITS } from "../db/quota-plan-rules";
import type { EntitlementBaseCandidate } from "../quota/entitlement-resolver";
import { compileQuotaPolicy } from "../quota/policy-compiler";

class FakeDb implements CreateWorkspaceClient {
  constructor(
    readonly database: string,
    private readonly state: FakeDbState,
  ) {}

  async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
    this.state.queries.push({ sql, params, database: this.database });
    const normalized = sql.trim().replace(/\s+/g, " ");

    if (this.state.failOn && this.database === this.state.failOn.database && normalized.includes(this.state.failOn.match)) {
      throw new Error("simulated query failure");
    }

    if (normalized.includes("FROM workspace WHERE slug")) {
      const slug = params?.slug;
      return [this.state.existingSlugs.has(slug as string) ? [{ id: "workspace:existing" }] : []];
    }

    if (normalized.includes("DEFINE DATABASE")) {
      const dbName = readDbNameFromDdl(normalized, "DEFINE DATABASE");
      if (dbName && this.state.physicalDbNames.has(dbName)) {
        throw new Error(`Database ${dbName} already exists`);
      }
      if (dbName) this.state.physicalDbNames.add(dbName);
    }

    if (normalized.includes("REMOVE DATABASE")) {
      const dbName = readDbNameFromDdl(normalized, "REMOVE DATABASE");
      if (dbName) this.state.physicalDbNames.delete(dbName);
    }

    if (normalized.includes("FROM ONLY $workspace") && normalized.includes("workspace_quota_runtime")) {
      return [
        [{
          status: "active",
          desired_entitlement: `resource_entitlement:${this.state.lastDbName}_v1`,
          applied_entitlement: `resource_entitlement:${this.state.lastDbName}_v1`,
          desired_quota_projection: `quota_policy_projection:${this.state.lastDbName}_v1`,
          applied_quota_projection: `quota_policy_projection:${this.state.lastDbName}_v1`,
        }],
        [{
          ledger_state: "ready",
          usage_trusted: true,
          last_native_audit_at: new Date().toISOString(),
        }],
      ];
    }

    if (normalized.includes("workspace_quota_runtime")) {
      return [[{
        ledger_state: "ready",
        usage_trusted: true,
        last_native_audit_at: new Date().toISOString(),
      }]];
    }

    return [[]];
  }
}

type FakeDbState = {
  queries: Array<{ sql: string; params?: Record<string, unknown>; database: string }>;
  requestedSessions: string[];
  existingSlugs: Set<string>;
  existingDbNames: Set<string>;
  physicalDbNames: Set<string>;
  lastDbName: string;
  failOn?: { database: string; match: string };
};

function createFakeDbState(): FakeDbState {
  return {
    queries: [],
    requestedSessions: [],
    existingSlugs: new Set(),
    existingDbNames: new Set(),
    physicalDbNames: new Set(),
    lastDbName: "ws_abcdef123456",
  };
}

function fakeSessionFactory(state: FakeDbState): CreateWorkspaceSessionFactory {
  return async (database) => {
    state.requestedSessions.push(database);
    return new FakeDb(database, state);
  };
}

function readDbNameFromDdl(sql: string, prefix: "DEFINE DATABASE" | "REMOVE DATABASE"): string | null {
  const tail = sql.slice(sql.indexOf(prefix) + prefix.length).trim();
  return tail.match(/^([a-zA-Z0-9_]+)/)?.[1] ?? null;
}

function recordingIdpAdapter(): {
  adapter: IdpTokenScopeAdapter;
  calls: Array<{ subjectToken: string; scope: SurrealTokenScope }>;
} {
  const calls: Array<{ subjectToken: string; scope: SurrealTokenScope }> = [];
  return {
    calls,
    adapter: {
      async updateUserScope(input) {
        calls.push(input);
        return { accessToken: "scoped-token", expiresIn: 3600 };
      },
    },
  };
}

const templateScripts: WorkspaceTemplateScript[] = [
  { version: 1, name: "001-access.surql", sql: "DEFINE ACCESS admin ON DATABASE TYPE JWT URL 'x';" },
  { version: 2, name: "002-tables-core.surql", sql: "DEFINE TABLE user SCHEMAFULL;" },
  { version: 3, name: "003-tables-office.surql", sql: "DEFINE TABLE office_role SCHEMAFULL;" },
];

const selectedTemplatePacks: TemplatePackScript[] = [
  {
    name: "test-pack",
    fileName: "test-pack.surql",
    sql: 'INSERT INTO workbook_template { key: "test-pack" };',
  },
];

function planRevision(planKey = "trial") {
  const rules = commercialProductRules(SEEDED_PLAN_LIMITS.trial);
  return {
    id: new StringRecordId(`quota_plan_revision:${planKey}_v1`),
    template_kind: planKey === "trial" ? ("trial" as const) : ("commercial" as const),
    rules,
  };
}

function createMockControlPlane(state: FakeDbState): ProvisioningControlPlane {
  const stages: string[] = [];
  return {
    stages,
    async reserveWorkspace(input) {
      if (state.existingSlugs.has(input.slug)) return { kind: "slug-conflict" };
      if (state.existingDbNames.has(input.dbName)) return { kind: "db-name-conflict" };
      state.existingSlugs.add(input.slug);
      state.existingDbNames.add(input.dbName);
      state.lastDbName = input.dbName;
      const workspace: ProvisioningWorkspaceRecord = {
        id: new StringRecordId(`workspace:${input.dbName}`),
        dbName: input.dbName,
        slug: input.slug,
        name: input.name,
        ownerSubject: input.ownerSubject,
        status: "provisioning",
        stage: "reserved",
        quotaMigrationState: "not_started",
      };
      return { kind: "reserved", workspace, resumed: false };
    },
    async loadPlan(planKey) {
      if (planKey === "missing") return null;
      const revision = planRevision(planKey);
      return { planRevision: revision, rules: revision.rules };
    },
    async persistResourceSource(input) {
      const subscriptionId = new StringRecordId(`quota_subscription:${input.workspace.dbName}`);
      const candidate: EntitlementBaseCandidate = {
        subscription: {
          id: subscriptionId,
          billing_account: new StringRecordId("billing_account:personal"),
          source: "manual",
          status: input.sourceKind === "trial" ? "trialing" : "active",
          trial_start: input.sourceKind === "trial" ? new DateTime("2026-07-01T00:00:00.000Z") : undefined,
          // Keep the fixture active independently of the wall clock used by CI.
          trial_end: input.sourceKind === "trial" ? new DateTime("2099-01-01T00:00:00.000Z") : undefined,
        },
        item: {
          id: new StringRecordId(`quota_subscription_item:${input.workspace.dbName}`),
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
      stages.push(input.stage);
      if (input.status === "active") stages.push("active");
    },
    async markAppliedFromNative() {},
    async createPhysicalDatabase(dbName, resumed) {
      if (state.physicalDbNames.has(dbName)) return { kind: resumed ? "created" : "db-name-conflict" };
      state.physicalDbNames.add(dbName);
      return { kind: "created" };
    },
    async dropPhysicalDatabase(dbName) {
      state.physicalDbNames.delete(dbName);
      state.queries.push({
        sql: `REMOVE DATABASE IF EXISTS ${dbName};`,
        database: "_system",
      });
    },
    async releaseReservation(workspace) {
      state.existingSlugs.delete(workspace.slug);
      state.existingDbNames.delete(workspace.dbName);
    },
  } as ProvisioningControlPlane & { stages: string[] };
}

function createMockNative(planKey = "trial"): NativeQuotaClient {
  const rules = commercialProductRules(SEEDED_PLAN_LIMITS.trial);
  // Build a projection-compatible digest via the real compiler once.
  const entitlement = {
    id: new StringRecordId("resource_entitlement:probe"),
    workspace: new StringRecordId("workspace:probe"),
    revision: 1,
    source_type: "trial" as const,
    plan_revision: new StringRecordId(`quota_plan_revision:${planKey}_v1`),
    service_mode: "standard" as const,
    rules,
    source_digest: "x",
    effective_at: new DateTime("2026-07-01T00:00:00.000Z"),
    resolved_at: new DateTime("2026-07-01T00:00:00.000Z"),
    correlation_id: "probe",
  };
  const compiled = compileQuotaPolicy({
    projection: {
      id: new StringRecordId("quota_policy_projection:probe"),
      revision: 1,
      createdAt: new DateTime("2026-07-01T00:00:00.000Z"),
    },
    entitlement,
  });
  const digest = compiled.projection.canonical_digest;

  return {
    async info(database): Promise<NativeQuotaInfo> {
      return {
        format_version: NATIVE_QUOTA_EXPECTED_CONTRACT.infoFormatVersion,
        database,
        policy: {
          generation: 1,
          rules: compiled.projection.rules,
        },
        ledger: {
          state: "ready",
          usage_trusted: true,
        },
        usage: {
          tables: [],
        },
      } as NativeQuotaInfo;
    },
    async applyPolicy() {
      return {
        format_version: 1,
        operation_id: "op-1",
        outcome: "applied",
        generation: 1,
        digest,
      } as any;
    },
    async rebuild() {
      return {
        format_version: 1,
        operation_id: "rebuild-1",
        outcome: "ready",
      } as any;
    },
  };
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    subject: "user-123",
    subjectToken: "subject-token",
    email: "ada@example.test",
    name: "Acme Legal",
    slug: "acme",
    resourceSource: { planKey: "trial", sourceKind: "trial" as const },
    ...overrides,
  };
}

describe("workspace provisioning transactions", () => {
  test("retries the signed TiKV legacy conflict through an error cause", async () => {
    const error = new QueryError({
      kind: "Query",
      message: "Cannot COMMIT: Transaction conflict: fixture!qm. This transaction can be retried",
    });
    expect(error.isTransactionConflict).toBe(false);
    const query = mock(async () => ["committed"]);
    query.mockImplementationOnce(async () => { throw new Error("workspace write failed", { cause: error }); });
    expect(await runProvisioningTransaction({ query }, "BEGIN; CREATE workspace; COMMIT;")).toEqual(["committed"]);
    expect(query).toHaveBeenCalledTimes(2);
  });
  test("replays the entire transaction after a structured quota conflict", async () => {
    const sql = "BEGIN TRANSACTION; CREATE workspace; COMMIT TRANSACTION;";
    const params = { subject: "fixture" };
    let attempts = 0;
    const db = {
      async query(statement: string, bindings?: Record<string, unknown>) {
        expect(statement).toBe(sql);
        expect(bindings).toBe(params);
        if (++attempts <= 8) {
          throw { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
        }
        return ["committed"];
      },
    };
    expect(await runProvisioningTransaction(db, sql, params)).toEqual(["committed"]);
    expect(attempts).toBe(9);
  }, 10_000);

  test("does not retry an ambiguous commit or a nonretryable quota error", async () => {
    for (const error of [
      new Error("connection closed during commit"),
      { kind: "Quota", details: { code: "quota_conflict", retryable: false, details: {} } },
    ]) {
      let attempts = 0;
      const result = runProvisioningTransaction({
        async query() {
          attempts += 1;
          throw error;
        },
      }, "BEGIN TRANSACTION; COMMIT TRANSACTION;", {});
      expect(await result.catch((cause: unknown) => cause)).toBe(error);
      expect(attempts).toBe(1);
    }
  });

  test("persistent admission conflict exhausts the attempt limit", async () => {
    const conflict = { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
    const operation = mock(async () => { throw conflict; });
    expect(await retryAtomicConflict(operation, undefined, 3, 1_000).catch((error: unknown) => error)).toBe(conflict);
    expect(operation).toHaveBeenCalledTimes(3);
  });

  test("retry deadline includes time spent waiting for a stalled attempt", async () => {
    const conflict = { kind: "Quota", details: { code: "quota_conflict", retryable: true, details: {} } };
    const stalled = Promise.withResolvers<void>();
    const operation = mock(() => stalled.promise);
    operation.mockImplementationOnce(async () => { throw conflict; });
    await expect(retryAtomicConflict(operation, undefined, 24, 250)).rejects.toBeInstanceOf(AtomicConflictTimeout);
    expect(operation).toHaveBeenCalledTimes(2);
    stalled.reject(conflict);
    await Bun.sleep(30);
    expect(operation).toHaveBeenCalledTimes(2);
  });
});

describe("createWorkspace lifecycle", () => {
  test("requires an explicit resource source", async () => {
    const state = createFakeDbState();
    const { adapter } = recordingIdpAdapter();
    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace({
      ...baseInput(),
      resourceSource: { planKey: "" },
    });
    expect(result.kind).toBe("no-resource-source");
  });

  test("新工作区在 native policy 后应用模板脚本", async () => {
    const migrationsDir = await mkdtemp(join(tmpdir(), "surreal-ck-create-workspace-"));
    try {
      await writeFile(join(migrationsDir, "001-base.surql"), "-- base migration", "utf8");
      await writeFile(join(migrationsDir, "002-existing.surql"), "-- existing migration", "utf8");
      await writeFile(join(migrationsDir, "003-auto-discovered.surql"), "-- newly added fixture", "utf8");
      const state = createFakeDbState();
      const { adapter } = recordingIdpAdapter();
      const creator = createWorkspaceCreator({
        getDbSession: fakeSessionFactory(state),
        idpTokenScopeAdapter: adapter,
        loadTemplateScripts: () => loadTemplateScripts({ migrationsDir }),
        controlPlane: createMockControlPlane(state),
        nativeQuotaClient: createMockNative(),
        generateId: () => "abcdef123456",
        namespace: "main",
      });

      const result = await creator.createWorkspace(baseInput());
      expect(result.kind).toBe("created");

      const workspaceQueries = state.queries
        .filter((query) => query.database === "ws_abcdef123456")
        .map((query) => query.sql.trim())
        .filter((sql) => sql.startsWith("--"));
      expect(workspaceQueries.slice(0, 3)).toEqual([
        "-- base migration",
        "-- existing migration",
        "-- newly added fixture",
      ]);
    } finally {
      await rm(migrationsDir, { recursive: true });
    }
  });

  test("通用 schema 完成后播种部署选择的模板包", async () => {
    const state = createFakeDbState();
    const { adapter } = recordingIdpAdapter();
    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      loadTemplatePackScripts: async () => selectedTemplatePacks,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    await creator.createWorkspace(baseInput());

    const workspaceQueries = state.queries
      .filter((query) => query.database === "ws_abcdef123456")
      .map((query) => query.sql);
    expect(workspaceQueries.indexOf(selectedTemplatePacks[0]!.sql)).toBeGreaterThan(
      workspaceQueries.indexOf(templateScripts.at(-1)!.sql),
    );
  });

  test("模板包失败时进入 provisioning_error 且不签发 scope", async () => {
    const state = createFakeDbState();
    const { adapter, calls } = recordingIdpAdapter();
    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      loadTemplatePackScripts: async () => {
        throw new Error("unknown template pack: missing-pack");
      },
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result.kind).toBe("provisioning_error");
    expect(calls).toEqual([]);
    // Physical db retained for retry after policy applied
    expect(state.physicalDbNames.has("ws_abcdef123456")).toBe(true);
  });

  test("模板分步日志仅记录版本区间和耗时，单次开通聚合一行", async () => {
    const state = createFakeDbState();
    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state), idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => templateScripts, controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(), generateId: () => "abcdef123456", namespace: "main",
    });
    const log = spyOn(console, "info");
    try {
      expect((await creator.createWorkspace(baseInput())).kind).toBe("created");
      const lines = log.mock.calls.filter(([label]) => label === "[provisioning] template steps");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(String(lines[0]![1]))).toEqual({
        dbName: "ws_abcdef123456", interrupted: false,
        steps: templateScripts.map(({ version }) => ({ from: version, to: version, ms: expect.any(Number) })),
      });
    } finally {
      log.mockRestore();
    }
  });

  test("provisions with native policy before templates, then issues scope only when active", async () => {
    const state = createFakeDbState();
    const { adapter, calls } = recordingIdpAdapter();
    const controlPlane = createMockControlPlane(state);
    let applyOrder: string[] = [];
    const native = createMockNative();
    const wrappedNative: NativeQuotaClient = {
      async info(database) {
        applyOrder.push("info");
        return native.info(database);
      },
      async applyPolicy(input) {
        applyOrder.push("apply");
        return native.applyPolicy(input);
      },
      async rebuild(database) {
        applyOrder.push("rebuild");
        return native.rebuild(database);
      },
    };

    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane,
      nativeQuotaClient: wrappedNative,
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result).toEqual({
      kind: "created",
      slug: "acme",
      dbName: "ws_abcdef123456",
      accessToken: "scoped-token",
      expiresIn: 3600,
    });
    expect(applyOrder[0]).toBe("info");
    expect(applyOrder).not.toContain("apply");
    expect(calls).toEqual([
      { subjectToken: "subject-token", scope: { db: "ws_abcdef123456", ac: "admin" } },
    ]);

    const templateIndex = state.queries.findIndex(
      (q) => q.database === "ws_abcdef123456" && q.sql.includes("DEFINE ACCESS"),
    );
    expect(templateIndex).toBeGreaterThan(-1);
  });

  test("returns slug-conflict and never creates a database when slug already exists", async () => {
    const state = createFakeDbState();
    state.existingSlugs.add("acme");
    const { adapter, calls } = recordingIdpAdapter();

    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result).toEqual({ kind: "slug-conflict" });
    expect(state.physicalDbNames.has("ws_abcdef123456")).toBe(false);
    expect(calls).toEqual([]);
  });

  test("retries a recoverable reservation with its original database name", async () => {
    const state = createFakeDbState();
    state.lastDbName = "ws_recoverable";
    state.physicalDbNames.add("ws_recoverable");
    const baseControlPlane = createMockControlPlane(state);
    const controlPlane: ProvisioningControlPlane = {
      ...baseControlPlane,
      async reserveWorkspace() {
        return {
          kind: "reserved",
          resumed: true,
          workspace: {
            id: new StringRecordId("workspace:recoverable"),
            dbName: "ws_recoverable",
            slug: "acme",
            name: "Acme Legal",
            ownerSubject: "user-123",
            status: "provisioning_error",
            stage: "owner_seeded",
            quotaMigrationState: "native_verified",
          },
        };
      },
    };
    const { adapter, calls } = recordingIdpAdapter();
    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane,
      nativeQuotaClient: createMockNative(),
      generateId: () => "newcandidate12",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());

    expect(result).toMatchObject({
      kind: "created",
      slug: "acme",
      dbName: "ws_recoverable",
    });
    expect(state.requestedSessions).toContain("ws_recoverable");
    expect(calls).toEqual([
      {
        subjectToken: "subject-token",
        scope: { db: "ws_recoverable", ac: "admin" },
      },
    ]);
  });

  test("does not drop a pre-existing physical database when generated db name collides", async () => {
    const state = createFakeDbState();
    state.physicalDbNames.add("ws_abcdef123456");
    const { adapter, calls } = recordingIdpAdapter();
    const ids = ["abcdef123456", "fedcba654321"];

    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => ids.shift() ?? "unused",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result).toEqual({
      kind: "created",
      slug: "acme",
      dbName: "ws_fedcba654321",
      accessToken: "scoped-token",
      expiresIn: 3600,
    });
    expect(calls).toEqual([
      { subjectToken: "subject-token", scope: { db: "ws_fedcba654321", ac: "admin" } },
    ]);
  });

  test("returns scope-update-failed and keeps the database when IdP scope update fails", async () => {
    const state = createFakeDbState();
    const failingAdapter: IdpTokenScopeAdapter = {
      async updateUserScope() {
        throw new Error("idp unreachable");
      },
    };

    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: failingAdapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: createMockNative(),
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result).toEqual({
      kind: "scope-update-failed",
      slug: "acme",
      dbName: "ws_abcdef123456",
    });
    expect(state.physicalDbNames.has("ws_abcdef123456")).toBe(true);
  });

  test("policy readback failure never becomes active or issues scope", async () => {
    const state = createFakeDbState();
    const { adapter, calls } = recordingIdpAdapter();
    const native: NativeQuotaClient = {
      async info(database) {
        return {
          format_version: 1,
          database,
          policy: null,
          ledger: { state: "uninitialized", usage_trusted: false },
          usage: null,
        } as any;
      },
      async applyPolicy() {
        return { format_version: 1, operation_id: "x", outcome: "applied" } as any;
      },
      async rebuild() {
        return { format_version: 1, operation_id: "y", outcome: "ready" } as any;
      },
    };

    const creator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(state),
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: createMockControlPlane(state),
      nativeQuotaClient: native,
      generateId: () => "abcdef123456",
      namespace: "main",
    });

    const result = await creator.createWorkspace(baseInput());
    expect(result.kind).toBe("provisioning_error");
    expect(calls).toEqual([]);
  });
});

describe("withSelectiveConcurrentIndexBuilds", () => {
  test("空表索引保持阻塞，种子写入表的索引转 CONCURRENTLY", () => {
    const scripts = [
      { sql: "DEFINE TABLE empty_t SCHEMAFULL; DEFINE INDEX x1 ON TABLE empty_t FIELDS f1;" },
      { sql: "CREATE seeded_t CONTENT { a: 1 }; DEFINE INDEX x2 ON TABLE seeded_t FIELDS a;" },
      { sql: "DEFINE INDEX x3 ON seeded_t FIELDS a; DEFINE INDEX x4 ON TABLE empty_t FIELDS f1;" },
    ];
    const out = withSelectiveConcurrentIndexBuilds(scripts);
    expect(out[0]!.sql).not.toContain("CONCURRENTLY");
    // 同脚本先写种子后建索引：定义点表内已有数据
    expect(out[1]!.sql).toContain("x2 ON TABLE seeded_t FIELDS a CONCURRENTLY");
    // 跨脚本：earlier 迁移写入的表后续索引也转换
    expect(out[2]!.sql).toContain("x3 ON seeded_t FIELDS a CONCURRENTLY");
    expect(out[2]!.sql).not.toContain("x4 ON TABLE empty_t FIELDS f1 CONCURRENTLY");
  });

  test("已带 CONCURRENTLY 的语句不重复追加", () => {
    const scripts = [
      { sql: "CREATE t SET a = 1;" },
      { sql: "DEFINE INDEX x1 ON t FIELDS a CONCURRENTLY;" },
    ];
    const out = withSelectiveConcurrentIndexBuilds(scripts);
    expect(out[1]!.sql.match(/CONCURRENTLY/g)).toHaveLength(1);
  });
});

describe("createTemplatePhaseGate 取消语义", () => {
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  test("有空槽不报排队，满槽只报告实际队位", async () => {
    const acquire = createTemplatePhaseGate(2);
    const positions: number[] = [];
    const onWait = (position: number) => positions.push(position);
    const a = await acquire({ onWait });
    const b = await acquire({ onWait });
    const c = acquire({ onWait });
    const d = acquire({ onWait });
    expect(positions).toEqual([1, 2]);
    a.release();
    b.release();
    (await c).release();
    (await d).release();
  });

  test("超时的等待者被移出队列：永不拿槽，槽位让渡给下一个等待者", async () => {
    const acquire = createTemplatePhaseGate(1);
    const first = await acquire();

    const aborted = new AbortController();
    const waiting = new AbortController();
    // B 先入队，C 后入队。
    const bOutcome = acquire({ signal: aborted.signal }).then(
      () => "acquired",
      () => "rejected",
    );
    const cOutcome = acquire({ signal: waiting.signal }).then(
      handle => { handle.release(); return "acquired"; },
      () => "rejected",
    );
    await tick();
    // B 在队列中超时——必须在 C 之前、且永远拿不到槽。
    aborted.abort(new Error("budget timeout"));
    expect(await bOutcome).toBe("rejected");
    // 释放唯一槽位：C 获得，B 已被移出队列不参与让渡。
    first.release();
    expect(await cOutcome).toBe("acquired");
  });

  test("已中止的 signal 直接抛出：不入队、不占槽", async () => {
    const acquire = createTemplatePhaseGate(1);
    const first = await acquire();
    const controller = new AbortController();
    controller.abort(new Error("already dead"));
    await expect(acquire({ signal: controller.signal })).rejects.toThrow("already dead");
    // 队列无残留：后续等待者正常拿槽。
    const second = acquire();
    first.release();
    const handle = await second;
    expect(handle.waited).toBe(true);
    handle.release();
  });

  test("唤醒后立刻中止的竞态：拿槽即让渡，不带着失效上下文进入写入", async () => {
    const acquire = createTemplatePhaseGate(1);
    const first = await acquire();
    const controller = new AbortController();
    let acquired = false;
    const pending = acquire({ signal: controller.signal }).then(
      () => { acquired = true; },
      () => { acquired = false; },
    );
    await tick();
    // 同一拍内先释放（唤醒等待者）再中止——等待者拿槽后复查发现已中止，
    // 必须立刻让渡槽位并抛出，而不是进入模板写入。
    first.release();
    controller.abort(new Error("timeout after wake"));
    await pending;
    expect(acquired).toBe(false);
    // 槽位未丢失：新调用者可以立即拿到。
    const fresh = await acquire();
    expect(fresh.waited).toBe(false);
    fresh.release();
  });

  test("无 signal 的等待者行为不变：FIFO 让渡", async () => {
    const acquire = createTemplatePhaseGate(1);
    const first = await acquire();
    const second = acquire();
    first.release();
    const handle = await second;
    expect(handle.waited).toBe(true);
    handle.release();
  });
});

describe("模板槽位窄边界：预算二次检查过期时槽位确定性归还", () => {
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

  test("刚拿到槽但预算封装二次检查过期：槽归还、下一位能继续", async () => {
    // 与 create-workspace.ts 调用点同一模式：闭包捕获未交付句柄，抛错路径归还。
    // 假时钟控制预算读取；真实计时器 300s 在测试期间不会触发——只有二次
    // remaining() 检查会过期，确定性复现窄边界。
    const acquire = createTemplatePhaseGate(1);
    const first = await acquire();
    let now = 0;
    const budget = new ProvisioningBudget(() => now);

    let undeliveredSlot: { release: () => void } | undefined;
    let outcome: "delivered" | "thrown" | undefined;
    const attempt = (async () => {
      try {
        await budget.run(async signal => {
          const handle = await acquire({ signal });
          undeliveredSlot = handle;
          return handle;
        });
        undeliveredSlot = undefined;
        outcome = "delivered";
      } catch {
        undeliveredSlot?.release();
        outcome = "thrown";
      }
    })();
    await tick();
    // 等待者已入队。时钟推过预算 deadline，再释放槽——唤醒后竞态无输家
    // （真实计时器未火），但二次 remaining() 必过期。
    now += 400_000;
    first.release();
    await attempt;
    expect(outcome).toBe("thrown");
    // 槽一定归还：新调用者立即拿槽（若泄漏此处永久等待、测试超时失败）。
    const raced = await Promise.race([
      acquire().then(handle => ({ kind: "acquired" as const, handle })),
      new Promise<{ kind: "timeout" }>(resolve => setTimeout(() => resolve({ kind: "timeout" }), 2000)),
    ]);
    expect(raced.kind).toBe("acquired");
    if (raced.kind === "acquired") raced.handle.release();
  });
});

describe("foreground provisioning conflict resilience", () => {
  const tikvCatalogConflict = () => new QueryError({
    kind: "Query",
    message: "Cannot COMMIT: Transaction conflict: /*\\x00\\x00\\x00\\x00*\\x00\\x00\\x00\\x0c!cf. This transaction can be retried",
  });

  function createRealControlPlaneFixture(options?: {
    failMigrationOnceMatch?: string;
    failMigrationCountMatch?: { match: string; count: number };
    failMigrationFirstExecutionOnly?: string;
  }) {
    const rev = planRevision("pro");
    const planId = new StringRecordId("quota_plan:pro");
    const revWithPlan = { ...rev, plan: planId };
    let workspaceRow: Record<string, unknown> | undefined;
    let subscriptionItem: Record<string, unknown> | undefined;
    let subscriptionRow: Record<string, unknown> | undefined;
    let entitlementRow: Record<string, unknown> | undefined;
    let projectionRow: Record<string, unknown> | undefined;
    const physicalDbs = new Map<string, { id: number; name: string; comment: string }>();
    let reserveCalls = 0;
    let migrationCalls = 0;
    let migrationFailedOnce = false;
    let compensateCalls = 0;
    let firstExecution = "";
    const executions: string[] = [];

    const getDbSession: CreateWorkspaceSessionFactory = async (database) => ({
      async query(sql, params) {
        const normalized = sql.trim().replace(/\s+/g, " ");
        if (database === "_system") {
          if (normalized.includes("UPDATE provisioning_write_gate:global") && normalized.includes("RETURN VALUE id")) {
            return [[new StringRecordId("provisioning_write_gate:global")]];
          }
          if (normalized.includes("UPDATE provisioning_write_gate:global")) {
            return [[]];
          }
          if (normalized.includes("CREATE ONLY workspace CONTENT")) {
            reserveCalls += 1;
            const dbName = String(params?.dbName ?? "ws_realtest01");
            const exec = String(params?.execution ?? "");
            if (!firstExecution) firstExecution = exec;
            executions.push(exec);
            workspaceRow = {
              id: new StringRecordId(`workspace:${dbName}`),
              db_name: dbName,
              owner_subject: params?.subject,
              slug: params?.slug,
              name: params?.name,
              status: "provisioning",
              provisioning_stage: "reserved",
              provisioning_operation: params?.operation,
              provisioning_execution: exec,
              quota_migration_state: "not_started",
            };
            return [workspaceRow];
          }
          if (normalized.includes("FROM workspace WHERE slug = $slug") && !normalized.includes("DEFINE DATABASE")) {
            return [workspaceRow && workspaceRow.slug === params?.slug ? [workspaceRow] : []];
          }
          if (normalized.includes("SELECT id, active_revision FROM quota_plan")) {
            return [[{ id: planId, active_revision: rev.id }]];
          }
          if (normalized.includes("SELECT * FROM ONLY $revision")) {
            return [revWithPlan];
          }
          if (normalized.includes("FROM quota_subscription_item WHERE workspace")) {
            return [subscriptionItem ? [subscriptionItem] : []];
          }
          if (normalized.includes("SELECT * FROM ONLY $subscription")) {
            return [subscriptionRow ?? null];
          }
          if (normalized.includes("CREATE ONLY workspace_provisioning_compensation")) {
            compensateCalls += 1;
            const dbName = String(params?.dbName ?? "");
            physicalDbs.delete(dbName);
            workspaceRow = undefined;
            subscriptionItem = undefined;
            subscriptionRow = undefined;
            entitlementRow = undefined;
            projectionRow = undefined;
            return [[]];
          }
          if (normalized.includes("quota_subscription_item") && normalized.includes("CREATE ONLY")) {
            subscriptionRow = {
              id: new StringRecordId(`quota_subscription:${params?.subscriptionKey}`),
              billing_account: new StringRecordId("billing_account:personal"),
              source: params?.subscriptionSource,
              status: params?.subscriptionStatus,
            };
            subscriptionItem = {
              id: new StringRecordId(`quota_subscription_item:${params?.itemKey}`),
              subscription: subscriptionRow.id,
              workspace: params?.workspace,
              plan_revision: params?.planRevision,
              status: "active",
              effective_from: params?.effectiveAt,
            };
            return [[]];
          }
          if (normalized.includes("SELECT id FROM ONLY $entitlementId")) {
            return [entitlementRow ?? null, projectionRow ?? null];
          }
          if (normalized.includes("CREATE $entitlementId CONTENT")) {
            entitlementRow = { id: params?.entitlementId, ...(params?.entitlement as object) };
            projectionRow = { id: params?.projectionId, ...(params?.projection as object) };
            if (workspaceRow) {
              workspaceRow.desired_entitlement = params?.entitlementId;
              workspaceRow.desired_quota_projection = params?.projectionId;
            }
            return [[]];
          }
          if (normalized.includes("DEFINE DATABASE")) {
            const dbName = readDbNameFromDdl(normalized, "DEFINE DATABASE") ?? String(params?.dbName ?? "");
            const marker = String(params?.marker ?? "m1");
            physicalDbs.set(dbName, { id: 1, name: dbName, comment: marker });
            if (workspaceRow) {
              workspaceRow.provisioning_database_id = 1;
              workspaceRow.provisioning_database_marker = marker;
            }
            return [[]];
          }
          if (normalized.includes("SELECT status, desired_entitlement") && normalized.includes("workspace_quota_runtime")) {
            return [
              {
                status: "active",
                desired_entitlement: workspaceRow?.desired_entitlement,
                applied_entitlement: workspaceRow?.applied_entitlement,
                desired_quota_projection: workspaceRow?.desired_quota_projection,
                applied_quota_projection: workspaceRow?.applied_quota_projection,
              },
              {
                ledger_state: "ready",
                usage_trusted: true,
                last_native_audit_at: DateTime.now(),
              },
            ];
          }
          if (normalized.includes("applied_entitlement = $entitlementId") && workspaceRow) {
            workspaceRow.applied_entitlement = params?.entitlementId;
            workspaceRow.applied_quota_projection = params?.projectionId;
            return [[]];
          }
          if (normalized.includes("provisioning_stage = IF") && workspaceRow) {
            if (params?.status === "active") workspaceRow.status = "active";
            if (params?.quotaMigrationState) workspaceRow.quota_migration_state = params.quotaMigrationState;
            if (params?.appliedEntitlement) workspaceRow.applied_entitlement = params.appliedEntitlement;
            if (params?.appliedQuotaProjection) workspaceRow.applied_quota_projection = params.appliedQuotaProjection;
            if (params?.desiredEntitlement) workspaceRow.desired_entitlement = params.desiredEntitlement;
            if (params?.desiredQuotaProjection) workspaceRow.desired_quota_projection = params.desiredQuotaProjection;
            if (params?.stage) workspaceRow.provisioning_stage = params.stage;
            return [[]];
          }
          if (normalized.includes("provisioning_lease_until = NONE")) {
            return [[]];
          }
          if (normalized.includes("RETURN { renewed: true }")) {
            return [[{ renewed: true }]];
          }
          return [[]];
        }

        // Workspace DB query (wrapped in fencedWrite when !injectedControlPlane)
        if (options?.failMigrationOnceMatch && normalized.includes(options.failMigrationOnceMatch)) {
          migrationCalls += 1;
          if (!migrationFailedOnce) {
            migrationFailedOnce = true;
            throw tikvCatalogConflict();
          }
        }
        if (options?.failMigrationCountMatch && normalized.includes(options.failMigrationCountMatch.match)) {
          migrationCalls += 1;
          if (migrationCalls <= options.failMigrationCountMatch.count) {
            throw tikvCatalogConflict();
          }
        }
        if (options?.failMigrationFirstExecutionOnly && normalized.includes(options.failMigrationFirstExecutionOnly)) {
          migrationCalls += 1;
          if (String(params?.execution ?? "") === firstExecution) {
            throw tikvCatalogConflict();
          }
        }
        // fencedWrite slices result.slice(10, -1), so return 12 slots.
        return Array.from({ length: 12 }, () => []);
      },
    });

    return {
      getDbSession,
      stats: () => ({
        reserveCalls,
        migrationCalls,
        compensateCalls,
        executions,
        workspaceCount: workspaceRow ? 1 : 0,
        physicalDbCount: physicalDbs.size,
      }),
    };
  }

  test("真实 fencedWrite 单步迁移遇可重试 TiKV 冲突时原地重试，不整库回滚", async () => {
    const fixture = createRealControlPlaneFixture({
      failMigrationOnceMatch: "DEFINE FIELD lifecycle",
    });
    const { adapter } = recordingIdpAdapter();
    const creator = createWorkspaceCreator({
      getDbSession: fixture.getDbSession,
      idpTokenScopeAdapter: adapter,
      loadTemplateScripts: async () => [
        { version: 1, name: "001-access.surql", sql: "DEFINE ACCESS admin ON DATABASE TYPE JWT URL 'x';" },
        { version: 2, name: "106-workbook-trash.surql", sql: "DEFINE FIELD lifecycle ON TABLE workbook TYPE string;" },
      ],
      loadTemplatePackScripts: async () => [],
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "realmig00001",
      namespace: "main",
    });

    const manualInput = (operationId: string) => baseInput({
      operationId,
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    });

    const result = await creator.createWorkspace(manualInput("op-mig-1"));
    expect(result).toMatchObject({ kind: "created", dbName: "ws_realmig00001" });
    expect(fixture.stats().migrationCalls).toBe(2);
    expect(fixture.stats().reserveCalls).toBe(1);
    expect(fixture.stats().compensateCalls).toBe(0);
    expect(fixture.stats().workspaceCount).toBe(1);
  });

  test("单步迁移前 5 次冲突透明成功；持续满 6 次后补偿并抛 409，原请求重投成功且仅 1 个工作区", async () => {
    // 5 次连续冲突：第 6 次（PROVISIONING_MAX_ATTEMPTS）在服务端内部透明成功，零补偿。
    const transient = createRealControlPlaneFixture({
      failMigrationCountMatch: { match: "DEFINE FIELD lifecycle", count: 5 },
    });
    const transientCreator = createWorkspaceCreator({
      getDbSession: transient.getDbSession,
      idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => [
        { version: 1, name: "001-access.surql", sql: "DEFINE ACCESS admin ON DATABASE TYPE JWT URL 'x';" },
        { version: 2, name: "106-workbook-trash.surql", sql: "DEFINE FIELD lifecycle ON TABLE workbook TYPE string;" },
      ],
      loadTemplatePackScripts: async () => [],
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "realtrans001",
      namespace: "main",
    });
    const transientResult = await transientCreator.createWorkspace(baseInput({
      operationId: "op-trans-1",
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    }));
    expect(transientResult).toMatchObject({ kind: "created", dbName: "ws_realtrans001" });
    expect(transient.stats().migrationCalls).toBe(6);
    expect(transient.stats().compensateCalls).toBe(0);
    expect(transient.stats().workspaceCount).toBe(1);

    // 6 次连续冲突：耗尽后补偿清理并抛 WorkspaceProvisioningConflict（绝不 6×3=18）。
    const exhausted = createRealControlPlaneFixture({
      failMigrationCountMatch: { match: "DEFINE FIELD lifecycle", count: 6 },
    });
    const exhaustedCreator = createWorkspaceCreator({
      getDbSession: exhausted.getDbSession,
      idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => [
        { version: 1, name: "001-access.surql", sql: "DEFINE ACCESS admin ON DATABASE TYPE JWT URL 'x';" },
        { version: 2, name: "106-workbook-trash.surql", sql: "DEFINE FIELD lifecycle ON TABLE workbook TYPE string;" },
      ],
      loadTemplatePackScripts: async () => [],
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "realexh00001",
      namespace: "main",
    });
    const sameInput = baseInput({
      operationId: "op-exh-1",
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    });
    await expect(exhaustedCreator.createWorkspace(sameInput))
      .rejects.toBeInstanceOf(WorkspaceProvisioningConflict);
    expect(exhausted.stats().migrationCalls).toBe(6);
    expect(exhausted.stats().compensateCalls).toBe(1);
    expect(exhausted.stats().workspaceCount).toBe(0);
    expect(exhausted.stats().physicalDbCount).toBe(0);

    // 相同原请求（同 slug / 同 operationId）重新提交后成功且仅生成 1 个工作区。
    const replayResult = await exhaustedCreator.createWorkspace(sameInput);
    expect(replayResult).toMatchObject({ kind: "created", dbName: "ws_realexh00001" });
    expect(exhausted.stats().workspaceCount).toBe(1);
    expect(exhausted.stats().physicalDbCount).toBe(1);
  });

  test("模板包脚本遇可重试 TiKV 冲突时原地重试，不整库回滚", async () => {
    const fixture = createRealControlPlaneFixture({
      failMigrationOnceMatch: "INSERT INTO workbook_template",
    });
    const creator = createWorkspaceCreator({
      getDbSession: fixture.getDbSession,
      idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => templateScripts,
      loadTemplatePackScripts: async () => selectedTemplatePacks,
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "realpack0001",
      namespace: "main",
    });
    const result = await creator.createWorkspace(baseInput({
      operationId: "op-pack-1",
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    }));
    expect(result).toMatchObject({ kind: "created", dbName: "ws_realpack0001" });
    expect(fixture.stats().migrationCalls).toBe(2);
    expect(fixture.stats().compensateCalls).toBe(0);
    expect(fixture.stats().workspaceCount).toBe(1);
  });

  test("AtomicConflictTimeout 与 fence-lost 仍 1 次即 fail-closed", async () => {
    const throwingControlPlane = (makeError: () => Error) => {
      let calls = 0;
      const base = createMockControlPlane(createFakeDbState());
      const controlPlane: ProvisioningControlPlane = {
        ...base,
        async reserveWorkspace() {
          calls += 1;
          throw makeError();
        },
      };
      return { controlPlane, getCalls: () => calls };
    };

    const timedOut = throwingControlPlane(() => new AtomicConflictTimeout());
    const timeoutCreator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(createFakeDbState()),
      idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: timedOut.controlPlane,
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "timeout00001",
      namespace: "main",
    });
    await expect(timeoutCreator.createWorkspace(baseInput({
      operationId: "op-timeout",
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    }))).rejects.toBeInstanceOf(AtomicConflictTimeout);
    expect(timedOut.getCalls()).toBe(1);

    const fenceLost = throwingControlPlane(() => new Error("workspace-provisioning-fence-lost"));
    const fenceCreator = createWorkspaceCreator({
      getDbSession: fakeSessionFactory(createFakeDbState()),
      idpTokenScopeAdapter: recordingIdpAdapter().adapter,
      loadTemplateScripts: async () => templateScripts,
      controlPlane: fenceLost.controlPlane,
      nativeQuotaClient: createMockNative(),
      useReserve: false,
      generateId: () => "fencelost001",
      namespace: "main",
    });
    await expect(fenceCreator.createWorkspace(baseInput({
      operationId: "op-fence",
      resourceSource: { planKey: "pro", sourceKind: "manual" },
    }))).rejects.toBeInstanceOf(WorkspaceProvisioningConflict);
    expect(fenceLost.getCalls()).toBe(1);
  });
});
