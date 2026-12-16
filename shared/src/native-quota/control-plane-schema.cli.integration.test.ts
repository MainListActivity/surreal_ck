import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";

const RUN_SYSTEM_SCHEMA_TESTS =
  process.env.RUN_LOCAL_SURREALDB_SYSTEM_SCHEMA_TESTS === "1";
// 迁移链逐条执行真实引擎查询，bun 默认 5s 超时不够。
const localSurrealTest = (name: string, fn: () => Promise<void>) =>
  test.skipIf(!RUN_SYSTEM_SCHEMA_TESTS)(name, fn, 120_000);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
let database = "_system";
const rootUsername = "root";
const rootPassword = "root";
const migrationsDirectoryUrl = new URL("../../sql/system/", import.meta.url);

let endpoint = process.env.LOCAL_SURREAL_URL ?? "";
let surrealServer: ReturnType<typeof Bun.spawn> | null = null;
let cliWorkingDirectory = "";
let recordSession: Surreal | null = null;
const cliSessions = new Map<string, Surreal>();

type CliCredentials = {
  username: string;
  password: string;
};

async function allocatePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate local SurrealDB port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitUntilReady(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const ready = Bun.spawn([surrealBinary, "is-ready", "--endpoint", endpoint], {
      cwd: cliWorkingDirectory,
      stdout: "ignore",
      stderr: "ignore",
    });
    if (await ready.exited === 0) return;
    await Bun.sleep(100);
  }
  throw new Error(`local SurrealDB did not become ready: ${endpoint}`);
}

beforeAll(async () => {
  if (!RUN_SYSTEM_SCHEMA_TESTS) return;
  cliWorkingDirectory = await mkdtemp(join(tmpdir(), "surreal-ck-system-schema-"));
  if (endpoint) return;

  const port = await allocatePort();
  endpoint = `ws://127.0.0.1:${port}`;
  surrealServer = Bun.spawn([
    surrealBinary,
    "start",
    "--no-banner",
    "--log",
    "none",
    "--bind",
    `127.0.0.1:${port}`,
    "--user",
    rootUsername,
    "--pass",
    rootPassword,
    `rocksdb:${join(cliWorkingDirectory, "data")}`,
  ], {
    cwd: cliWorkingDirectory,
    stdout: "ignore",
    stderr: "pipe",
  });
  await waitUntilReady();
});

beforeEach(async () => {
  if (!RUN_SYSTEM_SCHEMA_TESTS) return;
  database = `_system_cli_${crypto.randomUUID().replaceAll("-", "")}`;
  expectSuccessful(await runSurrealCli(`
    DEFINE NAMESPACE IF NOT EXISTS main;
    DEFINE DATABASE IF NOT EXISTS ${database};
  `));
});

afterEach(async () => {
  if (!RUN_SYSTEM_SCHEMA_TESTS) return;
  await recordSession?.close();
  recordSession = null;
  expectSuccessful(await runSurrealCli(`REMOVE DATABASE IF EXISTS ${database};`));
});

afterAll(async () => {
  await recordSession?.close();
  await Promise.all([...cliSessions.values()].map((session) => session.close()));
  cliSessions.clear();
  surrealServer?.kill();
  if (surrealServer) await surrealServer.exited;
  if (cliWorkingDirectory) {
    await rm(cliWorkingDirectory, { force: true, recursive: true });
  }
});

function rpcEndpoint(): string {
  return endpoint.endsWith("/rpc") ? endpoint : `${endpoint}/rpc`;
}

async function cliSession(credentials: CliCredentials): Promise<Surreal> {
  let session = cliSessions.get(credentials.username);
  if (!session) {
    session = new Surreal();
    await session.connect(rpcEndpoint(), { reconnect: false });
    await session.signin({ username: credentials.username, password: credentials.password });
    cliSessions.set(credentials.username, session);
  }
  return session;
}

