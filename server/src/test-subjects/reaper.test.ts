// 测试主体到期扫描（纯告警版）与手动 purge 原语的单测。
// 老板终裁（2026-12-11）：自动 TTL 不做任何破坏性动作——reaper 只扫到期清单发一条
// ops_alert。破坏性动作只存在于手动 test_kit_purge 路径（purgeTestSubject/purgeTestWorkspace）。

import { describe, expect, test } from "bun:test";
import type { Queryable } from "./store";
import { createIdpDisableUser, IdpAdminError } from "../invitations/idp-admin-client";
import { bestEffortDisableIdpUser, markTestSubjectPurgeFailure, markTestSubjectPurgeStep, purgeFailureReason, purgeTestSubject, runFailedTestKitInvitationReaper, runTestSubjectReaper, type TestSubjectReaperDeps } from "./reaper";

const CATALOG_TABLES = [{ name: "workspace" }];

function fakeSystemDb(rules: Array<{ sql: string; rows: unknown[] }>) {
  const queries: string[] = [];
  const deletes: string[] = [];
  const db: Queryable = {
    async query(sql: string, _params: Record<string, unknown> = {}) {
      queries.push(sql);
      if (sql.trimStart().startsWith("DELETE") || sql.includes("DELETE $rid")) deletes.push(sql);
      if(sql.includes("UPDATE $rid SET purge_attempt_until")) return [[{id:"test_subject:fixture"}]];
      if(sql.startsWith("RETURN (INFO FOR NS)") || sql.startsWith("RETURN array::len((SELECT id FROM user_workspace_index")) return [true];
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
      { sql: "FROM test_subject WHERE expires_at", rows: [{ subject: "12345678-rest", purge_in_progress: true, purge_step: "workspace_purge", purge_error: "db_error" }] },
      { sql: "FROM test_subject WHERE purge_in_progress = true", rows: [{ subject: "abcdefgh-stuck", purge_step: "subject_purge", purge_error: "Error" }] },
    ]);
    const d = deps(db, dropped);
    d.alert = async (a) => { alerts.push({ key: a.key, title: a.title }); };
    d.disableIdpUser = async (u) => { disabled.push(u); };
    const result = await runTestSubjectReaper(d);
    expect(result).toEqual({ expiredWorkspaces: 1, expiredSubjects: 1 });
    expect(alerts.length).toBe(1);
    expect(alerts[0].key).toBe("test-subject-ttl-expired");
    expect(alerts[0].title).toContain("卡 purge 1");
    expect(alerts[0].title).toContain("12345678 purge卡于workspace_purge:db_error");
    expect(alerts[0].title).toContain("abcdefgh purge卡于subject_purge:Error");
    expect(alerts[0].title).toContain("expired-ws owner:s1");
    expect(alerts[0].title).not.toContain("@");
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

describe("purge 进度定位", () => {
  test("步骤推进清空错误，失败只落稳定错误码且不落错误正文/邮箱", async () => {
    const writes: Array<{ sql: string; params: Record<string, unknown> }> = [];
    const db: Queryable = {
      async query(sql: string, params: Record<string, unknown> = {}) {
        writes.push({ sql, params });
        return [[]];
      },
    };
    await markTestSubjectPurgeStep(db, "s1", "workspace_purge");
    const failure = new Error("secret user someone@example.com failed");
    (failure as Error & { code?: string }).code = "db_error";
    await markTestSubjectPurgeFailure(db, "s1", "workspace_purge", failure);
    expect(writes[0]!.params).toMatchObject({ subject: "s1", step: "workspace_purge" });
    expect(writes[0]!.sql).toContain("purge_error = NONE");
    expect(writes[1]!.params).toMatchObject({ subject: "s1", step: "workspace_purge", reason: "db_error" });
    expect(JSON.stringify(writes)).not.toContain("someone@example.com");
    expect(purgeFailureReason(new Error("x@example.com"))).toBe("Error");
  });
});

describe("IdP disable receipt", () => {
  test("unknown failures remain unconfirmed; configuration and explicit policy rejection are distinct", async () => {
    const failures = [
      new Error("synthetic sensitive-looking text and a 403-like string"),
      new IdpAdminError("idp-admin-disable-precheck-failed", "synthetic private detail", 403),
      new IdpAdminError("idp-admin-disable-failed", "synthetic private detail", 404),
      new DOMException("synthetic private detail", "TimeoutError"),
    ];
    for (const error of failures) {
      let calls = 0;
      const result = await bestEffortDisableIdpUser({
        disableIdpUser: async () => { calls++; throw error; }, log: () => {},
      }, "synthetic-subject");
      expect(result).toEqual({idpDisabled:false,idpDisableReason:"upstream_unconfirmed"});
      expect(calls).toBe(1);
    }
    const unavailable = createIdpDisableUser(async () => null);
    expect(await bestEffortDisableIdpUser({disableIdpUser:unavailable,log:()=>{}}, "synthetic-subject"))
      .toEqual({idpDisabled:false,idpDisableReason:"disable_not_configured"});
  });
});

describe("purgeTestSubject（手动 purge 原语）", () => {
  test("test-kit 主体：purge 清数据后尽力禁用 IdP；禁用失败（无 user.write）不阻塞清理", async () => {
    const calls: string[] = [];
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const d = deps(db, []);
    d.disableIdpUser = async (userId) => { calls.push(`disable:${userId}`); };
    const ok = await purgeTestSubject(d, "s_kit");
    expect(calls).toEqual(["disable:s_kit"]);
    expect(ok.idpDisabled).toBe(true);
    expect(ok).not.toHaveProperty("idpDisableReason");
    expect(deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);

    // 禁用抛错（403 无 user.write / 存量无来源标记）：清理照常完成，idpDisabled=false
    const failingFixture = fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const failing = deps(failingFixture.db, []);
    failing.disableIdpUser = async () => { throw new IdpAdminError("idp-admin-disable-failed", "synthetic rejection detail", 403); };
    const result = await purgeTestSubject(failing, "s_kit");
    expect(result).toMatchObject({idpDisabled:false,idpDisableReason:"policy_rejected"});
    expect(JSON.stringify(result)).not.toContain("synthetic rejection detail");
    expect(failingFixture.deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);
    // 被清主体登录后看不到任何工作区：成员索引按主体与按邮箱两条链都被摘除
    expect(failingFixture.deletes.some((x) => x.includes("DELETE user_workspace_index WHERE subject=$subject"))).toBe(true);
  });

  test("preserved or unreadable preserve status never calls IdP disable, with distinct reasons", async () => {
    const fixture = () => fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    for (const known of [true, false]) {
      const base = fixture();
      const db: Queryable = {
        async query(sql, params) {
          if (sql.includes("SELECT id FROM test_subject_purge_audit")) {
            if (known) return [[{id:"test_subject_purge_audit:synthetic"}]];
            throw new Error("synthetic unavailable");
          }
          return base.db.query(sql,params);
        },
      };
      const d = deps(db, []);
      let disableCalls = 0;
      d.disableIdpUser = async () => { disableCalls++; };
      const result = await purgeTestSubject(d, "s_kit");
      expect(result).toMatchObject({idpDisabled:false,idpDisableReason:known?"preserved":"preserve_status_unavailable"});
      expect(disableCalls).toBe(0);
      expect(base.deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);
    }
  });

  test("受保护主体默认拒绝 purge，显式 allowProtectedPurge 才放行", async () => {
    const fixture = () => fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "qa-synth-monitor@qa.maplayer.top", origin: "test-kit:agent-1" }] },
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
    expect(forcedFixture.deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);
  });

  test("非 test-kit 主体：无 IdP 语义，直接清登记数据（不要求 disableIdpUser）", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "ops@example.com", origin: "ops:manual" }] },
    ]);
    const d = deps(db, []);
    expect(await purgeTestSubject(d, "s_ops")).toMatchObject({idpDisabled:false,idpDisableReason:"not_test_kit_subject"});
    expect(deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);
  });

  test("test-kit 主体未配置 disableIdpUser：清理照常完成，idpDisabled=false", async () => {
    const { db, deletes } = fakeSystemDb([
      { sql: "SELECT id, email, origin, expiry_claim, purge_in_progress, purge_manifest, purge_member_manifest FROM test_subject", rows: [{ email: "t@example.com", origin: "test-kit:agent-1" }] },
    ]);
    const d = deps(db, []);
    const result = await purgeTestSubject(d, "s_kit");
    expect(result).toMatchObject({idpDisabled:false,idpDisableReason:"disable_not_configured"});
    expect(deletes.some((x) => x.includes("DELETE $rid"))).toBe(true);
  });
});

