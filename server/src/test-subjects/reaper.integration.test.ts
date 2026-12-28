import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DateTime, jsonify, type Surreal } from "surrealdb";

import { applySystemFixtureSchema, startMemorySurrealFork } from "../../test/memory-surreal-fork";
import { runTestSubjectReaper } from "./reaper";
import { createOpsTestSubjectsRoutes } from "../routes/ops-test-subjects";
import { findTestSubject, isActiveTestSubject, isExpiredTestSubject } from "./store";
import { listPrivacyReminders } from "../db/legal-retention";
import { sweepHostedWorkspaces } from "../workspaces/hosted-retention";
import { loadPlatformContentScripts } from "@surreal-ck/shared/platform-content-schema";

const RUN_INTEGRATION = process.env.RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS === "1";
const localTest = test.skipIf(!RUN_INTEGRATION);
const surrealBinary = process.env.SURREAL_BINARY ?? "surreal";
const namespace = "main";
const database = "_system";

let fork: ReturnType<typeof startMemorySurrealFork> | undefined;
let db: Surreal | undefined;

function rows(result: unknown): Record<string, unknown>[] {
  const value = Array.isArray(result) ? jsonify(result[0]) : undefined;
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  return typeof value === "object" && value !== null ? [value as Record<string, unknown>] : [];
}

function queryClient() {
  if (!db) throw new Error("integration database not initialized");
  return {
    query: async (sql: string, params?: Record<string, unknown>) =>
      await db!.query(sql, params),
    beginTransaction: () => db!.beginTransaction(),
  };
}

const deps = (now: string) => ({
  systemDb: queryClient(),
  dropDatabase: async (dbName: string) => {
    await db!.query(`REMOVE DATABASE IF EXISTS ${dbName};`);
  },
  now: () => new Date(now),
  log: () => undefined,
});