// .5 起发行二进制不再带 sql 子命令；这里仍由同一二进制启动真实引擎，
// 查询改走 SDK /rpc。返回 JSON 字符串以保持原有 JSON.parse/快照断言形状。
async function runSurrealCli(
  sql: string,
  credentials: CliCredentials = {
    username: rootUsername,
    password: rootPassword,
  },
  expectFailure = false,
): Promise<string> {
  let result: unknown;
  try {
    const db = await cliSession(credentials);
    await db.use({ namespace, database });
    result = await db.query(sql);
  } catch (error) {
    if (expectFailure) return error instanceof Error ? error.message : String(error);
    throw error;
  }
  if (expectFailure) throw new Error("query unexpectedly succeeded");
  return JSON.stringify(result);
}

function expectSuccessful(output: string): void {
  expect(output).not.toMatch(
    /"status"\s*:\s*"ERR"|Parse error|There was a problem|An error occurred|Error while processing event/iu,
  );
}

type SystemMigration = { version: number; sql: string };

async function readMigrations(): Promise<SystemMigration[]> {
  const entries = (await readdir(migrationsDirectoryUrl))
    .filter((entry) => /^\d{3}-.+\.surql$/u.test(entry))
    .sort();
  return await Promise.all(
    entries.map(async (entry) => ({
      version: Number(entry.slice(0, 3)),
      sql: await readFile(new URL(entry, migrationsDirectoryUrl), "utf8"),
    })),
  );
}

async function applyPendingMigrations(migrations: SystemMigration[]): Promise<number> {
  expectSuccessful(await runSurrealCli("DEFINE TABLE IF NOT EXISTS _system_schema_version SCHEMALESS;"));
  const [versions] = JSON.parse(await runSurrealCli(
    "SELECT VALUE version FROM _system_schema_version:current;",
  )) as [number[]];
  const fromVersion = versions[0] ?? 0;
  let applied = 0;
  for (const { version, sql } of migrations) {
    if (version <= fromVersion) continue;
    expectSuccessful(await runSurrealCli(sql));
    expectSuccessful(await runSurrealCli(`
      UPSERT _system_schema_version:current CONTENT { version: ${version}, applied_at: time::now() };
    `));
    applied += 1;
  }
  return applied;
}

const productRule = `{
  rule_key: "records-ent",
  resource: "record",
  selector: { kind: "regex", value: "^ent.*$" },
  limit: { kind: "finite", value: 100 },
  customer_label: "实体记录",
  customer_description: "ent 开头的表最多 100 条记录"
}`;