// ---- purgeTestWorkspace 外成员栅栏：NONE-subject 残留行判定（Emmy 审计缺口 2026-12-15）----
import { purgeTestWorkspace } from "./reaper";

describe("purgeTestWorkspace 外成员栅栏", () => {
  const WS = { id: "workspace:ws1", slug: "qa-x", db_name: "ws_x", owner_subject: "sub-owner", test_origin: "test-kit:agent", test_expires_at: new Date("2099-01-01T00:00:00Z"), status: "active" };

  function wsDeps(memberRows: unknown[], extra: Partial<TestSubjectReaperDeps> = {}) {
    const dropped: string[] = [];
    const { db } = fakeSystemDb([
      { sql: "FROM user_workspace_index", rows: memberRows },
      { sql: "FROM test_subject WHERE subject=$subject", rows: [{id:"test_subject:owner",origin:"test-kit:agent"}] },
      { sql: "FROM test_subject", rows: [{ subject:"sub-owner", email:"owner@qa.maplayer.top", origin:"test-kit:agent" },{ subject: "sub-test", email: "t@qa.maplayer.top", origin: "test-kit:agent" }] },
      { sql: "FROM workspace WHERE id", rows: [WS] },
      { sql: "FROM workspace WHERE owner_subject", rows: [WS] },
    ]);
    return { deps: { ...deps(db, dropped), ...extra }, dropped };
  }

  const noneRow = (email: string) => ({ email }); // subject 缺省即 NONE

  test("NONE 行邮箱在 IdP 不存在：视为可清理残留，库被删除", async () => {
    const { deps: d, dropped } = wsDeps([noneRow("ghost@qa.maplayer.top")], {
      findIdpUserByEmail: async () => null,
    });
    expect(await purgeTestWorkspace(d, WS.id)).toBe("purged");
    expect(dropped).toEqual(["ws_x"]);
  });

  test("NONE 行邮箱在 IdP 存在该用户：仍算外部成员，跳过", async () => {
    const { deps: d, dropped } = wsDeps([noneRow("real@qa.maplayer.top")], {
      findIdpUserByEmail: async () => ({ id: "u1" }),
    });
    expect(await purgeTestWorkspace(d, WS.id)).toBe("skipped");
    expect(dropped).toEqual([]);
  });

  test("NONE 行 IdP 查询出错：保守按外部成员，跳过", async () => {
    const { deps: d, dropped } = wsDeps([noneRow("ghost@qa.maplayer.top")], {
      findIdpUserByEmail: async () => { throw new Error("idp down"); },
    });
    expect(await purgeTestWorkspace(d, WS.id)).toBe("skipped");
    expect(dropped).toEqual([]);
  });

  test("NONE 行未配置 IdP 查询：保守按外部成员，跳过", async () => {
    const { deps: d, dropped } = wsDeps([noneRow("ghost@qa.maplayer.top")]);
    expect(await purgeTestWorkspace(d, WS.id)).toBe("skipped");
    expect(dropped).toEqual([]);
  });

  test("NONE 行邮箱属于测试物料账号：测试成员，无需 IdP 查询即清理", async () => {
    const { deps: d, dropped } = wsDeps([noneRow("t@qa.maplayer.top")]);
    expect(await purgeTestWorkspace(d, WS.id)).toBe("purged");
    expect(dropped).toEqual(["ws_x"]);
  });

  test("有 subject 的真外部成员：仍然跳过（回归）", async () => {
    const { deps: d, dropped } = wsDeps([{ subject: "sub-outsider" }], {
      findIdpUserByEmail: async () => null,
    });
    expect(await purgeTestWorkspace(d, WS.id)).toBe("skipped");
    expect(dropped).toEqual([]);
  });

  test("subject 属于测试主体：正常清理（回归）", async () => {
    const { deps: d, dropped } = wsDeps([{ subject: "sub-test" }]);
    expect(await purgeTestWorkspace(d, WS.id)).toBe("purged");
    expect(dropped).toEqual(["ws_x"]);
  });
});
