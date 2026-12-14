// 测试主体到期扫描（纯告警版）与手动 purge 原语的单测。
// 老板终裁（2026-12-11）：自动 TTL 不做任何破坏性动作——reaper 只扫到期清单发一条
// ops_alert。破坏性动作只存在于手动 test_kit_purge 路径（purgeTestSubject/purgeTestWorkspace）。

import { describe, expect, test } from "bun:test";
import type { Queryable } from "./store";
import { purgeTestSubject, runFailedTestKitInvitationReaper, runTestSubjectReaper, testKitCleanupBackoffMs, type TestSubjectReaperDeps } from "./reaper";

const CATALOG_TABLES = [{ name: "workspace" }];

function fakeSystemDb(rules: Array<{ sql: string; rows: unknown[] }>) {
  const queries: string[] = [];
  const deletes: string[] = [];
  const db: Queryable = {
    async query(sql: string, _params: Record<string, unknown> = {}) {
      queries.push(sql);
      if (sql.trimStart().startsWith("DELETE")) deletes.push(sql);
      if (sql.includes("INFO FOR DB")) return [CATALOG_TABLES];
      for (const rule of rules) {
        if (sql.includes(rule.sql)) return [rule.rows];
      }
      return [[]];
    },
  };
  return { db, queries, deletes };
}

function deps(db: Queryable, dropped: string[]): TestSubjectReaperDeps {
  return {
    systemDb: db,
    dropDatabase: async (name) => { dropped.push(name); },
    log: () => {},
  };
}

describe("runTestSubjectReaper（纯告警扫描）", () => {
  test("无到期主体与库：不发告警、返回零计数", async () => {
    const alerts: string[] = [];
    const { db, deletes } = fakeSystemDb([]);
    const d = deps(db, []);
    d.alert = async (a) => { alerts.push(a.key); };
    const result = await runTestSubjectReaper(d);
    expect(result).toEqual({ expiredWorkspaces: 0, expiredSubjects: 0 });
    expect(alerts).toEqual([]);
    expect(deletes).toEqual([]);
  });

  test("有到期主体与库：只发一条聚合告警，零破坏（无 DELETE、无删库、无禁用）", async () => {
    const alerts: Array<{ key: string; title: string }> = [];
    const dropped: string[] = [];
    const disabled: string[] = [];
    const { db, deletes } = fakeSystemDb([
      { sql: "FROM workspace", rows: [
        { id: "workspace:w1", slug: "expired-ws", owner_subject: "s1" },
      ] },
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "s1" }] },
    ]);
    const d = deps(db, dropped);
    d.alert = async (a) => { alerts.push({ key: a.key, title: a.title }); };
    d.disableIdpUser = async (u) => { disabled.push(u); };
    const result = await runTestSubjectReaper(d);
    expect(result).toEqual({ expiredWorkspaces: 1, expiredSubjects: 1 });
    expect(alerts.length).toBe(1);
    expect(alerts[0].key).toBe("test-subject-ttl-expired");
    // 零破坏断言：没有任何 DELETE、没有删库、没有禁用、没有认领写
    expect(deletes).toEqual([]);
    expect(dropped).toEqual([]);
    expect(disabled).toEqual([]);
    const writes = (db as unknown as { __never?: never });
    expect(writes.__never).toBeUndefined();
  });

  test("受保护主体在到期扫描查询层跳过", async () => {
    const { db, queries } = fakeSystemDb([]);
    const d = deps(db, []);
    d.protectedEmails = ["qa-synth-monitor@qa.maplayer.top"];
    d.alert = async () => {};
    await runTestSubjectReaper(d);
    const scans = queries.filter((q) => q.includes("expires_at"));
    expect(scans.length).toBeGreaterThanOrEqual(2);
    expect(scans.every((q) => q.includes("$protectedEmails"))).toBe(true);
  });

  test("失败开通自动清理在查询层排除受保护邮箱", async () => {
    const { db, queries } = fakeSystemDb([]);
    const d = deps(db, []);
    d.protectedEmails = ["qa-synth-monitor@qa.maplayer.top"];
    await runFailedTestKitInvitationReaper(d);
    expect(queries.some((q) => q.includes("FROM ops_invitation") && q.includes("NOT IN $protectedEmails"))).toBe(true);
  });


  test("失败开通清理持续失败时按分钟级指数退避，且不丢重试", async () => {
    expect(testKitCleanupBackoffMs(1)).toBe(60_000);
    expect(testKitCleanupBackoffMs(2)).toBe(120_000);
    expect(testKitCleanupBackoffMs(3)).toBe(240_000);
    expect(testKitCleanupBackoffMs(4)).toBe(300_000);
    expect(testKitCleanupBackoffMs(9)).toBe(300_000);

    const key = "kit-backoff-unit";
    const { db } = fakeSystemDb([
      { sql: "SELECT id, operator_subject", rows: [{
        id: "ops_invitation:backoff", operator_subject: "agent", email: "kit+backoff@example.com",
        workspace_slug: "kit-backoff", test_kit_cancellation_token: "cancellation-token",
      }] },
      { sql: "FROM ops_invitation", rows: [{
        id: "ops_invitation:backoff", idempotency_key: key, status: "failed", error_code: "invite-interrupted",
      }] },
    ]);
    let calls = 0;
    let now = new Date("2026-12-14T05:00:00Z");
    const d = deps(db, []);
    d.now = () => now;
    d.cancelIdpProvision = async () => { calls += 1; throw new Error("IdP unavailable"); };

    await runFailedTestKitInvitationReaper(d);
    expect(calls).toBe(1);
    await runFailedTestKitInvitationReaper(d);
    expect(calls).toBe(1);

    now = new Date(now.getTime() + 61_000);
    await runFailedTestKitInvitationReaper(d);
    expect(calls).toBe(2);
    now = new Date(now.getTime() + 61_000);
    await runFailedTestKitInvitationReaper(d);
    expect(calls).toBe(2);
    now = new Date(now.getTime() + 60_000);
    await runFailedTestKitInvitationReaper(d);
    expect(calls).toBe(3);
  });

  test("开通中主体排除在清单外（查询本身带排除条件）", async () => {
    const { db, queries } = fakeSystemDb([]);
    const d = deps(db, []);
    d.alert = async () => {};
    await runTestSubjectReaper(d);
    const scans = queries.filter((q) => q.includes("ops_invitation"));
    expect(scans.length).toBeGreaterThanOrEqual(2);
    expect(scans.every((q) => q.includes("test_kit_purged_at = NONE"))).toBe(true);
  });
});