const compiledRule = `{
  rule_id: "rule-records-ent",
  resource: "record",
  selector: { kind: "regex", pattern: "^ent.*$" },
  limit: { kind: "finite", value: 100 }
}`;

  localSurrealTest(
    "041 放宽能力白名单到 funnel.read：历史项仍通过、未知能力仍拒绝、重复迁移安全",
    async () => {
      const migrations = await readMigrations();
      expect(migrations).toHaveLength(88);
      expect(await applyPendingMigrations(migrations.filter(({ version }) => version <= 69))).toBe(69);
      expect(JSON.parse(await runSurrealCli("SELECT VALUE version FROM _system_schema_version:current;")))
        .toEqual([[69]]);
      expect(await applyPendingMigrations(migrations.filter(({ version }) => version <= 70))).toBe(1);
      expect(JSON.parse(await runSurrealCli("SELECT VALUE version FROM _system_schema_version:current;")))
        .toEqual([[70]]);
      expect(await runSurrealCli("INFO FOR TABLE paddle_chargeback_alert;")).toContain("paddle_chargeback_alert_due");
      expect(await applyPendingMigrations(migrations.filter(({ version }) => version <= 75))).toBe(5);
      expect(JSON.parse(await runSurrealCli("SELECT VALUE version FROM _system_schema_version:current;")))
        .toEqual([[75]]);
      expectSuccessful(await runSurrealCli(`
        CREATE billing_account:legacy_trial CONTENT { account_key: "legacy-trial", name: "Legacy trial", kind: "personal", status: "active" };
        CREATE pro_trial_eligibility:legacy_trial CONTENT {
          billing_account: billing_account:legacy_trial, enabled: true, reason: "fixture", approved_by: "test"
        };
      `));
      const legacyEligibility = "SELECT * FROM ONLY pro_trial_eligibility:legacy_trial;";
      const before = JSON.parse(await runSurrealCli(legacyEligibility));
      expect(await applyPendingMigrations(migrations)).toBe(13);
      expect(JSON.parse(await runSurrealCli("SELECT VALUE version FROM _system_schema_version:current;")))
        .toEqual([[88]]);
      expect(JSON.parse(await runSurrealCli(legacyEligibility))).toEqual(before);
      expect(await runSurrealCli("INFO FOR TABLE pro_trial_eligibility;")).toContain("consumed_workspace");
      expect(await runSurrealCli("INFO FOR TABLE ops_invitation;")).toContain("trial_ready");
      expect(await runSurrealCli("INFO FOR TABLE ops_invitation;")).toContain("test_kit_cancel_next_attempt_at");
      const testSubjectInfo = await runSurrealCli("INFO FOR TABLE test_subject;");
      expect(testSubjectInfo).toContain("purge_in_progress");
      expect(testSubjectInfo).toContain("purge_step");
      const auditInfo = await runSurrealCli("INFO FOR TABLE test_subject_purge_audit;");
      expect(auditInfo).toContain("idp_user_preserved");
      expect(auditInfo).toContain("email_domain");
      expect(testSubjectInfo).toContain("purge_error");
      expect(testSubjectInfo).not.toContain("purge_claimed_until");

      expectSuccessful(await runSurrealCli(`
        CREATE platform_operator:probe CONTENT {
          subject: "operator:probe",
          status: "active"
        };
        CREATE platform_operator_capability:probe_rollout CONTENT {
          operator: platform_operator:probe,
          capability: "rollout.manage",
          status: "active",
          granted_by_subject: "test"
        };
      `));

      // 迁移后 funnel.read 可写入（81255e7a 生产失败的确切场景）。
      expectSuccessful(await runSurrealCli(`
        CREATE platform_operator_capability:probe_funnel CONTENT {
          operator: platform_operator:probe,
          capability: "funnel.read",
          status: "active",
          granted_by_subject: "test"
        };
      `));

      // 白名单仍是封闭集合：未列出的能力继续被引擎拒绝。
      const unknown = await runSurrealCli(`
        CREATE platform_operator_capability:probe_unknown CONTENT {
          operator: platform_operator:probe,
          capability: "funnel.write",
          status: "active",
          granted_by_subject: "test"
        };
      `, undefined, true);
      expect(unknown).toMatch(/must conform to|Found 'funnel\.write'/u);

      // 重复执行 041 安全：不报错，既有行不被改写或删除。
      expectSuccessful(await runSurrealCli(migrations[40]!.sql));
      const rows = await runSurrealCli(
        "SELECT count() AS total FROM platform_operator_capability GROUP ALL;",
      );
      expect(rows).toContain('"total":2');
    },
  );

