import { describe, expect, test } from "bun:test";
import { runTestSubjectReaper, type TestSubjectReaperDeps } from "./reaper";
import type { Queryable } from "./store";

// 目录探测应答：覆盖全部引用表但故意不含可选旧表 quota_lifecycle_intent（验证门控跳过）。
const CATALOG_TABLES = Object.fromEntries([
  "user_workspace_index", "quota_subscription_item", "quota_override_revision",
  "workspace_quota_override", "resource_entitlement", "quota_policy_projection",
  "entitlement_operation", "quota_materialization_operation", "workspace_quota_runtime",
  "quota_operator_intent", "quota_audit_event", "quota_alert_state", "quota_notification_outbox",
  "quota_migration_assignment", "quota_migration_inventory", "quota_migration_signal",
  "quota_migration_workspace_operation", "quota_operator_intent_state", "workspace_activation_summary",
  "workspace_activation_summary_audit", "content_grant", "workspace_product_entitlement",
  "product_entitlement_audit", "workspace",
].map((name) => [name, `DEFINE TABLE ${name}`]));

/** 记录查询并返回预置行的假 _system 会话。 */
function fakeSystemDb(rules: { sql: string; rows?: Record<string, unknown>[] }[]) {
  const deletes: string[] = [];
  const db: Queryable = {
    async query(sql: string, _params: Record<string, unknown> = {}) {
      if (sql.trimStart().startsWith("DELETE")) {
        deletes.push(sql.replace(/\s+/g, " ").slice(0, 80));
        return [[]];
      }
      if (sql.includes("INFO FOR DB")) return [CATALOG_TABLES];
      for (const rule of rules) {
        if (sql.includes(rule.sql)) return [rule.rows ?? []];
      }
      return [[]];
    },
  };
  return { db, deletes };
}

function deps(db: Queryable, dropped: string[], now = "2026-11-10T00:00:00Z"): TestSubjectReaperDeps {
  return {
    systemDb: db,
    dropDatabase: async (name) => { dropped.push(name); },
    now: () => new Date(now),
    log: () => undefined,
  };
}