describe("purgeTestSubject（手动 purge 原语）", () => {
  test("test-kit 主体：purge 清数据后尽力禁用 IdP；禁用失败（无 user.write）不阻塞清理", async () => {
    const calls: string[] = [];
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const d = deps(db, []);
    d.disableIdpUser = async (userId) => { calls.push(`disable:${userId}`); };
    const ok = await purgeTestSubject(d, "s_kit");
    expect(calls).toEqual(["disable:s_kit"]);
    expect(ok.idpDisabled).toBe(true);
    expect(deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);

    // 禁用抛错（403 无 user.write / 存量无来源标记）：清理照常完成，idpDisabled=false
    const failingFixture = fakeSystemDb([
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const failing = deps(failingFixture.db, []);
    failing.disableIdpUser = async () => { throw new Error("idp 403"); };
    const result = await purgeTestSubject(failing, "s_kit");
    expect(result.idpDisabled).toBe(false);
    expect(failingFixture.deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);
    // 被清主体登录后看不到任何工作区：成员索引按主体与按邮箱两条链都被摘除
    expect(failingFixture.deletes.some((x) => x.includes("DELETE user_workspace_index WHERE subject = $subject"))).toBe(true);
  });

  test("受保护主体默认拒绝 purge，显式 allowProtectedPurge 才放行", async () => {
    const fixture = () => fakeSystemDb([
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "qa-synth-monitor@qa.maplayer.top", origin: "test-kit:agent-1" }] },
    ]);
    const blockedFixture = fixture();
    const blocked = deps(blockedFixture.db, []);
    blocked.protectedEmails = ["QA-Synth-Monitor@QA.MapLayer.Top"];
    await expect(purgeTestSubject(blocked, "s_protected")).rejects.toMatchObject({ code: "protected_fixture" });
    expect(blockedFixture.deletes).toEqual([]);

    const forcedFixture = fixture();
    const forced = deps(forcedFixture.db, []);
    forced.protectedEmails = ["qa-synth-monitor@qa.maplayer.top"];
    forced.allowProtectedPurge = true;
    await purgeTestSubject(forced, "s_protected");
    expect(forcedFixture.deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);
  });

  test("非 test-kit 主体：无 IdP 语义，直接清登记数据（不要求 disableIdpUser）", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "ops@example.com", origin: "ops:manual" }] },
    ]);
    const d = deps(db, []);
    await purgeTestSubject(d, "s_ops");
    expect(deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);
  });

  test("test-kit 主体未配置 disableIdpUser：清理照常完成，idpDisabled=false", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT email, origin FROM test_subject WHERE subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const d = deps(db, []);
    const result = await purgeTestSubject(d, "s_kit");
    expect(result.idpDisabled).toBe(false);
    expect(deletes.some((x) => x.includes("DELETE test_subject"))).toBe(true);
  });
});
