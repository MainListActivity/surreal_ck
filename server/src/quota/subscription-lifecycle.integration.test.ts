import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime, jsonify, StringRecordId, Surreal } from "surrealdb";
import { SurrealNativeQuotaClient } from "../db/native-quota/client";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { SurrealQuotaControlPlaneStore } from "./control-plane-store";
import { SurrealEntitlementRefreshService } from "./entitlement-refresh";
import { SurrealLifecycleBoundarySweepHandler } from "./lifecycle-sweep";
import { SurrealQuotaLifecycleStore } from "./lifecycle-store";
import { PolicyCompileError } from "./policy-compiler";
import {
  type EntitlementRefreshPort,
  type OperatorIntentClaim,
  type OperatorIntentSubmission,
  operatorIntentDigest,
  type OperatorMutationResult,
  type ProviderSubscriptionEventInput,
  QuotaLifecycleCoordinator,
} from "./subscription-lifecycle";
import { SurrealQuotaAuthorityReader } from "./quota-authority-reader";
import { SurrealQuotaObservationStore } from "./quota-observation";
import { SurrealQuotaNotificationService } from "./quota-notifications";
import { SurrealQuotaOpsConsole } from "./quota-ops-console";
import { QuotaReconciler, type MaterializationLease } from "./reconciler";

const RUN_INTEGRATION =
  process.env.RUN_LOCAL_SURREALDB_QUOTA_LIFECYCLE_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
const database = "_system";
const migrationsUrl = new URL(
  "../../../shared/sql/system/",
  import.meta.url,
);

let endpoint = "";
let workingDirectory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let db: Surreal | undefined;

function id(value: string): StringRecordId {
  return new StringRecordId(value);
}

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") {
        listener.close();
        reject(new Error("failed to allocate SurrealDB port"));
        return;
      }
      listener.close((error) =>
        error ? reject(error) : resolve(address.port)
      );
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn([
      surrealBinary,
      "is-ready",
      "--endpoint",
      endpoint,
    ], { stdout: "ignore", stderr: "ignore" });
    if (await probe.exited === 0) return;
    await Bun.sleep(100);
  }
  throw new Error("local SurrealDB did not become ready");
}

function queryClient() {
  if (!db) throw new Error("integration database not initialized");
  return {
    query: async <T = unknown>(
      sql: string,
      params?: Record<string, unknown>,
    ): Promise<T> => await db!.query(sql, params) as T,
  };
}

function rows(result: unknown, statement = 0): Record<string, unknown>[] {
  const value = Array.isArray(result) ? result[statement] : undefined;
  const normalized = jsonify(value);
  if (Array.isArray(normalized)) {
    return normalized as Record<string, unknown>[];
  }
  return typeof normalized === "object" && normalized !== null
    ? [normalized as Record<string, unknown>]
    : [];
}