describe("test-subject reaper against real fork SurrealDB", () => {
  beforeAll(async () => {
    if (!RUN_INTEGRATION) return;
    fork = startMemorySurrealFork(surrealBinary);
    await fork.ready();
    db = await fork.connect({ namespace, database });
    await applySystemFixtureSchema(db);
    await db.query("DEFINE DATABASE platform_content;");
    const content = await fork.connect({ namespace, database: "platform_content" });
    try {
      for (const script of await loadPlatformContentScripts()) await content.query(script.sql);
    } finally { await content.close(); }

    // 两个测试主体：expired（已到期）与 live（未到期）
    await db.query(
      `INSERT INTO test_subject [
        { id: test_subject:expired, subject: "sub_expired", email: NONE,
          expires_at: <datetime>$exp, origin: "task-exp" },
        { id: test_subject:live, subject: "sub_live", email: NONE,
          expires_at: <datetime>$live, origin: "task-live" }
      ];`,
      { exp: new DateTime("2026-01-01T00:00:00Z"), live: new DateTime("2030-01-01T00:00:00Z") },
    );

    // 三个测试 workspace：到期、未到期、到期但含非测试成员
    await db.query(
      `INSERT INTO workspace [
        { id: workspace:w_exp, slug: "w-exp", name: "W Exp", db_name: "ws_ts_exp",
          owner_subject: "sub_expired", status: "active",
          test_expires_at: <datetime>$exp, test_origin: "task-exp" },
        { id: workspace:w_live, slug: "w-live", name: "W Live", db_name: "ws_ts_live",
          owner_subject: "sub_live", status: "active",
          test_expires_at: <datetime>$live, test_origin: "task-live" },
        { id: workspace:w_mixed, slug: "w-mixed", name: "W Mixed", db_name: "ws_ts_mixed",
          owner_subject: "sub_expired", status: "active",
          test_expires_at: <datetime>$exp, test_origin: "task-exp" }
      ];`,
      { exp: new DateTime("2026-01-01T00:00:00Z"), live: new DateTime("2030-01-01T00:00:00Z") },
    );
    for (const dbName of ["ws_ts_exp", "ws_ts_live", "ws_ts_mixed"]) {
      await db.query(`DEFINE DATABASE ${dbName};`);
    }

    // 成员索引与 _system 引用行
    await db.query(
      `INSERT INTO user_workspace_index [
        { subject: "sub_expired", email: NONE, workspace: workspace:w_exp, db_name: "ws_ts_exp", role: "admin", joined_at: <datetime>$t },
        { subject: "sub_live", email: NONE, workspace: workspace:w_live, db_name: "ws_ts_live", role: "admin", joined_at: <datetime>$t },
        { subject: "sub_expired", email: NONE, workspace: workspace:w_mixed, db_name: "ws_ts_mixed", role: "admin", joined_at: <datetime>$t },
        { subject: "human_member", email: NONE, workspace: workspace:w_mixed, db_name: "ws_ts_mixed", role: "participant", joined_at: <datetime>$t }
      ];`,
      { t: new DateTime("2025-06-01T00:00:00Z") },
    );
    await db.query(
      `INSERT INTO quota_policy_projection [
        { workspace: workspace:w_exp, desired_revision: 1, applied_revision: NONE, status: "pending" },
        { workspace: workspace:w_live, desired_revision: 1, applied_revision: NONE, status: "pending" }
      ];`,
    ).catch(() => undefined);
    await db.query(
      `INSERT INTO quota_lifecycle_intent { workspaces: [workspace:w_exp], status: "pending" };`,
    ).catch(() => undefined);

    // 到期主体的计费残留（manual 来源路径产生的行形状）
    await db.query(
      `INSERT INTO billing_account { id: billing_account:expired, account_key: "personal:sub_expired", name: "t", kind: "personal", status: "active" };
       INSERT INTO billing_account_member { billing_account: billing_account:expired, subject: "sub_expired", role: "owner", status: "active" };
       INSERT INTO quota_subscription { id: quota_subscription:expired, billing_account: billing_account:expired, source: "manual", status: "active", revision: 1, correlation_id: "c" };
       INSERT INTO quota_subscription_item { subscription: quota_subscription:expired, workspace: workspace:w_exp, plan_revision: quota_plan_revision:trial_v2, product_plan_revision: NONE, effective_from: <datetime>$t, effective_until: NONE, revision: 1, status: "active", correlation_id: "c", causation_id: "c" };
       INSERT INTO billing_account { id: billing_account:live, account_key: "personal:sub_live", name: "t", kind: "personal", status: "active" };
       INSERT INTO billing_account_member { billing_account: billing_account:live, subject: "sub_live", role: "owner", status: "active" };
       INSERT INTO quota_subscription { id: quota_subscription:live, billing_account: billing_account:live, source: "manual", status: "active", revision: 1, correlation_id: "c" };`,
      { t: new DateTime("2025-06-01T00:00:00Z") },
    );

    // 到期主体的运营身份
    await db.query(
      `INSERT INTO platform_operator { id: platform_operator:expired, subject: "sub_expired", display_name: "测试", status: "active", kind: "agent" };
       INSERT INTO platform_operator_capability { operator: platform_operator:expired, capability: "content.publish", status: "active", granted_by_subject: "test" };
       INSERT INTO platform_operator { id: platform_operator:live, subject: "sub_live", display_name: "测试", status: "active", kind: "agent" };`,
    );
  });

  afterAll(async () => {
    await fork?.close();
  });

  localTest("048 schema：test_subject 与 workspace 到期字段落成", async () => {
    const info = await db!.query(`INFO FOR TABLE test_subject;`);
    expect(rows(info).length >= 0).toBe(true);
    const expired = await findTestSubject(queryClient(), "sub_expired");
    expect(expired?.subject).toBe("sub_expired");
    expect(await isExpiredTestSubject(queryClient(), "sub_expired", new Date("2026-11-01"))).toBe(true);
    expect(await isActiveTestSubject(queryClient(), "sub_live", new Date("2026-11-01"))).toBe(true);
  });

  localTest("PUT 路由在真实库上 upsert test_subject、operator 与能力并回填 workspace", async () => {
    const app = createOpsTestSubjectsRoutes({
      requireOperator: () => async (c, next) => {
        c.set("platformOperator", { subject: "test-admin", capabilities: ["test.manage"] });
        await next();
      },
      getSystemDb: async () => queryClient(),
    });
    // w_live 只有 sub_live 一个成员 → PUT 应回填 test 字段（已由夹具带值，验证幂等覆盖）
    const res = await app.request("/api/ops/test-subjects/sub_put", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expiresAt: new Date(Date.now() + 10 * 24 * 3600_000).toISOString(),
        origin: "task-put",
        contentCapabilities: ["content.submit", "content.publish"],
      }),
    });
    if (res.status !== 200) console.error("PUT body:", await res.clone().text());
    expect(res.status).toBe(200);
    const stored = rows(await db!.query(`SELECT subject, expires_at, origin FROM test_subject WHERE subject = "sub_put";`));
    expect(stored).toHaveLength(1);
    expect(Date.parse(String(jsonify(stored[0].expires_at)))).toBeGreaterThan(Date.now());
    expect(stored[0].origin).toBe("task-put");
    expect(rows(await db!.query(`SELECT id FROM platform_operator WHERE subject = "sub_put";`))).toHaveLength(1);
    const capsResult = jsonify(await db!.query(
      `SELECT VALUE capability FROM platform_operator_capability
       WHERE operator IN (SELECT VALUE id FROM platform_operator WHERE subject = "sub_put");`,
    )) as unknown[][];
    expect([...(capsResult[0] as string[])].sort()).toEqual(["content.publish", "content.submit"]);
  });

  localTest("runTestSubjectReaper 纯告警（老板终裁）：到期主体与库零破坏——全部保留，只发一条聚合告警", async () => {
    const alerts: string[] = [];
    const d = deps("2026-11-01T00:00:00Z");
    d.alert = async (a) => { alerts.push(a.key); };
    const result = await runTestSubjectReaper(d);

    // 零破坏实证：到期库仍在、所有行保留
    const dbs = jsonify((await db!.query(`INFO FOR NAMESPACE;`)) as unknown[])[0] as
      Record<string, { databases?: Record<string, string> }> | Record<string, unknown>;
    const dbNames = Object.keys((dbs as { databases?: Record<string, string> }).databases ?? {});
    expect(dbNames).toContain("ws_ts_exp");
    expect(dbNames).toContain("ws_ts_live");
    expect(dbNames).toContain("ws_ts_mixed");

    // workspace / 索引 / 主体 / 计费行全部原样保留——自动 TTL 不动任何东西
    expect(rows(await db!.query(`SELECT id FROM workspace WHERE id = workspace:w_exp;`))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM user_workspace_index WHERE workspace = workspace:w_exp;`))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM test_subject WHERE subject = "sub_expired";`))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM platform_operator WHERE subject = "sub_expired";`))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM billing_account WHERE account_key = "personal:sub_expired";`))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM test_subject WHERE subject = "sub_live";`))).toHaveLength(1);

    // 一条聚合告警（含到期主体与库计数）
    expect(result.expiredSubjects).toBe(1);
    expect(result.expiredWorkspaces).toBeGreaterThanOrEqual(1);
    expect(alerts).toEqual(["test-subject-ttl-expired"]);
  });

  localTest("托管工作区只在完整导出窗口关闭后拆除，可演练并从失败恢复", async () => {
    await db!.query(`
      INSERT INTO workspace [
        { id: workspace:ret_expired, slug: "ret-expired", name: "Expired", db_name: "ws_ret_expired", owner_subject: "owner", status: "active", hosted_subscription_ended_at: d"2025-01-01T00:00:00Z", hosted_export_handoff_ref: "handoff-1" },
        { id: workspace:ret_live, slug: "ret-live", name: "Live", db_name: "ws_ret_live", owner_subject: "owner", status: "active", hosted_subscription_ended_at: d"2025-01-01T00:00:01Z", hosted_export_handoff_ref: "handoff-2" },
        { id: workspace:ret_hold, slug: "ret-hold", name: "Hold", db_name: "ws_ret_hold", owner_subject: "owner", status: "active", hosted_subscription_ended_at: d"2025-01-01T00:00:00Z", hosted_export_handoff_ref: "handoff-3", hosted_retention_hold: true },
        { id: workspace:ret_newsub, slug: "ret-newsub", name: "Renewed", db_name: "ws_ret_newsub", owner_subject: "owner", status: "active", hosted_subscription_ended_at: d"2025-01-01T00:00:00Z", hosted_export_handoff_ref: "handoff-4" },
        { id: workspace:ret_missing, slug: "ret-missing", name: "Missing", db_name: "ws_ret_missing", owner_subject: "owner", status: "active" }
      ];
      DEFINE DATABASE ws_ret_expired;
      DEFINE DATABASE ws_ret_live;
      CREATE roster_meeting_settlement:removed SET workspace=workspace:ret_expired, database="ws_ret_expired",
        meeting="roster_meeting:gone", started_at=time::now();
      CREATE roster_meeting_settlement:kept SET workspace=workspace:ret_live, database="ws_ret_live",
        meeting="roster_meeting:kept", started_at=time::now();
      CREATE roster_meeting_settlement:sealed SET workspace=workspace:ret_expired, database="ws_ret_expired",
        meeting="roster_meeting:sealed", completed_at=time::now(), archived_at=time::now();
      INSERT INTO user_workspace_index { workspace: workspace:ret_expired, db_name: "ws_ret_expired", subject: "owner", role: "admin" };
      CREATE quota_override_revision:ret_expired CONTENT { workspace: workspace:ret_expired, revision: 1, patches: [],
        customer_reason: "test", operator_reason: "test", created_by_subject: "ops", authorized_capability: "quota.manage",
        effective_at: d"2025-01-01T00:00:00Z", request_id: "ret-override", correlation_id: "ret-override" };
      INSERT INTO quota_subscription_item { subscription: quota_subscription:live, workspace: workspace:ret_newsub,
        plan_revision: quota_plan_revision:trial_v2, effective_from: d"2025-01-01T00:00:00Z", revision: 1,
        status: "scheduled", correlation_id: "ret-renewal" };
    `);
    await expect(db!.query(`UPDATE workspace:ret_missing SET hosted_subscription_ended_at = d"2025-01-01T00:00:00Z";`).collect())
      .rejects.toThrow("hosted-workspace-export-handoff-required");
    await expect(db!.query(`UPDATE workspace:ret_missing SET hosted_subscription_ended_at = d"2025-01-01T00:00:00Z", hosted_export_handoff_ref = "  ";`).collect())
      .rejects.toThrow("hosted_export_handoff_ref");
    await db!.query(`
      UPDATE workspace:ret_missing SET hosted_subscription_ended_at = d"2025-01-01T00:00:00Z", hosted_export_handoff_ref = "handoff-5";
      UPDATE workspace:ret_missing SET hosted_export_handoff_ref = NONE;
    `);
    const clock = "2025-01-31T00:00:00Z";
    const logs: [string, Record<string, unknown>][] = [];
    const input = {
      now: new Date(clock), dryRun: true,
      log: (event: string, fields: Record<string, unknown>) => { logs.push([event, fields]); },
    };
    await sweepHostedWorkspaces(deps(clock), input);
    expect(logs).toEqual([["hosted.dry-run", { count: 1, missingExportHandoff: 1 }]]);
    expect(rows(await db!.query("SELECT id FROM workspace:ret_expired WHERE hosted_purge_started_at = NONE;"))).toHaveLength(1);
    await expect(db!.query("DELETE quota_override_revision:ret_expired;").collect()).rejects.toThrow("immutable-control-plane-record:quota_override_revision");
    await expect(sweepHostedWorkspaces({
      ...deps(clock), dropDatabase: async () => { throw new Error("transient failure"); },
    }, { ...input, dryRun: false })).rejects.toThrow("hosted-workspace-purge-failed");
    expect(rows(await db!.query('SELECT id FROM workspace:ret_expired WHERE hosted_purge_started_at != NONE AND status = "archived";'))).toHaveLength(1);
    expect(rows(await db!.query("SELECT id FROM roster_meeting_settlement:removed WHERE completed_at=NONE"))).toHaveLength(1);
    const apply = () => sweepHostedWorkspaces(deps(clock), { ...input, dryRun: false });
    await apply();
    await apply();
    expect(rows(await db!.query("SELECT id FROM roster_meeting_settlement:removed WHERE completed_at!=NONE AND last_failure='workspace-removed' AND archived_at=NONE"))).toHaveLength(1);
    expect(rows(await db!.query("SELECT id FROM roster_meeting_settlement:kept WHERE completed_at=NONE"))).toHaveLength(1);
    expect(rows(await db!.query("SELECT id FROM roster_meeting_settlement:sealed WHERE archived_at!=NONE AND last_failure=NONE"))).toHaveLength(1);
    expect(rows(await db!.query("SELECT id FROM workspace:ret_missing WHERE hosted_purge_started_at = NONE;"))).toHaveLength(1);
    expect(rows(await db!.query(`SELECT id FROM [workspace:ret_live, workspace:ret_hold, workspace:ret_newsub, workspace:ret_expired];`))).toHaveLength(3);
    expect(rows(await db!.query("SELECT id FROM user_workspace_index WHERE workspace = workspace:ret_expired;"))).toHaveLength(0);
    expect(rows(await db!.query("SELECT id FROM quota_override_revision:ret_expired;"))).toHaveLength(0);
    const [catalog] = await db!.query<[{ databases: Record<string, unknown> }]>("INFO FOR NS;");
    expect(catalog.databases).not.toHaveProperty("ws_ret_expired");
    expect(catalog.databases).toHaveProperty("ws_ret_live");
  });

  localTest("隐私登记按接收时间设置到期日，提醒未答复请求以及关联的拒绝申诉", async () => {
    await db!.query(`
      CREATE privacy_request:ret_denied SET kind = "access", jurisdiction = "oregon",
        received_at = d"2025-01-01T00:00:00Z", responded_at = d"2025-01-02T00:00:00Z", decision = "denied";
      CREATE privacy_request:ret_appeal SET kind = "appeal", jurisdiction = "oregon",
        received_at = d"2025-01-03T00:00:00Z", original_request = privacy_request:ret_denied;
      CREATE privacy_request:ret_eea SET kind = "export", jurisdiction = "eea-uk", received_at = d"2025-01-01T00:00:00Z";
      CREATE privacy_request:ret_new SET kind = "correction", jurisdiction = "oregon", received_at = d"2025-02-10T00:00:00Z";
    `);
    expect(await listPrivacyReminders(queryClient(), new Date("2025-02-10T00:00:00Z"))).toEqual([
      { id: "privacy_request:ret_eea", dueAt: "2025-01-29T00:00:00.000Z", overdue: true },
      { id: "privacy_request:ret_appeal", dueAt: "2025-02-17T00:00:00.000Z", overdue: false },
    ]);
  });
});