describe("runTestSubjectReaper", () => {
  test("到期 workspace 被删库并清引用，未到期不动", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT subject, email FROM user_workspace_index WHERE workspace", rows: [{ subject: "s1" }] },
      { sql: "SELECT subject, email, origin FROM test_subject", rows: [{ subject: "s1" }] },
      { sql: "FROM workspace WHERE id", rows: [{ id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" }] },
      { sql: "FROM test_subject WHERE expires_at", rows: [] },
    ]);
    const dropped: string[] = [];
    const result = await runTestSubjectReaper(deps(db, dropped));
    expect(result.workspacesPurged).toBe(1);
    expect(dropped).toEqual(["db_exp"]);
    expect(deletes.some((d) => d.includes("user_workspace_index"))).toBe(true);
    expect(deletes.some((d) => d.includes("quota_policy_projection"))).toBe(true);
    expect(deletes.some((d) => d.includes("DELETE workspace WHERE id"))).toBe(true);
    // 可选旧表 quota_lifecycle_intent 不在目录中：门控后不应对其发出 DELETE
    expect(deletes.some((d) => d.includes("quota_lifecycle_intent"))).toBe(false);
  });

  test("workspace 含非测试成员时跳过且不删库", async () => {
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [
        { id: "workspace:mixed", slug: "mixed", db_name: "db_m", owner_subject: "s1", test_origin: null },
      ] },
      { sql: "SELECT subject, email FROM user_workspace_index WHERE workspace", rows: [{ subject: "s1" }, { subject: "human" }] },
      { sql: "SELECT subject, email, origin FROM test_subject", rows: [{ subject: "s1" }] },
      { sql: "FROM workspace WHERE id", rows: [{ id: "workspace:mixed", slug: "mixed", db_name: "db_m", owner_subject: "s1", test_origin: null }] },
      { sql: "FROM test_subject WHERE expires_at", rows: [] },
    ]);
    const dropped: string[] = [];
    const result = await runTestSubjectReaper(deps(db, dropped));
    expect(result.workspacesSkipped).toBe(1);
    expect(dropped).toEqual([]);
  });

  test("未登录成员（subject = NONE）邮箱属于测试主体时不算外部成员；邮箱不属于时仍跳过", async () => {
    const rules = (memberEmail: string) => fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [
        { id: "workspace:pre", slug: "pre", db_name: "db_pre", owner_subject: "s1", test_origin: null },
      ] },
      { sql: "SELECT subject, email FROM user_workspace_index WHERE workspace", rows: [{ subject: "s1" }, { email: memberEmail }] },
      { sql: "SELECT subject, email, origin FROM test_subject", rows: [{ subject: "s1" }, { subject: "s2", email: "Kit+B@example.com", origin: "test-kit:agent" }, { subject: "s3", email: "typed@example.com", origin: "ops" }] },
      { sql: "FROM workspace WHERE id", rows: [{ id: "workspace:pre", slug: "pre", db_name: "db_pre", owner_subject: "s1", test_origin: null }] },
      { sql: "FROM test_subject WHERE expires_at", rows: [] },
    ]);
    const dropped: string[] = [];
    await runTestSubjectReaper(deps(rules("kit+b@example.com").db, dropped));
    expect(dropped).toEqual(["db_pre"]);
    const kept: string[] = [];
    await runTestSubjectReaper(deps(rules("someone@example.com").db, kept));
    expect(kept).toEqual([]);
    // 运营登记时手填的邮箱不可信：同邮箱的未登录成员仍算外部成员
    const opsTyped: string[] = [];
    await runTestSubjectReaper(deps(rules("typed@example.com").db, opsTyped));
    expect(opsTyped).toEqual([]);
  });

  test("到期 test_subject 摘除 operator/索引，内容记录不受影响", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s_old" }] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s_old" }] },
    ]);
    const result = await runTestSubjectReaper(deps(db, []));
    expect(result.subjectsPurged).toBe(1);
    expect(deletes.some((d) => d.includes("platform_operator_capability"))).toBe(true);
    expect(deletes.some((d) => d.includes("DELETE platform_operator"))).toBe(true);
    expect(deletes.some((d) => d.includes("DELETE test_subject"))).toBe(true);
    expect(deletes.some((d) => d.includes("content"))).toBe(false); // 内容不删
  });

  test("登记 test-kit 属主：workspace 循环不再动手（退役只走主体循环，dot 简单路）", async () => {
    const calls: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { calls.push(userId); };
    const result = await runTestSubjectReaper(d);
    // workspace 循环对 test-kit 属主只跳过——禁用与删库都不在此发生
    expect(result.workspacesPurged).toBe(0);
    expect(result.workspacesSkipped).toBe(1);
    expect(calls).toEqual([]);
    expect(dropped).toEqual([]);
  });

  test("主体 TTL 完整路径：先禁用 IdP 再删库，调用顺序可证", async () => {
    const order: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s1" }] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s1" }] },
      // 门禁查询（未到期/无期限库）→ 空，放行
      { sql: "SELECT VALUE id FROM workspace\n         WHERE owner_subject", rows: [] },
      { sql: "SELECT VALUE subject FROM test_subject", rows: [{ subject: "s1" }] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      { sql: "SELECT VALUE id FROM workspace WHERE owner_subject", rows: ["workspace:w1"] },
      { sql: "SELECT subject, email FROM user_workspace_index WHERE workspace", rows: [{ subject: "s1" }] },
      { sql: "SELECT subject, email, origin FROM test_subject", rows: [{ subject: "s1" }] },
      { sql: "FROM workspace WHERE id", rows: [{ id: "workspace:w1", slug: "w1", db_name: "db_w1", owner_subject: "s1", test_origin: "t" }] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { order.push(`disable:${userId}`); };
    const origDrop = d.dropDatabase;
    d.dropDatabase = async (n) => { order.push(`drop:${n}`); await origDrop(n); };
    const result = await runTestSubjectReaper(d);
    expect(result.subjectsPurged).toBe(1);
    expect(order).toEqual(["disable:s1", "drop:db_w1"]);
  });

  test("跨租约确定性回归：不可逆阶段中认领易手，旧执行者在下一个动作前停止", async () => {
    // 栅栏在禁用后、删库前易手（租约跨期+续期认领+释放的浓缩模拟）：
    // 第一次代际校验持有、第二次返回空——删库不得发生。
    let guardCalls = 0;
    const order: string[] = [];
    const db: Queryable = {
      async query(sql: string, _params: Record<string, unknown> = {}) {
        if (sql.includes("INFO FOR DB")) return [CATALOG_TABLES];
        if (sql.trimStart().startsWith("DELETE")) return [[]];
        if (sql.includes("FROM test_subject WHERE expires_at")) return [[{ subject: "s1" }]];
        if (sql.includes("UPDATE test_subject SET purge_claimed_until")) return [[{ subject: "s1" }]];
        if (sql.includes("SELECT VALUE id FROM workspace") && sql.includes("test_expires_at = NONE OR")) return [[]];
        if (sql.includes("SELECT VALUE subject FROM test_subject")) {
          guardCalls += 1;
          // 第一次（禁用前）持有；其后（删库前）已易手
          return [guardCalls <= 1 ? [{ subject: "s1" }] : []];
        }
        if (sql.includes("SELECT VALUE origin FROM test_subject WHERE subject")) return [["test-kit:agent"]];
        if (sql.includes("SELECT VALUE id FROM workspace WHERE owner_subject")) return [["workspace:w1"]];
        if (sql.includes("FROM workspace WHERE id")) return [[{ id: "workspace:w1", slug: "w1", db_name: "db_w1", owner_subject: "s1", test_origin: "t" }]];
        return [[]];
      },
    };
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { order.push(`disable:${userId}`); };
    const origDrop = d.dropDatabase;
    d.dropDatabase = async (n) => { order.push(`drop:${n}`); await origDrop(n); };
    const result = await runTestSubjectReaper(d);
    // 禁用已发生（幂等可重入），但认领易手后删库停止——库保留
    expect(order).toEqual(["disable:s1"]);
    expect(dropped).toEqual([]);
    expect(result.subjectsPurged).toBe(0);
    expect(guardCalls).toBeGreaterThanOrEqual(2);
  });

  test("登记主体属主：禁用失败则整组不删任何库（fail closed）", async () => {
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      { sql: "SELECT VALUE expires_at FROM test_subject WHERE subject", rows: ["2026-11-01T00:00:00Z"] },
      { sql: "test_expires_at = NONE OR test_expires_at > $now", rows: [] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s1" }] },
      { sql: "SELECT id, slug, db_name, owner_subject, test_origin, status FROM workspace", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async () => { throw new Error("IdP 禁用用户失败（403）"); };
    const result = await runTestSubjectReaper(d);
    expect(result.workspacesPurged).toBe(0);
    expect(result.workspacesSkipped).toBe(1);
    expect(dropped).toEqual([]);
  });

  test("登记主体属主：认领后重核发现已展期（续期先提交）→ 候选作废，不禁用不删库", async () => {
    const calls: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      { sql: "SELECT VALUE expires_at FROM test_subject WHERE subject", rows: ["2026-11-01T00:00:00Z"] },
      { sql: "test_expires_at = NONE OR test_expires_at > $now", rows: [] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s1" }] },
      // 重核查询返回空：续期已把 test_expires_at 展到未来
      { sql: "SELECT id, slug, db_name, owner_subject, test_origin, status FROM workspace", rows: [] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { calls.push(userId); };
    const result = await runTestSubjectReaper(d);
    expect(result.workspacesPurged).toBe(0);
    expect(calls).toEqual([]);
    expect(dropped).toEqual([]);
  });

  test("登记主体属主：认领不到（清理/续期持栅栏中）→ 跳过且不禁用", async () => {
    const calls: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      { sql: "SELECT VALUE expires_at FROM test_subject WHERE subject", rows: ["2026-11-01T00:00:00Z"] },
      { sql: "test_expires_at = NONE OR test_expires_at > $now", rows: [] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { calls.push(userId); };
    const result = await runTestSubjectReaper(d);
    expect(result.workspacesPurged).toBe(0);
    expect(result.workspacesSkipped).toBe(1);
    expect(calls).toEqual([]);
    expect(dropped).toEqual([]);
  });

  test("登记主体属主：主体本身未到期 → 三条件缺一，不动（dot 限定）", async () => {
    const calls: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      // 主体到期时间在未来（2027）——未到期，不得禁用也不得删库
      { sql: "SELECT VALUE expires_at FROM test_subject WHERE subject", rows: ["2027-01-01T00:00:00Z"] },
      { sql: "test_expires_at = NONE OR test_expires_at > $now", rows: [] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { calls.push(userId); };
    const result = await runTestSubjectReaper(d);
    expect(result.workspacesPurged).toBe(0);
    expect(result.workspacesSkipped).toBe(1);
    expect(calls).toEqual([]);
    expect(dropped).toEqual([]);
  });

  test("登记主体属主：名下仍有未到期工作区 → 三条件缺一，不动（dot 限定）", async () => {
    const calls: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE AND test_expires_at <= $now\n     AND owner_subject NOT IN", rows: [
        { id: "workspace:exp", slug: "exp", db_name: "db_exp", owner_subject: "s1", test_origin: "t" },
      ] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent"] },
      { sql: "SELECT VALUE expires_at FROM test_subject WHERE subject", rows: ["2026-11-01T00:00:00Z"] },
      // 名下还有未到期工作区——禁用会把活跃账号一起停掉，必须整组不动
      { sql: "test_expires_at = NONE OR test_expires_at > $now", rows: [{ id: "workspace:active" }] },
    ]);
    const dropped: string[] = [];
    const d = deps(db, dropped);
    d.disableIdpUser = async (userId) => { calls.push(userId); };
    const result = await runTestSubjectReaper(d);
    expect(result.workspacesPurged).toBe(0);
    expect(result.workspacesSkipped).toBe(1);
    expect(calls).toEqual([]);
    expect(dropped).toEqual([]);
  });

  test("注入时钟：未到 expires_at 的 workspace 不进入本轮", async () => {
    const { db } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [] },
    ]);
    const result = await runTestSubjectReaper(deps(db, [], "2026-01-01T00:00:00Z"));
    expect(result.workspacesPurged + result.subjectsPurged).toBe(0);
  });

  test("test-kit 主体：purge 先禁用 IdP 用户再清数据；禁用失败则什么都不删", async () => {
    const calls: string[] = [];
    const { db, deletes } = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s_kit" }] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE subject FROM test_subject", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent-1" as never] },
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const d = deps(db, []);
    d.disableIdpUser = async (userId) => { calls.push(`disable:${userId}`); };
    const result = await runTestSubjectReaper(d);
    expect(result.subjectsPurged).toBe(1);
    expect(calls).toEqual(["disable:s_kit"]);
    expect(deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);

    // 禁用抛错：fail closed——任何删除都不发生，下轮 reaper 重试
    const failingFixture = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s_kit" }] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE subject FROM test_subject", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent-1" as never] },
    ]);
    const failing = deps(failingFixture.db, []);
    failing.disableIdpUser = async () => { throw new Error("idp 403"); };
    // reaper 逐主体捕获错误（下轮重试）：断言该主体没清成、任何删除都未发生
    const failResult = await runTestSubjectReaper(failing);
    expect(failResult.subjectsPurged).toBe(0);
    expect(failingFixture.deletes.some((x) => x.includes("DELETE test_subject"))).toBe(false);
    expect(failingFixture.deletes.length).toBe(0);
  });

  test("test-kit 主体未配置 disableIdpUser 时 fail closed", async () => {
    const fixture = fakeSystemDb([
      { sql: "test_expires_at != NONE", rows: [] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s_kit" }] },
      { sql: "UPDATE test_subject SET purge_claimed_until", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE subject FROM test_subject", rows: [{ subject: "s_kit" }] },
      { sql: "SELECT VALUE origin FROM test_subject WHERE subject", rows: ["test-kit:agent-1" as never] },
    ]);
    const result = await runTestSubjectReaper(deps(fixture.db, []));
    expect(result.subjectsPurged).toBe(0);
    expect(fixture.deletes.length).toBe(0);
  });

});