describe("_system native quota schema against local SurrealDB", () => {
  localSurrealTest(
    "upgrades existing data, enforces authority invariants, denies database users, and reruns safely",
    async () => {
      const migrations = await readMigrations();
      expect(migrations).toHaveLength(88);

      // 001–003 历史夹具来自 3.x 创建的数据库。
      expectSuccessful(await runSurrealCli("ALTER DATABASE COMPATIBILITY 3;"));
      expect(await applyPendingMigrations(migrations.slice(0, 3))).toBe(3);
      expectSuccessful(await runSurrealCli(`
        CREATE workspace:existing CONTENT {
          db_name: "ws_existing",
          owner_subject: "owner-existing",
          slug: "existing",
          name: "Existing workspace",
          status: "active"
        };
      `));

      expect(await applyPendingMigrations(migrations)).toBe(migrations.length - 3);
      expectSuccessful(await runSurrealCli("ALTER DATABASE COMPATIBILITY 4;"));
      const existingWorkspace = await runSurrealCli(
        "SELECT id, status FROM ONLY workspace:existing;",
      );
      expect(existingWorkspace).toContain("workspace:existing");
      expect(existingWorkspace).toContain('"status":"active"');

      expectSuccessful(await runSurrealCli(`
        CREATE billing_account:acme CONTENT {
          account_key: "acme",
          name: "Acme",
          kind: "team",
          status: "active"
        };
        CREATE quota_plan:plus CONTENT {
          plan_key: "plus",
          display_name: "Plus",
          visibility: "public",
          status: "active"
        };
        CREATE quota_plan_revision:plus_v1 CONTENT {
          plan: quota_plan:plus,
          revision: 1,
          template_kind: "commercial",
          rules: [${productRule}],
          created_by_subject: "operator:test",
          published_at: time::now(),
          correlation_id: "corr-plan-v1"
        };
        CREATE quota_subscription:acme_primary CONTENT {
          billing_account: billing_account:acme,
          source: "manual",
          status: "active",
          revision: 1,
          correlation_id: "corr-subscription"
        };
        CREATE quota_subscription_item:active_primary CONTENT {
          subscription: quota_subscription:acme_primary,
          workspace: workspace:existing,
          plan_revision: quota_plan_revision:plus_v1,
          revision: 1,
          status: "active",
          effective_from: time::now(),
          correlation_id: "corr-item-primary"
        };
      `));

      const duplicatePlanRevision = await runSurrealCli(`
        CREATE quota_plan_revision:plus_v1_duplicate CONTENT {
          plan: quota_plan:plus,
          revision: 1,
          template_kind: "commercial",
          rules: [${productRule}],
          created_by_subject: "operator:test",
          published_at: time::now(),
          correlation_id: "corr-plan-duplicate"
        };
      `, undefined, true);
      expect(duplicatePlanRevision).toMatch(/quota_plan_revision_unique|already contains/iu);

      const duplicateActiveItem = await runSurrealCli(`
        CREATE quota_subscription_item:active_duplicate CONTENT {
          subscription: quota_subscription:acme_primary,
          workspace: workspace:existing,
          plan_revision: quota_plan_revision:plus_v1,
          revision: 2,
          status: "active",
          effective_from: time::now(),
          correlation_id: "corr-item-duplicate"
        };
      `, undefined, true);
      expect(duplicateActiveItem).toMatch(
        /quota_subscription_item_active_workspace_unique|already contains/iu,
      );
      expectSuccessful(await runSurrealCli(`
        CREATE quota_subscription_item:scheduled CONTENT {
          subscription: quota_subscription:acme_primary,
          workspace: workspace:existing,
          plan_revision: quota_plan_revision:plus_v1,
          revision: 2,
          status: "scheduled",
          effective_from: time::now(),
          correlation_id: "corr-item-scheduled"
        };
      `));

      expectSuccessful(await runSurrealCli(`
        CREATE quota_override_revision:existing_v1 CONTENT {
          workspace: workspace:existing,
          revision: 1,
          patches: [{
            rule_key: "records-ent",
            action: "replace",
            limit: { kind: "finite", value: 200 }
          }],
          customer_reason: "temporary expansion",
          operator_reason: "approved support request",
          created_by_subject: "operator:test",
          authorized_capability: "quota.override.write",
          effective_at: time::now(),
          request_id: "request-override-v1",
          correlation_id: "corr-override-v1"
        };
        CREATE workspace_quota_override:existing CONTENT {
          workspace: workspace:existing,
          active_revision: quota_override_revision:existing_v1
        };
      `));
      const duplicateOverride = await runSurrealCli(`
        CREATE workspace_quota_override:existing_duplicate CONTENT {
          workspace: workspace:existing,
          active_revision: quota_override_revision:existing_v1
        };
      `, undefined, true);
      expect(duplicateOverride).toMatch(
        /workspace_quota_override_workspace_unique|already contains/iu,
      );

      const immutableRevision = await runSurrealCli(
        'UPDATE quota_plan_revision:plus_v1 SET correlation_id = "mutated";',
        undefined,
        true,
      );
      expect(immutableRevision).toContain(
        "immutable-control-plane-record:quota_plan_revision",
      );
      const unchangedRevision = await runSurrealCli(
        "SELECT correlation_id FROM ONLY quota_plan_revision:plus_v1;",
      );
      expect(unchangedRevision).toContain('"correlation_id":"corr-plan-v1"');

      expectSuccessful(await runSurrealCli(`
        CREATE resource_entitlement:existing_v1 CONTENT {
          workspace: workspace:existing,
          revision: 1,
          source_type: "manual",
          subscription_item: quota_subscription_item:active_primary,
          plan_revision: quota_plan_revision:plus_v1,
          override_revision: quota_override_revision:existing_v1,
          service_mode: "standard",
          rules: [${productRule}],
          source_digest: "source-digest-v1",
          effective_at: time::now(),
          correlation_id: "corr-entitlement-v1",
          causation_id: "request-override-v1"
        };
        CREATE quota_policy_projection:existing_v1 CONTENT {
          workspace: workspace:existing,
          entitlement: resource_entitlement:existing_v1,
          revision: 1,
          compiler_version: "1.0.0",
          native_capability: "native-resource-quota-v1",
          native_contract_major: 1,
          info_format_version: 1,
          rules: [${compiledRule}],
          rule_labels: [{
            rule_id: "rule-records-ent",
            rule_key: "records-ent",
            resource: "record",
            customer_label: "实体记录",
            customer_description: "ent 开头的表最多 100 条记录"
          }],
          canonical_digest: "projection-digest-v1",
          correlation_id: "corr-entitlement-v1",
          causation_id: "resource_entitlement:existing_v1"
        };
        CREATE entitlement_operation:resolve_v1 CONTENT {
          workspace: workspace:existing,
          operation_kind: "manual_assignment",
          outcome: "succeeded",
          entitlement: resource_entitlement:existing_v1,
          projection: quota_policy_projection:existing_v1,
          idempotency_key: "entitlement-resolve-v1",
          request_id: "request-entitlement-v1",
          actor_kind: "operator",
          actor_subject: "operator:test",
          authorized_capability: "quota.subscription.write",
          reason: "manual plan assignment",
          effective_at: time::now(),
          correlation_id: "corr-entitlement-v1",
          causation_id: "request-override-v1"
        };
        CREATE quota_materialization_operation:apply_v1 CONTENT {
          workspace: workspace:existing,
          entitlement: resource_entitlement:existing_v1,
          projection: quota_policy_projection:existing_v1,
          status: "pending",
          idempotency_key: "materialize-v1",
          request_id: "request-materialize-v1",
          correlation_id: "corr-entitlement-v1",
          causation_id: "entitlement_operation:resolve_v1"
        };
        CREATE quota_materialization_attempt:apply_v1_a1 CONTENT {
          operation: quota_materialization_operation:apply_v1,
          attempt_number: 1,
          fencing_token: 1,
          worker_id: "worker-test",
          outcome: "succeeded",
          observed_after_generation: 1,
          observed_after_digest: "projection-digest-v1",
          ledger_state: "ready",
          usage_trusted: true,
          started_at: time::now(),
          completed_at: time::now(),
          duration_ms: 1,
          correlation_id: "corr-entitlement-v1",
          causation_id: "quota_materialization_operation:apply_v1"
        };
        CREATE quota_audit_event:apply_v1 CONTENT {
          event_kind: "quota.materialization.succeeded",
          workspace: workspace:existing,
          entitlement_operation: entitlement_operation:resolve_v1,
          materialization_operation: quota_materialization_operation:apply_v1,
          materialization_attempt: quota_materialization_attempt:apply_v1_a1,
          actor_kind: "system",
          before_reference: "quota_policy_projection:none",
          after_reference: "quota_policy_projection:existing_v1",
          correlation_id: "corr-entitlement-v1",
          causation_id: "quota_materialization_attempt:apply_v1_a1"
        };
      `));
      const causation = await runSurrealCli(`
        SELECT causation_id FROM ONLY entitlement_operation:resolve_v1;
        SELECT causation_id FROM ONLY quota_materialization_attempt:apply_v1_a1;
        SELECT causation_id FROM ONLY quota_audit_event:apply_v1;
      `);
      expect(causation).toContain("request-override-v1");
      expect(causation).toContain("quota_materialization_operation:apply_v1");
      expect(causation).toContain("quota_materialization_attempt:apply_v1_a1");

      expectSuccessful(await runSurrealCli(`
        CREATE quota_alert_state:record_90_v1 CONTENT {
          workspace: workspace:existing,
          applied_projection: quota_policy_projection:existing_v1,
          alert_kind: "threshold",
          resource_key: "record/ent",
          table_identity: "ent_case",
          threshold_percent: 90,
          episode: 1,
          dedupe_key: "existing:record/ent:ent_case:90:1",
          state: "notified",
          used: 90,
          limit: 100,
          last_ratio_percent: 90,
          first_observed_at: time::now(),
          last_observed_at: time::now(),
          notified_at: time::now()
        };
        CREATE quota_notification_outbox:record_90_v1 CONTENT {
          workspace: workspace:existing,
          billing_account: billing_account:acme,
          alert_state: quota_alert_state:record_90_v1,
          audience: "workspace_admin",
          recipient_subject: "owner-existing",
          channel: "in_app",
          dedupe_key: "existing:record/ent:ent_case:90:1:owner-existing",
          payload: {
            format_version: 1,
            kind: "threshold",
            threshold_percent: 90,
            resource_key: "record/ent",
            label: "实体记录",
            table_identity: "ent_case",
            used: 90,
            limit: 100
          },
          correlation_id: "corr-alert-record-90",
          causation_id: "existing:record/ent:ent_case:90:1"
        };
        CREATE quota_notification_delivery:record_90_v1 CONTENT {
          notification: quota_notification_outbox:record_90_v1,
          status: "pending",
          attempt_count: 0
        };
        UPDATE quota_notification_delivery:record_90_v1 SET read_at = time::now();
      `));
      const alertSnapshot = await runSurrealCli(`
        SELECT alert_kind, threshold_percent
        FROM ONLY quota_alert_state:record_90_v1;
        SELECT read_at != NONE AS read
        FROM ONLY quota_notification_delivery:record_90_v1;
      `);
      expect(alertSnapshot).toContain('"alert_kind":"threshold"');
      expect(alertSnapshot).toContain('"read":true');

      expectSuccessful(await runSurrealCli(`
        DEFINE TABLE quota_test_identity SCHEMAFULL PERMISSIONS FULL;
        DEFINE FIELD username ON TABLE quota_test_identity TYPE string;
        DEFINE FIELD password ON TABLE quota_test_identity TYPE string;
        DEFINE ACCESS quota_test_record ON DATABASE TYPE RECORD
          SIGNIN (
            SELECT * FROM quota_test_identity
            WHERE username = $username
              AND crypto::argon2::compare(password, $password)
          )
          DURATION FOR SESSION 1h;
        CREATE quota_test_identity:member CONTENT {
          username: "quota-member",
          password: crypto::argon2::generate("quota-member-pass")
        };
      `));
      recordSession = new Surreal();
      const rpcEndpoint = endpoint.endsWith("/rpc") ? endpoint : `${endpoint}/rpc`;
      await recordSession.connect(rpcEndpoint, { namespace, database });
      await recordSession.signin({
        namespace,
        database,
        access: "quota_test_record",
        variables: {
          username: "quota-member",
          password: "quota-member-pass",
        },
      });
      const [deniedSelect] = await recordSession
        .query<[unknown[]]>("SELECT * FROM quota_plan;")
        .collect();
      expect(deniedSelect).toEqual([]);
      const [deniedWrite] = await recordSession
        .query<[unknown[]]>(`
          CREATE quota_plan:denied CONTENT {
            plan_key: "denied",
            display_name: "Denied",
            visibility: "internal",
            status: "active"
          };
        `)
        .collect();
      expect(deniedWrite).toEqual([]);
      await expect(
        recordSession.query("DEFINE TABLE denied_structure SCHEMALESS;").collect(),
      ).rejects.toThrow();

      expect(await applyPendingMigrations(migrations)).toBe(0);
      const restartSnapshot = await runSurrealCli(`
        SELECT count() AS workspaces FROM workspace GROUP ALL;
        SELECT count() AS plans FROM quota_plan GROUP ALL;
        SELECT count() AS attempts FROM quota_materialization_attempt GROUP ALL;
      `);
      expect(restartSnapshot).toContain('"workspaces":1');
      expect(restartSnapshot).toContain('"plans":1');
      expect(restartSnapshot).toContain('"attempts":1');
    },
    60_000,
  );
});