beforeAll(async () => {
  if (!RUN_INTEGRATION) return;
  workingDirectory = await mkdtemp(
    join(tmpdir(), "surreal-ck-quota-lifecycle-"),
  );
  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  server = Bun.spawn([
    surrealBinary,
    "start",
    "--no-banner",
    "--log",
    "none",
    "--bind",
    `127.0.0.1:${port}`,
    "--user",
    "root",
    "--pass",
    "root",
    `rocksdb:${join(workingDirectory, "data")}`,
  ], {
    cwd: workingDirectory,
    stdout: "ignore",
    stderr: "pipe",
  });
  await waitUntilReady();

  db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
  });
  await db.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace};`);
  await db.use({ namespace });
  await db.query(`DEFINE DATABASE IF NOT EXISTS ${database};`);
  await db.query("DEFINE DATABASE IF NOT EXISTS ws_acme;");
  await db.use({ namespace, database });
  const migrations = (await readdir(migrationsUrl))
    .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
    .sort();
  for (const migration of migrations) {
    await db.query(await readFile(new URL(migration, migrationsUrl), "utf8"));
  }
  await seedQuotaPlans({
    namespace,
    createdBySubject: "system:test",
    getDbSession: async () => queryClient(),
  });
  await db.query(`
    CREATE workspace:acme CONTENT {
      db_name: "ws_acme",
      owner_subject: "operator:alice",
      slug: "acme",
      name: "Acme",
      status: "active"
    };
    CREATE billing_account:acme CONTENT {
      account_key: "acme",
      name: "Acme Billing",
      kind: "team",
      status: "active"
    };
    CREATE billing_account:beta CONTENT {
      account_key: "beta",
      name: "Beta Billing",
      kind: "team",
      status: "active"
    };
    CREATE billing_account_member:alice CONTENT {
      billing_account: billing_account:acme,
      subject: "operator:alice",
      role: "owner",
      status: "active"
    };
    CREATE user_workspace_index:alice CONTENT {
      subject: "operator:alice",
      workspace: workspace:acme,
      db_name: "ws_acme",
      role: "admin"
    };
    CREATE user_workspace_index:precreated CONTENT {
      workspace: workspace:acme,
      db_name: "ws_acme",
      role: "participant"
    };
    -- 生产遗留坏行形态：name 非字符串（行先于严格字段类型写入）。
    ALTER DATABASE COMPATIBILITY 3;
    DEFINE FIELD OVERWRITE name ON TABLE workspace TYPE any;
    DEFINE FIELD OVERWRITE name ON TABLE billing_account TYPE any;
    CREATE workspace:badname CONTENT {
      slug: "badname",
      name: { broken: true },
      status: "active",
      db_name: "ws_badname",
      owner_subject: "owner:bad"
    };
    CREATE billing_account:badacct CONTENT {
      account_key: "badacct",
      status: "active",
      kind: "team"
    };
    DEFINE FIELD OVERWRITE name ON TABLE workspace TYPE string;
    DEFINE FIELD OVERWRITE name ON TABLE billing_account TYPE string;
    ALTER DATABASE COMPATIBILITY 4;
    CREATE platform_operator:alice CONTENT {
      subject: "operator:alice",
      display_name: "Alice",
      status: "active"
    };
    CREATE platform_operator_capability:alice_subscription CONTENT {
      operator: platform_operator:alice,
      capability: "subscription.manage",
      status: "active",
      granted_by_subject: "system:test"
    };
    CREATE platform_operator_capability:alice_quota_read CONTENT {
      operator: platform_operator:alice,
      capability: "quota.read",
      status: "active",
      granted_by_subject: "system:test"
    };
  `);
});

afterAll(async () => {
  await db?.close();
  server?.kill();
  if (server) await server.exited;
  if (workingDirectory) {
    await rm(workingDirectory, { force: true, recursive: true });
  }
});

function manualAssignment(
  requestId: string,
  effectiveAt: DateTime,
): OperatorIntentSubmission {
  return {
    kind: "subscription_upsert",
    actorSubject: "operator:alice",
    actorCapability: "subscription.manage",
    requestId,
    workspace: id("workspace:acme"),
    billingAccount: id("billing_account:acme"),
    customerReason: "客户确认订阅 Plus",
    operatorReason: "手工付款记录已复核",
    effectiveAt,
    input: {
      mode: "manual_assignment",
      workspace: id("workspace:acme"),
      billing_account: id("billing_account:acme"),
      plan_revision: id("quota_plan_revision:plus_v1"),
      source: "manual",
      status: "active",
    },
    impactPreview: {
      desired_plan: "plus",
      applies_after_native_readback: true,
    },
    correlationId: `corr-${requestId}`,
  };
}

function providerEvent(
  eventId: string,
  revision: number,
  status: "active" | "past_due",
): ProviderSubscriptionEventInput {
  return {
    provider: "stripe",
    eventId,
    eventType: "customer.subscription.updated",
    providerObjectId: "sub_provider_1",
    payloadDigest: `digest-${eventId}`,
    safePayload: { object_kind: "subscription" },
    signatureVerifiedAt: new DateTime("2026-08-01T00:00:00.000Z"),
    correlationId: `corr-${eventId}`,
    snapshot: {
      billingAccount: id("billing_account:acme"),
      providerCustomerId: "cus_acme",
      providerSubscriptionId: "sub_provider_1",
      sourceRevision: revision,
      status,
      currentPeriodEnd: new DateTime("2026-09-01T00:00:00.000Z"),
      graceUntil: status === "past_due"
        ? new DateTime("2026-08-08T00:00:00.000Z")
        : undefined,
      cancelAtPeriodEnd: false,
    },
  };
}

describe("quota subscription lifecycle against local SurrealDB", () => {
  localTest("seeds fixed worker rows without inventing success or overwriting live state", async () => {
    const client = queryClient();
    const heartbeats = rows(await client.query("SELECT * FROM quota_worker_heartbeat;"));
    expect(heartbeats.map(row => row.loop).sort()).toEqual([
      "lifecycle-boundaries", "materialization", "native-audit",
      "operator-intents", "paddle-events", "provider-events",
    ]);
    for (const row of heartbeats) {
      expect(Number(row.tick_count)).toBe(0);
      expect(row.last_success_at).toBeUndefined();
    }
    await client.query(`
      UPDATE quota_worker_heartbeat:paddle_events
        SET worker_id = "existing", tick_count = 7, consecutive_errors = 2, timeouts = 1,
          last_tick_at = d"2026-12-21T05:00:00Z", last_success_at = d"2026-12-21T04:59:00Z",
          last_error_code = "fixture-error", last_error_at = d"2026-12-21T05:00:00Z";
      UPDATE quota_sweep_cursor
        SET lease_owner = "worker-existing", lease_expires_at = d"2026-12-21T06:00:00Z",
          fencing_token = 9, cursor = "workspace:acme", epoch = 4, attempt_count = 5,
          last_started_at = d"2026-12-21T05:00:00Z", next_attempt_at = d"2026-12-21T05:01:00Z"
        WHERE sweep_name = "native_audit_sweep";
    `);
    const readFixedRows = async () => ({
      heartbeats: rows(await client.query("SELECT * FROM quota_worker_heartbeat ORDER BY id;")),
      cursors: rows(await client.query("SELECT * FROM quota_sweep_cursor ORDER BY id;")),
    });
    const before = await readFixedRows();
    expect(before.cursors).toHaveLength(2);
    expect(before.heartbeats.find(row => row.loop === "paddle-events")).toMatchObject({
      worker_id: "existing", tick_count: 7, consecutive_errors: 2, timeouts: 1,
    });
    expect(before.cursors.find(row => row.sweep_name === "native_audit_sweep")).toMatchObject({
      lease_owner: "worker-existing", fencing_token: 9, cursor: "workspace:acme", epoch: 4, attempt_count: 5,
    });
    const migration = await readFile(new URL("098-quota-worker-fixed-rows.surql", migrationsUrl), "utf8");
    await client.query(migration);
    await client.query(migration);
    expect(await readFixedRows()).toEqual(before);

    // claimSweep is unchanged from the previous release: it can claim a seeded
    // idle cursor but must not take over an existing, unexpired lease.
    const control = new SurrealQuotaControlPlaneStore(client);
    const now = new DateTime("2026-12-21T05:30:00Z");
    await expect(control.claimSweep({
      name: "native_audit_sweep", workerId: "other", now, leaseDurationMs: 60_000,
    })).resolves.toBeUndefined();
    expect((await readFixedRows()).cursors.find(row => row.sweep_name === "native_audit_sweep")).toMatchObject({
      lease_owner: "worker-existing", fencing_token: 9, cursor: "workspace:acme", epoch: 4, attempt_count: 5,
    });
    const baselineLease = await control.claimSweep({
      name: "control_plane_sweep", workerId: "old-worker", now, leaseDurationMs: 60_000,
    });
    expect(baselineLease?.workerId).toBe("old-worker");
    expect(Number(baselineLease?.fencingToken)).toBe(1);
  });

  localTest(
    "persists scheduled intent, isolates capabilities, materializes before applied mode, and rejects provider rollback",
    async () => {
      const client = queryClient();
      const store = new SurrealQuotaLifecycleStore(client);
      const controlStore = new SurrealQuotaControlPlaneStore(client);
      const nativeQuota = new SurrealNativeQuotaClient(client);
      let reconcileNow = new DateTime("2026-08-01T00:00:00.000Z");
      const reconciler = new QuotaReconciler(controlStore, nativeQuota, {
        clock: { now: () => reconcileNow },
        random: () => 0,
      });
      const reconcileNext = async (
        at: DateTime,
      ): Promise<{
        lease: MaterializationLease;
        info: Awaited<ReturnType<SurrealNativeQuotaClient["info"]>>;
      }> => {
        reconcileNow = at;
        const lease = await controlStore.claimNextMaterialization({
          workerId: "materializer-a",
          now: at,
          leaseDurationMs: 30_000,
        });
        if (!lease) throw new Error("expected materialization");
        await expect(reconciler.reconcile(lease)).resolves.toMatchObject({
          kind: "succeeded",
        });
        const info = await nativeQuota.info(lease.database);
        expect(info.policy?.generation).toBeGreaterThan(0);
        expect(info.ledger).toMatchObject({
          state: "ready",
          usage_trusted: true,
        });
        return { lease, info };
      };
      const effectiveAt = new DateTime("2026-08-01T00:00:10.000Z");
      const submission = manualAssignment("manual-plus-1", effectiveAt);
      const persisted = await store.persistOperatorIntent({
        ...submission,
        requiredCapability: "subscription.manage",
        inputDigest: operatorIntentDigest(submission),
        now: new DateTime("2026-08-01T00:00:00.000Z"),
      });
      expect(persisted.kind).toBe("accepted");
      await expect(store.persistOperatorIntent({
        ...submission,
        requiredCapability: "subscription.manage",
        inputDigest: operatorIntentDigest(submission),
        now: new DateTime("2026-08-01T00:00:01.000Z"),
      })).resolves.toMatchObject({ kind: "duplicate" });
      await expect(store.claimOperatorIntent({
        workerId: "worker-a",
        now: new DateTime("2026-08-01T00:00:09.999Z"),
        leaseDurationMs: 1_000,
      })).resolves.toBeUndefined();

      await expect(store.persistOperatorIntent({
        ...submission,
        kind: "override_schedule",
        actorCapability: "override.manage",
        requestId: "forbidden-override",
        input: {
          workspace: id("workspace:acme"),
          patches: [],
        },
        requiredCapability: "override.manage",
        inputDigest: "forbidden",
        now: new DateTime("2026-08-01T00:00:00.000Z"),
      })).rejects.toThrow();

      const claim = await store.claimOperatorIntent({
        workerId: "worker-a",
        now: effectiveAt,
        leaseDurationMs: 10_000,
      });
      expect(claim?.kind).toBe("subscription_upsert");
      if (!claim) throw new Error("expected due operator intent");
      const mutation = await store.applyOperatorMutation(claim);
      expect(mutation.workspaces.map(String)).toEqual(["workspace:acme"]);
      expect(await store.settleOperatorIntent(
        claim,
        {},
        new DateTime("2026-08-01T00:00:10.001Z"),
      )).toBeTrue();

      const beforeRefresh = await db!.query(
        "SELECT desired_entitlement, applied_entitlement FROM ONLY workspace:acme;",
      );
      expect(rows(beforeRefresh)[0]?.desired_entitlement).toBeUndefined();
      expect(rows(beforeRefresh)[0]?.applied_entitlement).toBeUndefined();

      const refresher = new SurrealEntitlementRefreshService(client);
      const refreshed = await refresher.refreshWorkspace({
        workspace: id("workspace:acme"),
        at: effectiveAt,
        operationKind: "manual_assignment",
        actorKind: "operator",
        actorSubject: "operator:alice",
        authorizedCapability: "subscription.manage",
        requestId: "manual-plus-1",
        correlationId: "corr-manual-plus-1",
        causationId: claim.intent.toString(),
      });
      expect(refreshed.materializationOperation).toBeDefined();
      const pending = await db!.query(
        `
          SELECT desired_entitlement, applied_entitlement
          FROM ONLY workspace:acme;
          SELECT service_mode, sync_state
          FROM workspace_quota_runtime
          WHERE workspace = workspace:acme;
        `,
      );
      expect(rows(pending, 0)[0]?.desired_entitlement).toBeDefined();
      expect(rows(pending, 0)[0]?.applied_entitlement).toBeUndefined();
      expect(rows(pending, 1)[0]).toMatchObject({
        service_mode: "retention",
        sync_state: "pending",
      });

      const { lease: materialization, info: plusInfo } = await reconcileNext(
        new DateTime("2026-08-01T00:00:11.000Z"),
      );
      expect(materialization?.serviceMode).toBe("standard");
      expect(plusInfo.policy?.rules).toEqual(materialization.projection.rules);
      const applied = await db!.query(
        `
          SELECT desired_entitlement, applied_entitlement
          FROM ONLY workspace:acme;
          SELECT service_mode, sync_state
          FROM workspace_quota_runtime
          WHERE workspace = workspace:acme;
        `,
      );
      expect(rows(applied, 0)[0]?.applied_entitlement).toEqual(
        rows(applied, 0)[0]?.desired_entitlement,
      );
      expect(rows(applied, 1)[0]).toMatchObject({
        service_mode: "standard",
        sync_state: "in_sync",
      });

      const authorityReader = new SurrealQuotaAuthorityReader({ db: client });
      const authority = await authorityReader.findWorkspaceAuthority({
        slug: "acme",
        actor: { subject: "operator:alice" },
      });
      expect(authority).toMatchObject({
        workspace: { record: "workspace:acme", database: "ws_acme" },
        workspaceRole: "admin",
        billingRole: "owner",
        appliedEntitlement: { planKey: "plus" },
      });
      await expect(authorityReader.findBillingAuthority({
        accountKey: "acme",
        actor: { subject: "operator:alice" },
      })).resolves.toMatchObject({
        account: { accountKey: "acme" },
        workspaces: [{ workspace: { record: "workspace:acme" } }],
      });
      await expect(authorityReader.findBillingAuthority({
        accountKey: "beta",
        actor: { subject: "operator:alice" },
      })).resolves.toBeNull();

      const opsConsole = new SurrealQuotaOpsConsole({ db: client });
      const opsContext = await opsConsole.getContext({
        actor: { subject: "operator:alice" },
      });
      expect(opsContext).toMatchObject({
        viewer: {
          capabilities: ["quota.read", "subscription.manage"],
        },
      });
      expect(opsContext?.plans.map((plan) => plan.plan_key)).toEqual(
        expect.arrayContaining(["plus", "pro", "max"]),
      );
      const opsSearch = await opsConsole.search({
        actor: { subject: "operator:alice" },
        query: "acme",
        limit: 25,
      });
      expect(opsSearch?.results.some((result) =>
        result.kind === "workspace"
        && result.workspace.slug === "acme"
      )).toBeTrue();
      expect(opsSearch?.results.some((result) =>
        result.kind === "billing_account"
        && result.billing_account.account_key === "acme"
      )).toBeTrue();
      // 坏行（name 非字符串/缺失）不得让 search 抛错，行本身可检索且 name 降级为空。
      const badSearch = await opsConsole.search({
        actor: { subject: "operator:alice" },
        query: "bad",
        limit: 100,
      });
      const badWorkspace = badSearch?.results.find((result) =>
        result.kind === "workspace" && result.workspace.slug === "badname"
      );
      expect(badWorkspace && badWorkspace.kind === "workspace"
        ? badWorkspace.workspace.name
        : undefined).toBe("");
      const emptySearch = await opsConsole.search({
        actor: { subject: "operator:alice" },
        query: "",
        limit: 100,
      });
      expect(emptySearch?.results.length).toBeGreaterThan(0);
      const opsTimeline = await opsConsole.getTimeline({
        actor: { subject: "operator:alice" },
        slug: "acme",
        limit: 50,
      });
      expect(opsTimeline?.workspace.slug).toBe("acme");
      expect(opsTimeline?.items.some((item) =>
        item.kind === "operator_intent"
        && item.authorized_capability === "subscription.manage"
      )).toBeTrue();

      const observationStore = new SurrealQuotaObservationStore({ db: client });
      const recipients = await observationStore.loadAlertRecipients(
        id("workspace:acme"),
      );
      expect(recipients).toMatchObject({
        workspaceAdmins: ["operator:alice"],
        billingAdmins: ["operator:alice"],
      });
      const alertObservedAt = new DateTime(
        "2026-08-01T00:00:13.000Z",
      );
      await observationStore.persistAlertTransitions({
        workspace: id("workspace:acme"),
        projection: materialization.projection.id,
        transitions: [{
          action: "notify",
          dedupeKey: "workspace:acme:record/ent:ent_case:90:1",
          snapshot: {
            projection: materialization.projection.id.toString(),
            kind: "threshold",
            resourceKey: "record/ent",
            tableIdentity: "ent_case",
            threshold: 90,
            episode: 1,
            state: "notified",
            used: 90n,
            limit: 100n,
            ratioPercent: 90,
          },
        }],
        recipients,
        labels: new Map([["record/ent", "实体记录"]]),
        observedAt: alertObservedAt,
      });
      const alertSnapshots = await observationStore.loadAlertSnapshots({
        workspace: id("workspace:acme"),
        projection: materialization.projection.id,
      });
      expect(alertSnapshots).toHaveLength(1);
      expect(alertSnapshots[0]).toMatchObject({
        kind: "threshold",
        threshold: 90,
        episode: 1,
      });

      const notifications = new SurrealQuotaNotificationService({
        db: client,
      });
      const inApp = await notifications.list({
        actorSubject: "operator:alice",
        limit: 10,
      });
      expect(inApp).toHaveLength(1);
      expect(inApp[0]).toMatchObject({
        workspace: { id: "workspace:acme" },
        threshold_percent: 90,
        table: "ent_case",
        read_at: null,
      });
      expect(await notifications.markRead({
        notification: id(inApp[0]!.id),
        actorSubject: "operator:alice",
      })).toBeTrue();
      expect((await notifications.list({
        actorSubject: "operator:alice",
        limit: 10,
      }))[0]?.read_at).not.toBeNull();

      const processIntent = async (
        submissionInput: OperatorIntentSubmission,
      ) => {
        await store.persistOperatorIntent({
          ...submissionInput,
          requiredCapability: submissionInput.actorCapability,
          inputDigest: operatorIntentDigest(submissionInput),
          now: submissionInput.effectiveAt,
        });
        const next = await store.claimOperatorIntent({
          workerId: "worker-a",
          now: submissionInput.effectiveAt,
          leaseDurationMs: 10_000,
        });
        if (!next) throw new Error("expected operator intent");
        const appliedMutation = await store.applyOperatorMutation(next);
        let refreshResult = {};
        for (const workspace of appliedMutation.workspaces) {
          refreshResult = await refresher.refreshWorkspace({
            workspace,
            at: next.effectiveAt,
            operationKind:
              next.kind === "override_schedule" ? "override_change"
              : next.input.mode === "plan_rollout"
                || next.input.mode === "payer_switch"
              ? "plan_rollout"
              : "manual_assignment",
            actorKind: "operator",
            actorSubject: next.actorSubject,
            authorizedCapability: next.authorizedCapability,
            requestId: next.requestId,
            correlationId: next.correlationId,
            causationId: next.intent.toString(),
          });
        }
        expect(await store.settleOperatorIntent(
          next,
          refreshResult,
          submissionInput.effectiveAt,
        )).toBeTrue();
        const native = await reconcileNext(submissionInput.effectiveAt);
        expect(native.info.policy?.rules).toEqual(native.lease.projection.rules);
        return { appliedMutation, native };
      };

      const rolloutAt = new DateTime("2026-08-03T00:00:00.000Z");
      await processIntent({
        kind: "subscription_upsert",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "rollout-pro-v1",
        workspace: id("workspace:acme"),
        billingAccount: id("billing_account:acme"),
        customerReason: "Plus 套餐统一升级",
        operatorReason: "发布 Pro revision 1",
        effectiveAt: rolloutAt,
        input: {
          mode: "plan_rollout",
          workspace: id("workspace:acme"),
          billing_account: id("billing_account:acme"),
          plan_revision: id("quota_plan_revision:pro_v1"),
          status: "active",
        },
        impactPreview: { from: "plus_v1", to: "pro_v1" },
        correlationId: "corr-rollout-pro-v1",
      });
      const rolledOut = await db!.query(
        `
          SELECT subscription, plan_revision
          FROM quota_subscription_item
          WHERE active_workspace = workspace:acme;
        `,
      );
      expect(rows(rolledOut)[0]?.plan_revision).toBe(
        "quota_plan_revision:pro_v1",
      );
      const proInfo = await nativeQuota.info("ws_acme");
      expect(proInfo.policy?.rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: "record",
            selector: { kind: "regex", pattern: "^ent_" },
            limit: { kind: "finite", value: 4 },
          }),
        ]),
      );
      const rolledOutSubscription = rows(rolledOut)[0]?.subscription;
      if (typeof rolledOutSubscription === "string") {
        const lifecycle = await db!.query(
          "SELECT revision, status FROM ONLY $subscription;",
          { subscription: id(rolledOutSubscription) },
        );
        expect(rows(lifecycle)[0]).toMatchObject({
          revision: 1,
          status: "active",
        });
      }

      const payerSwitchAt = new DateTime("2026-08-04T00:00:00.000Z");
      await processIntent({
        kind: "subscription_upsert",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "payer-switch-beta",
        workspace: id("workspace:acme"),
        billingAccount: id("billing_account:beta"),
        customerReason: "客户指定新的付款主体",
        operatorReason: "付款主体授权材料已复核",
        effectiveAt: payerSwitchAt,
        input: {
          mode: "payer_switch",
          workspace: id("workspace:acme"),
          billing_account: id("billing_account:beta"),
          plan_revision: id("quota_plan_revision:max_v1"),
          source: "manual",
          status: "active",
        },
        impactPreview: { payer: "beta", plan: "max_v1" },
        correlationId: "corr-payer-switch-beta",
      });
      const switched = await db!.query(
        `
          LET $item = (
            SELECT *
            FROM quota_subscription_item
            WHERE active_workspace = workspace:acme
            LIMIT 1
          )[0];
          SELECT billing_account
          FROM ONLY $item.subscription;
        `,
      );
      expect(rows(switched, 1)[0]?.billing_account).toBe(
        "billing_account:beta",
      );
      const maxInfo = await nativeQuota.info("ws_acme");
      expect(maxInfo.policy?.rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: "record",
            selector: { kind: "regex", pattern: "^ent_" },
            limit: { kind: "finite", value: 6 },
          }),
        ]),
      );

      await db!.query(`
        CREATE platform_operator_capability:alice_override CONTENT {
          operator: platform_operator:alice,
          capability: "override.manage",
          status: "active",
          granted_by_subject: "system:test"
        };
      `);
      const overrideAt = new DateTime("2026-08-05T00:00:00.000Z");
      await processIntent({
        kind: "override_schedule",
        actorSubject: "operator:alice",
        actorCapability: "override.manage",
        requestId: "override-records-1",
        workspace: id("workspace:acme"),
        customerReason: "临时活动需要额外记录容量",
        operatorReason: "批准七天临时容量",
        effectiveAt: overrideAt,
        input: {
          workspace: id("workspace:acme"),
          patches: [{
            rule_key: "entity-records",
            action: "replace",
            limit: { kind: "finite", value: 9 },
          }],
          expires_at: new DateTime("2026-08-12T00:00:00.000Z"),
        },
        impactPreview: { records: { before: 6, after: 9 } },
        correlationId: "corr-override-records-1",
      });
      const override = await db!.query(
        `
          LET $assignment = (
            SELECT *
            FROM workspace_quota_override
            WHERE workspace = workspace:acme
            LIMIT 1
          )[0];
          SELECT revision, request_id
          FROM ONLY $assignment.active_revision;
        `,
      );
      expect(rows(override, 1)[0]).toMatchObject({
        revision: 1,
        request_id: "override-records-1",
      });
      const overrideInfo = await nativeQuota.info("ws_acme");
      expect(overrideInfo.policy?.rules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            resource: "record",
            selector: { kind: "regex", pattern: "^ent_" },
            limit: { kind: "finite", value: 9 },
          }),
        ]),
      );

      const revisionTwo = providerEvent("provider-revision-2", 2, "active");
      await expect(store.ingestProviderEvent(revisionTwo)).resolves.toMatchObject({
        kind: "accepted",
      });
      await expect(store.ingestProviderEvent(revisionTwo)).resolves.toMatchObject({
        kind: "duplicate",
      });
      const claimTwo = await store.claimProviderEvent({
        workerId: "provider-a",
        now: new DateTime("2026-08-02T00:00:00.000Z"),
        leaseDurationMs: 10_000,
      });
      if (!claimTwo) throw new Error("expected provider revision 2");
      const appliedTwo = await store.applyProviderSnapshot(claimTwo);
      expect(appliedTwo.kind).toBe("applied");
      expect(await store.settleProviderEvent(
        claimTwo,
        appliedTwo,
        new DateTime("2026-08-02T00:00:00.001Z"),
      )).toBeTrue();

      await store.ingestProviderEvent(
        providerEvent("provider-revision-1", 1, "past_due"),
      );
      const claimOne = await store.claimProviderEvent({
        workerId: "provider-a",
        now: new DateTime("2026-08-02T00:00:01.000Z"),
        leaseDurationMs: 10_000,
      });
      if (!claimOne) throw new Error("expected provider revision 1");
      const stale = await store.applyProviderSnapshot(claimOne);
      expect(stale.kind).toBe("stale_ignored");
      const providerSubscription = await db!.query(
        `
          SELECT provider_source_revision, status
          FROM quota_subscription
          WHERE provider = "stripe"
            AND provider_subscription_id = "sub_provider_1";
        `,
      );
      expect(rows(providerSubscription)[0]).toMatchObject({
        provider_source_revision: 2,
        status: "active",
      });

      await db!.query(`
        LET $item = (
          SELECT *
          FROM quota_subscription_item
          WHERE active_workspace = workspace:acme
          LIMIT 1
        )[0];
        UPDATE $item.subscription SET
          status = "past_due",
          grace_until = d"2026-08-13T00:00:00.000Z";
      `);
      const boundary = new SurrealLifecycleBoundarySweepHandler(
        client,
        refresher,
        {
          now: () => new DateTime("2026-08-13T00:00:00.000Z"),
        },
      );
      await expect(boundary.processPage({
        limit: 100,
        fencingToken: 99,
      })).resolves.toMatchObject({
        completed: true,
        processed: 1,
        failed: 0,
      });
      const retentionNative = await reconcileNext(
        new DateTime("2026-08-13T00:00:00.001Z"),
      );
      expect(retentionNative.lease.serviceMode).toBe("retention");
      expect(retentionNative.info.policy?.rules).toEqual(
        retentionNative.lease.projection.rules,
      );
      const retention = await db!.query(
        `
          LET $workspace = SELECT * FROM ONLY workspace:acme;
          SELECT service_mode
          FROM ONLY $workspace.desired_entitlement;
        `,
      );
      expect(rows(retention, 1)[0]?.service_mode).toBe("retention");
      await expect(boundary.processPage({
        limit: 100,
        fencingToken: 100,
      })).resolves.toMatchObject({
        completed: true,
        processed: 0,
        failed: 0,
      });

      const activeItem = await db!.query(
        `
          SELECT subscription
          FROM quota_subscription_item
          WHERE active_workspace = workspace:acme;
        `,
      );
      const activeSubscription = rows(activeItem)[0]?.subscription;
      if (typeof activeSubscription !== "string") {
        throw new Error("expected active subscription");
      }
      const endAt = new DateTime("2026-08-14T00:00:00.000Z");
      const endSubmission: OperatorIntentSubmission = {
        kind: "subscription_end",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "end-after-crash",
        workspace: id("workspace:acme"),
        billingAccount: id("billing_account:beta"),
        customerReason: "客户终止手工订阅",
        operatorReason: "终止材料已复核",
        effectiveAt: endAt,
        input: {
          subscription: id(activeSubscription),
          status: "canceled",
        },
        impactPreview: { service_mode: "retention" },
        correlationId: "corr-end-after-crash",
      };
      await store.persistOperatorIntent({
        ...endSubmission,
        requiredCapability: "subscription.manage",
        inputDigest: operatorIntentDigest(endSubmission),
        now: endAt,
      });
      const firstEndClaim = await store.claimOperatorIntent({
        workerId: "crashed-worker",
        now: endAt,
        leaseDurationMs: 1,
      });
      if (!firstEndClaim) throw new Error("expected first end claim");
      const gateSession = await db!.forkSession();
      await gateSession.use({ namespace, database: "ws_acme" });
      const gateSql = await readFile(new URL("../../../shared/sql/workspace-template/092-hosted-workspace-read-only.surql", import.meta.url), "utf8");
      await gateSession.query(gateSql).collect();
      await gateSession.query(`
        UPSERT workspace_write_state:current SET hosted = true, writable_until = time::now() + 1h;
        DEFINE TABLE gate_member PERMISSIONS NONE;
        CREATE gate_member:member;
        DEFINE ACCESS gate_employee ON DATABASE TYPE RECORD SIGNIN (SELECT * FROM gate_member:member) DURATION FOR SESSION 1h;
        DEFINE TABLE gate_probe PERMISSIONS FOR select FULL FOR create, update, delete WHERE fn::workspace_writes_allowed();
      `).collect();
      await db!.query(`UPDATE quota_subscription_item SET product_plan_revision = product_plan_revision:hosted_team_v1
        WHERE subscription = $subscription AND status = "active";`, { subscription: id(activeSubscription) }).collect();
      const employee = await db!.forkSession();
      try {
        await employee.signin({ namespace, database: "ws_acme", access: "gate_employee", variables: {} });
        await employee.query("CREATE gate_probe:proof SET value = 1;").collect();
        expect(await employee.query("SELECT VALUE value FROM gate_probe;").collect()).toEqual([[1]]);
        const firstEnd = await store.applyOperatorMutation(firstEndClaim);
        expect(firstEnd.workspaces.map(String)).toEqual(["workspace:acme"]);
        expect(await gateSession.query("RETURN fn::workspace_writes_allowed();").collect()).toEqual([false]);
        await employee.query("UPDATE gate_probe:proof SET value = 2;").collect();
        expect(await employee.query("SELECT VALUE value FROM gate_probe;").collect()).toEqual([[1]]);
      } finally {
        await employee.closeSession();
        await gateSession.closeSession();
      }
      const revisionAfterFirst = rows(await db!.query(
        "SELECT revision FROM ONLY $subscription;",
        { subscription: id(activeSubscription) },
      ))[0]?.revision;

      const replayClaim = await store.claimOperatorIntent({
        workerId: "restarted-worker",
        now: new DateTime("2026-08-14T00:00:00.002Z"),
        leaseDurationMs: 10_000,
      });
      if (!replayClaim) throw new Error("expected replayed end claim");
      const replayedEnd = await store.applyOperatorMutation(replayClaim);
      expect(replayedEnd.workspaces.map(String)).toEqual(["workspace:acme"]);
      const revisionAfterReplay = rows(await db!.query(
        "SELECT revision FROM ONLY $subscription;",
        { subscription: id(activeSubscription) },
      ))[0]?.revision;
      expect(revisionAfterReplay).toBe(revisionAfterFirst);
      const replayRefresh = await refresher.refreshWorkspace({
        workspace: id("workspace:acme"),
        at: endAt,
        operationKind: "manual_assignment",
        actorKind: "operator",
        actorSubject: replayClaim.actorSubject,
        authorizedCapability: replayClaim.authorizedCapability,
        requestId: replayClaim.requestId,
        correlationId: replayClaim.correlationId,
        causationId: replayClaim.intent.toString(),
      });
      await store.settleOperatorIntent(replayClaim, replayRefresh, endAt);
      const finalInfo = await nativeQuota.info("ws_acme");
      expect(finalInfo.policy?.rules).toEqual(
        retentionNative.info.policy?.rules,
      );

      const invalidOverrideAt = new DateTime(
        "2026-08-15T00:00:00.000Z",
      );
      const invalidOverride: OperatorIntentSubmission = {
        kind: "override_schedule",
        actorSubject: "operator:alice",
        actorCapability: "override.manage",
        requestId: "invalid-override-terminal",
        workspace: id("workspace:acme"),
        customerReason: "请求临时配额",
        operatorReason: "输入校验测试",
        effectiveAt: invalidOverrideAt,
        input: {
          workspace: id("workspace:acme"),
          patches: [],
        },
        impactPreview: {},
        correlationId: "corr-invalid-override-terminal",
      };
      await store.persistOperatorIntent({
        ...invalidOverride,
        requiredCapability: "override.manage",
        inputDigest: operatorIntentDigest(invalidOverride),
        now: invalidOverrideAt,
      });
      const invalidClaim = await store.claimOperatorIntent({
        workerId: "worker-a",
        now: invalidOverrideAt,
        leaseDurationMs: 10_000,
      });
      if (!invalidClaim) throw new Error("expected invalid override claim");
      await expect(
        store.applyOperatorMutation(invalidClaim),
      ).rejects.toMatchObject({ code: "operator_intent_invalid" });
      await store.failOperatorIntent(invalidClaim, {
        errorCode: "operator_intent_invalid",
        errorDetails: { error_name: "QuotaLifecycleError" },
        failedAt: invalidOverrideAt,
      });
      await expect(store.claimOperatorIntent({
        workerId: "worker-b",
        now: new DateTime("2026-08-16T00:00:00.000Z"),
        leaseDurationMs: 10_000,
      })).resolves.toBeUndefined();
    },
    30_000,
  );

  localTest(
    "deterministic business rejection settles terminal_failed once while transient errors still retry",
    async () => {
      const client = queryClient();
      const store = new SurrealQuotaLifecycleStore(client);
      const refreshCalls: unknown[] = [];
      const refresher: EntitlementRefreshPort = {
        refreshWorkspace: async (input) => {
          refreshCalls.push(input);
          return {};
        },
      };
      let now = new DateTime("2026-09-01T00:00:00.000Z");
      const coordinator = new QuotaLifecycleCoordinator(
        store,
        refresher,
        "worker-terminal",
        undefined,
        {
          clock: { now: () => now },
          leaseDurationMs: 10_000,
          retryMs: 5_000,
        },
      );
      const persist = async (
        submission: OperatorIntentSubmission,
      ): Promise<StringRecordId> => {
        const persisted = await store.persistOperatorIntent({
          ...submission,
          requiredCapability: submission.actorCapability,
          inputDigest: operatorIntentDigest(submission),
          now,
        });
        expect(persisted.kind).toBe("accepted");
        return persisted.intent;
      };
      const stateOf = async (intent: StringRecordId) =>
        rows(await db!.query(
          `
            SELECT state, attempt_count, next_attempt_at, last_error_code
            FROM quota_operator_intent_state
            WHERE intent = $intent;
          `,
          { intent },
        ))[0];
      const businessWrites = async (intent: StringRecordId) => ({
        subscriptions: rows(await db!.query(
          "SELECT id FROM quota_subscription WHERE causation_id = $causation;",
          { causation: intent.toString() },
        )),
        items: rows(await db!.query(
          "SELECT id FROM quota_subscription_item WHERE causation_id = $causation;",
          { causation: intent.toString() },
        )),
      });

      const missingBilling: OperatorIntentSubmission = {
        kind: "subscription_upsert",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "terminal-missing-billing",
        workspace: id("workspace:acme"),
        billingAccount: id("billing_account:ghost"),
        customerReason: "缺失计费账号的确定性拒绝",
        operatorReason: "billing_account 不存在",
        effectiveAt: now,
        input: {
          mode: "manual_assignment",
          workspace: id("workspace:acme"),
          billing_account: id("billing_account:ghost"),
          plan_revision: id("quota_plan_revision:plus_v1"),
          source: "manual",
          status: "active",
        },
        impactPreview: {},
        correlationId: "corr-terminal-missing-billing",
      };
      const missingBillingIntent = await persist(missingBilling);
      await expect(coordinator.processNextOperatorIntent()).resolves.toBe(
        "failed",
      );
      let stateRow = await stateOf(missingBillingIntent);
      expect(stateRow).toMatchObject({
        state: "terminal_failed",
        attempt_count: 1,
        last_error_code: "operator_subscription_reference_missing",
      });
      expect(stateRow?.next_attempt_at ?? null).toBeNull();
      await expect(store.claimOperatorIntent({
        workerId: "worker-terminal",
        now: new DateTime("2026-09-01T00:01:00.000Z"),
        leaseDurationMs: 10_000,
      })).resolves.toBeUndefined();
      expect(await businessWrites(missingBillingIntent)).toEqual({
        subscriptions: [],
        items: [],
      });

      // 第二条确定性拒绝覆盖窗口判定：判断已挪到任何写入之前，失败时
      // 既有 active item 不得被标 ended，也不得新建 item / subscription。
      await db!.query(`
        CREATE workspace:winfrag CONTENT {
          db_name: "ws_winfrag",
          owner_subject: "operator:alice",
          slug: "winfrag",
          name: "Winfrag",
          status: "active"
        };
        CREATE quota_subscription:winfrag CONTENT {
          billing_account: billing_account:acme,
          source: "manual",
          status: "active",
          revision: 1,
          correlation_id: "corr-fixture-winfrag"
        };
        CREATE quota_subscription_item:winfrag CONTENT {
          subscription: quota_subscription:winfrag,
          workspace: workspace:winfrag,
          plan_revision: quota_plan_revision:plus_v1,
          revision: 1,
          status: "active",
          effective_from: d"2026-08-01T00:00:00.000Z",
          correlation_id: "corr-fixture-winfrag"
        };
      `);
      const invalidWindow: OperatorIntentSubmission = {
        kind: "subscription_upsert",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "terminal-item-window",
        workspace: id("workspace:winfrag"),
        billingAccount: id("billing_account:acme"),
        customerReason: "窗口已过期的确定性拒绝",
        operatorReason: "付费窗口早于生效时间",
        effectiveAt: now,
        input: {
          mode: "manual_assignment",
          workspace: id("workspace:winfrag"),
          billing_account: id("billing_account:acme"),
          plan_revision: id("quota_plan_revision:pro_v1"),
          source: "manual",
          status: "active",
          current_period_end: new DateTime("2026-08-20T00:00:00.000Z"),
        },
        impactPreview: {},
        correlationId: "corr-terminal-item-window",
      };
      const invalidWindowIntent = await persist(invalidWindow);
      await expect(coordinator.processNextOperatorIntent()).resolves.toBe(
        "failed",
      );
      stateRow = await stateOf(invalidWindowIntent);
      expect(stateRow).toMatchObject({
        state: "terminal_failed",
        attempt_count: 1,
        last_error_code: "operator_subscription_item_window_invalid",
      });
      expect(stateRow?.next_attempt_at ?? null).toBeNull();
      const winfragItems = rows(await db!.query(
        `
          SELECT status
          FROM quota_subscription_item
          WHERE workspace = workspace:winfrag;
        `,
      ));
      expect(winfragItems).toHaveLength(1);
      expect(winfragItems[0]?.status).toBe("active");
      expect(await businessWrites(invalidWindowIntent)).toEqual({
        subscriptions: [],
        items: [],
      });
      expect(refreshCalls).toHaveLength(0);

      // 对照：注入的非 QuotaLifecycleError 仍按可重试调度并可再认领。
      class TransientErrorStore extends SurrealQuotaLifecycleStore {
        override async applyOperatorMutation(
          _claim: OperatorIntentClaim,
        ): Promise<OperatorMutationResult> {
          throw new Error("injected transient failure");
        }
      }
      const transientStore = new TransientErrorStore(client);
      const transientCoordinator = new QuotaLifecycleCoordinator(
        transientStore,
        refresher,
        "worker-retry",
        undefined,
        {
          clock: { now: () => now },
          leaseDurationMs: 10_000,
          retryMs: 5_000,
        },
      );
      const transientIntent = await (async () => {
        const submission = manualAssignment("retryable-transient", now);
        const persisted = await transientStore.persistOperatorIntent({
          ...submission,
          requiredCapability: "subscription.manage",
          inputDigest: operatorIntentDigest(submission),
          now,
        });
        expect(persisted.kind).toBe("accepted");
        return persisted.intent;
      })();
      await expect(
        transientCoordinator.processNextOperatorIntent(),
      ).resolves.toBe("retry_scheduled");
      stateRow = await stateOf(transientIntent);
      expect(stateRow).toMatchObject({
        state: "failed",
        attempt_count: 1,
        last_error_code: "quota_lifecycle_processing_failed",
      });
      expect(stateRow?.next_attempt_at ?? null).not.toBeNull();
      now = new DateTime("2026-09-01T00:00:10.000Z");
      const reclaimed = await transientStore.claimOperatorIntent({
        workerId: "worker-retry",
        now,
        leaseDurationMs: 10_000,
      });
      expect(reclaimed?.requestId).toBe("retryable-transient");
      expect(Number(reclaimed?.attemptNumber)).toBe(2);
      await transientStore.failOperatorIntent(reclaimed!, {
        errorCode: "test_cleanup",
        errorDetails: {},
        failedAt: now,
      });
    },
    30_000,
  );

  localTest(
    "policy compile rejection terminals the intent and it is never reclaimed",
    async () => {
      const store = new SurrealQuotaLifecycleStore(queryClient());
      const refresher: EntitlementRefreshPort = {
        refreshWorkspace: async () => {
          // 复现 Retention 来源下 validateRetentionPolicy 的确定性拒绝：
          // 旧实现把它当非 QuotaLifecycleError → retryable=true → 每 5 秒重试。
          throw new PolicyCompileError(
            "invalid_retention_policy",
            "retention table rule must be a finite zero-growth limit",
            { resource: "table", ruleKey: "retention-table" },
          );
        },
      };
      const now = new DateTime("2026-10-30T00:00:00.000Z");
      const coordinator = new QuotaLifecycleCoordinator(
        store,
        refresher,
        "worker-compile",
        undefined,
        {
          clock: { now: () => now },
          leaseDurationMs: 10_000,
          retryMs: 5_000,
        },
      );
      const submission = manualAssignment("compile-retention", now);
      const persisted = await store.persistOperatorIntent({
        ...submission,
        requiredCapability: "subscription.manage",
        inputDigest: operatorIntentDigest(submission),
        now,
      });
      expect(persisted.kind).toBe("accepted");

      await expect(coordinator.processNextOperatorIntent()).resolves.toBe(
        "failed",
      );
      const stateRow = rows(await db!.query(
        `
          SELECT state, attempt_count, next_attempt_at, last_error_code
          FROM quota_operator_intent_state
          WHERE intent = $intent;
        `,
        { intent: persisted.intent },
      ))[0];
      expect(stateRow).toMatchObject({
        state: "terminal_failed",
        attempt_count: 1,
        last_error_code: "invalid_retention_policy",
      });
      expect(stateRow?.next_attempt_at ?? null).toBeNull();
      await expect(store.claimOperatorIntent({
        workerId: "worker-compile",
        now: new DateTime("2026-10-30T00:10:00.000Z"),
        leaseDurationMs: 10_000,
      })).resolves.toBeUndefined();
    },
    30_000,
  );

  localTest(
    "清空 billing account 被拒：确定性 terminal_failed、错误码在案、既有订阅数据不变",
    async () => {
      const client = queryClient();
      const store = new SurrealQuotaLifecycleStore(client);
      const refresher: EntitlementRefreshPort = {
        refreshWorkspace: async () => ({}),
      };
      const now = new DateTime("2026-11-01T00:00:00.000Z");
      const coordinator = new QuotaLifecycleCoordinator(
        store,
        refresher,
        "worker-clear-billing",
        undefined,
        {
          clock: { now: () => now },
          leaseDurationMs: 10_000,
          retryMs: 5_000,
        },
      );
      // 「之前」状态：工作区已有一条绑定 billing_account 的 active 订阅与 item。
      await db!.query(`
        CREATE workspace:clearba CONTENT {
          db_name: "ws_clearba",
          owner_subject: "operator:alice",
          slug: "clearba",
          name: "Clearba",
          status: "active"
        };
        CREATE quota_subscription:clearba CONTENT {
          billing_account: billing_account:acme,
          source: "manual",
          status: "active",
          revision: 1,
          correlation_id: "corr-fixture-clearba"
        };
        CREATE quota_subscription_item:clearba CONTENT {
          subscription: quota_subscription:clearba,
          workspace: workspace:clearba,
          plan_revision: quota_plan_revision:plus_v1,
          revision: 1,
          status: "active",
          effective_from: d"2026-08-01T00:00:00.000Z",
          correlation_id: "corr-fixture-clearba"
        };
      `);
      const before = {
        subscription: rows(await db!.query(
          "SELECT billing_account, status, revision FROM ONLY quota_subscription:clearba;",
        ))[0],
        item: rows(await db!.query(
          "SELECT status, revision FROM ONLY quota_subscription_item:clearba;",
        ))[0],
      };

      // 清空动作：ops console 在 billing account 输入留空时提交 billing_account: ""，
      // 路由层视同未提供（不落 claim.billingAccount）。
      const clearing: OperatorIntentSubmission = {
        kind: "subscription_upsert",
        actorSubject: "operator:alice",
        actorCapability: "subscription.manage",
        requestId: "terminal-clear-billing",
        workspace: id("workspace:clearba"),
        customerReason: "尝试清空计费账号绑定",
        operatorReason: "清空 billing account 应被拒绝",
        effectiveAt: now,
        input: {
          mode: "manual_assignment",
          workspace: id("workspace:clearba"),
          billing_account: "",
          plan_revision: id("quota_plan_revision:plus_v1"),
          source: "manual",
          status: "active",
        },
        impactPreview: {},
        correlationId: "corr-terminal-clear-billing",
      };
      const persisted = await store.persistOperatorIntent({
        ...clearing,
        requiredCapability: "subscription.manage",
        inputDigest: operatorIntentDigest(clearing),
        now,
      });
      expect(persisted.kind).toBe("accepted");

      await expect(coordinator.processNextOperatorIntent()).resolves.toBe(
        "failed",
      );
      const stateRow = rows(await db!.query(
        `
          SELECT state, attempt_count, next_attempt_at, last_error_code, last_error_details
          FROM quota_operator_intent_state
          WHERE intent = $intent;
        `,
        { intent: persisted.intent },
      ))[0];
      // 确定性业务拒绝：terminal_failed 一次终态、不重试，错误码在案。
      expect(stateRow).toMatchObject({
        state: "terminal_failed",
        attempt_count: 1,
      });
      expect(stateRow?.next_attempt_at ?? null).toBeNull();
      expect(stateRow?.last_error_code).toBe("operator_intent_invalid");
      expect(stateRow?.last_error_details).toBeTruthy();
      await expect(store.claimOperatorIntent({
        workerId: "worker-clear-billing",
        now: new DateTime("2026-11-01T00:01:00.000Z"),
        leaseDurationMs: 10_000,
      })).resolves.toBeUndefined();

      // 拒绝后数据不变：既有订阅/条目原样，且没有产生任何新写。
      const after = {
        subscription: rows(await db!.query(
          "SELECT billing_account, status, revision FROM ONLY quota_subscription:clearba;",
        ))[0],
        item: rows(await db!.query(
          "SELECT status, revision FROM ONLY quota_subscription_item:clearba;",
        ))[0],
      };
      expect(after).toEqual(before);
      expect(jsonify(after.subscription?.billing_account)).toBe(
        "billing_account:acme",
      );
      expect(rows(await db!.query(
        "SELECT id FROM quota_subscription WHERE causation_id = $causation;",
        { causation: persisted.intent.toString() },
      ))).toEqual([]);
      expect(rows(await db!.query(
        "SELECT id FROM quota_subscription_item WHERE causation_id = $causation;",
        { causation: persisted.intent.toString() },
      ))).toEqual([]);
    },
    30_000,
  );
});