describe("_system platform_secret sealed store against local SurrealDB", () => {
  localSurrealTest(
    "rotation write persists secret row and flexible audit detail (prod 030 schema regression)",
    async () => {
      const migrations = await readMigrations();
      expect(await applyPendingMigrations(migrations)).toBe(migrations.length);
      // PlatformSecretStore.put() 的写入形状：UPSERT 密文行 + CREATE 审计事件，
      // detail 为开放元数据对象（031 前 SCHEMAFULL 严格 object 会拒绝
      // detail.verifiedAgainst，导致生产 rotate 端点 500）。
      expectSuccessful(await runSurrealCli(`
        UPSERT ONLY platform_secret:idp_provision_token SET
          name = "idp_provision_token",
          envelope = "envelope-json",
          purpose = "idp provision token",
          updated_by = "ops:test",
          updated_at = time::now();
        CREATE platform_secret_event CONTENT {
          secret_name: "idp_provision_token",
          action: "rotate",
          actor_subject: "ops:test",
          source: "ops_api",
          detail: { verifiedAgainst: "GET /admin/tenants" },
          occurred_at: time::now()
        };
      `));
      const secretRow = await runSurrealCli(
        "SELECT name, envelope, updated_by FROM ONLY platform_secret:idp_provision_token;",
      );
      expect(secretRow).toContain('"name":"idp_provision_token"');
      expect(secretRow).toContain('"updated_by":"ops:test"');
      const eventRow = await runSurrealCli(
        "SELECT secret_name, action, actor_subject, detail FROM platform_secret_event;",
      );
      expect(eventRow).toContain('"action":"rotate"');
      expect(eventRow).toContain('"actor_subject":"ops:test"');
      expect(eventRow).toContain('"verifiedAgainst":"GET /admin/tenants"');
      // action 断言白名单仍然生效（FLEXIBLE 只放开 detail 子字段）。
      const badAction = await runSurrealCli(`
        CREATE platform_secret_event CONTENT {
          secret_name: "idp_provision_token",
          action: "steal",
          actor_subject: "ops:test",
          source: "ops_api",
          occurred_at: time::now()
        };
      `, undefined, true);
      expect(badAction).toMatch(/Found 'steal'/iu);
    },
    60_000,
  );
});
