// 入参校验与授权门（不触库）。开通/续跑/对账/清理流程在 service.integration.test.ts 里
// 用真实 SurrealDB 与真实 InviteService 覆盖（RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS=1）。
import { describe, expect, test } from "bun:test";
import { provisionTtlHours, TestKitError, TestKitService, type TestKitDeps } from "./service";

import { age, parseExpiryHolds, protectionFingerprint } from "./expiry-plan";
test("七天只用于缺失期限；不改明确的旧期限；缺足证据不是到期", () => {
  const t="2026-01-01T00:00:00Z", ms=Date.parse(t);
  expect(age(undefined,t)).toEqual({at:ms+7*86400000,basis:"legacy_7d"});
  expect(age("2026-01-31T00:00:00Z",t)).toEqual({at:ms+30*86400000,basis:"explicit"});
  expect(age("invalid",t).basis).toBe("unknown");expect(age(null,null).basis).toBe("unknown");
  const base={protectedEmails:[],protectedSubjects:[],protectedSlugs:parseExpiryHolds("qa-alpha,qa-beta")};
  expect(protectionFingerprint(base)).toBe(protectionFingerprint({...base,protectedSlugs:parseExpiryHolds("qa-beta,qa-alpha,qa-alpha")}));
  expect(protectionFingerprint(base)).not.toBe(protectionFingerprint({...base,protectedSlugs:["qa-alpha"]}));
  expect(()=>parseExpiryHolds("invalid@domain.test")).toThrow();
});
test("TTL 默认 48 小时，只接受 1 至 48 的整数", () => {
  expect(provisionTtlHours(undefined)).toBe(48);
  expect(provisionTtlHours(1)).toBe(1);
  for (const value of [0,49,1.5,"2",null,NaN]) expect(()=>provisionTtlHours(value)).toThrow(TestKitError);
});

const AGENT = { subject: "agent-arch", kind: "agent", capabilities: ["test.provision"] };
let touched: string[] = [];

function service(extra: Partial<TestKitDeps> = {}) {
  touched = [];
  const note = (what: string) => async () => { touched.push(what); throw new Error(`unexpected ${what}`); };
  return new TestKitService({
    invites: { provision: note("provision"), get: note("get"), collect: note("collect") } as never,
    members: { addMember: note("addMember") } as never,
    getSystemDb: note("db") as never,
    idpFindUser: note("idp") as never,
    reaperDeps: note("reaper") as never,
    emailPattern: "kit[+][a-z0-9-]+@example[.]com",
    ...extra,
  });
}

async function code(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { if (error instanceof TestKitError) return error.code; throw error; }
  throw new Error("expected rejection");
}

const args = (over: Record<string, unknown> = {}) => ({ email: "kit+b@example.com", displayName: "B", workspaceSlug: "kit-b", ...over });

describe("test kit gates", () => {
  test("every tool requires test.provision in the effective capabilities", async () => {
    const none = { ...AGENT, capabilities: ["test.manage"] };
    const kit = service();
    expect(() => kit.rules(none)).toThrow(TestKitError);
    expect(await code(kit.provision(none, args()))).toBe("forbidden");
    expect(await code(kit.status(none, { email: "x" }))).toBe("forbidden");
    expect(await code(kit.list(none))).toBe("forbidden");
    expect(await code(kit.inspect(none, { subject: "s" }))).toBe("forbidden");
    expect(await code(kit.reissueLogin(none, { subject: "s" }))).toBe("forbidden");
    expect(await code(kit.addMember(none, { workspaceSlug: "a", email: "x" }))).toBe("forbidden");
    expect(await code(kit.purge(none, { subject: "s", confirm: "purge s" }))).toBe("forbidden");
    expect(touched).toEqual([]);
  });

  test("emails must fully match the pattern; no pattern means disabled; nothing is touched", async () => {
    expect(await code(service().provision(AGENT, args({ email: "someone@evil.example.com" })))).toBe("email_not_allowed");
    expect(await code(service().provision(AGENT, args({ email: "kit+x@example.com.evil.com" })))).toBe("email_not_allowed");
    expect(await code(service({ emailPattern: undefined }).provision(AGENT, args()))).toBe("disabled");
    expect(await code(service({ emailPattern: "(" }).provision(AGENT, args()))).toBe("disabled");
    expect(touched).toEqual([]);
  });

  test("purge requires the exact confirm phrase before touching anything", async () => {
    expect(await code(service().purge(AGENT, { subject: "sub-b" }))).toBe("confirmation_required");
    expect(await code(service().purge(AGENT, { subject: "sub-b", confirm: "purge sub-c" }))).toBe("confirmation_required");
    expect(touched).toEqual([]);
  });

  test("protected fixture purge is refused before any cleanup dependency is touched", async () => {
    const db = {
      async query(sql: string) {
        if (sql.includes("FROM ops_invitation")) return [[]];
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{
            id: "test_subject:sub-protected",
            subject: "sub-protected",
            email: "qa-synth-monitor@qa.maplayer.top",
            expires_at: "2027-01-01T00:00:00Z",
            origin: "test-kit:agent-arch",
          }]];
        }
        return [[]];
      },
    };
    const kit = service({
      getSystemDb: async () => db,
      protectedEmails: ["QA-Synth-Monitor@QA.MapLayer.Top"],
    });
    expect(await code(kit.purge(AGENT, { subject: "sub-protected", confirm: "purge sub-protected" }))).toBe("protected_fixture");
    expect(touched).toEqual([]);
  });


  test("preserveIdpUser is rejected for qa.maplayer.top subjects before cleanup dependencies", async () => {
    const db = {
      async query(sql: string) {
        if (sql.includes("FROM ops_invitation")) return [[]];
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{
            subject: "sub-qa",
            email: "qa-test@qa.maplayer.top",
            expires_at: "2027-01-01T00:00:00Z",
            origin: "test-kit:agent-arch",
          }]];
        }
        return [[]];
      },
    };
    const kit = service({ getSystemDb: async () => db });
    expect(await code(kit.purge(AGENT, { subject: "sub-qa", confirm: "purge sub-qa", preserveIdpUser: true }))).toBe("preserve_idp_not_allowed");
    expect(touched).toEqual([]);
  });

  test("native-chat-test controlled purge rejects unregistered, other origins and unexpired rows before dependencies", async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    const rowsBySubject: Record<string, Record<string, unknown>[]> = {
      "sub-missing": [],
      "sub-ops": [{ subject: "sub-ops", email: "ops@example.com", expires_at: past, origin: "ops" }],
      "sub-fresh": [{ subject: "sub-fresh", email: "native@example.com", expires_at: future, origin: "native-chat-test" }],
    };
    const db = {
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("FROM test_subject WHERE subject")) return [rowsBySubject[String(params?.subject)] ?? []];
        return [[]];
      },
    };
    const kit = service({ getSystemDb: async () => db });
    expect(await code(kit.purgeNativeChatTest(AGENT, { subject: "sub-missing", confirm: "purge sub-missing" }))).toBe("not_registered");
    expect(await code(kit.purgeNativeChatTest(AGENT, { subject: "sub-ops", confirm: "purge sub-ops" }))).toBe("origin_not_allowed");
    expect(await code(kit.purgeNativeChatTest(AGENT, { subject: "sub-fresh", confirm: "purge sub-fresh" }))).toBe("subject_not_expired");
    expect(touched).toEqual([]);
  });

  test("new copy-invite email is adopted as the agent's test subject only when the invite created the IdP user", async () => {
    const inserts: Array<Record<string, unknown> | undefined> = [];
    let memberInput: Record<string, unknown> | undefined;
    const future = new Date(Date.now() + 86400000).toISOString();
    const db = {
      async query(sql: string, params?: Record<string, unknown>) {
        if (sql.includes("FROM workspace WHERE slug")) {
          return [[{ id: "workspace:a", owner_subject: "sub-owner", test_expires_at: future }]];
        }
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{ id: "test_subject:owner", subject: "sub-owner", email: "kit+owner@example.com", expires_at: future, origin: "test-kit:agent-arch" }]];
        }
        if (sql.includes("FROM test_subject WHERE origin") && sql.includes("email != NONE")) return [[]];
        if (sql.includes("FROM test_subject WHERE origin")) return [[]];
        if (sql.includes("FROM user_workspace_index")) return [[]];
        if (sql.includes("FROM ops_invitation")) return [[]];
        if (sql.startsWith("INSERT INTO test_subject")) {
          inserts.push(params);
          return [[]];
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const kit = service({
      getSystemDb: async () => db,
      idpFindUser: async () => null,
      members: {
        async addMember(input: Record<string, unknown>) {
          memberInput = input;
          return { kind: "added", activationUrl: "https://idp.example/activate?token=fixture", accountState: "new", idpUserId: "sub-invitee" };
        },
      } as never,
    });

    const result = await kit.addMember(AGENT, { workspaceSlug: "kit-a", email: "kit+invitee@example.com" });

    expect(result).toMatchObject({ added: true, subject: "sub-invitee" });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ subject: "sub-invitee", email: "kit+invitee@example.com", origin: "test-kit:agent-arch" });
    expect(memberInput?.idpCancellationToken).toMatch(/^[0-9a-f-]{36}$/u);
  });

  test("an existing unrelated IdP account is not adopted or invited as test material", async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const db = {
      async query(sql: string) {
        if (sql.includes("FROM workspace WHERE slug")) {
          return [[{ id: "workspace:a", owner_subject: "sub-owner", test_expires_at: future }]];
        }
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{ id: "test_subject:owner", subject: "sub-owner", email: "kit+owner@example.com", expires_at: future, origin: "test-kit:agent-arch" }]];
        }
        if (sql.includes("FROM test_subject WHERE origin") && sql.includes("email != NONE")) return [[]];
        if (sql.includes("FROM test_subject WHERE origin")) return [[]];
        if (sql.includes("FROM user_workspace_index")) return [[]];
        if (sql.includes("FROM ops_invitation")) return [[]];
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    let writes = 0;
    const kit = service({
      getSystemDb: async () => db,
      idpFindUser: async () => ({ id: "foreign-user" }),
      members: { async addMember() { writes++; return { kind: "added" }; } } as never,
    });

    expect(await code(kit.addMember(AGENT, { workspaceSlug: "kit-a", email: "kit+existing@example.com" }))).toBe("email_in_use");
    expect(writes).toBe(0);
  });

  test("inspect returns masked metadata and table counts without business rows", async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const systemDb = {
      async query(sql: string) {
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{ id: "test_subject:sub", subject: "sub", email: "kit+secret@example.com", expires_at: future, origin: "test-kit:agent-arch", purge_in_progress: true, purge_step: "workspace_purge", purge_error: "db_error" }]];
        }
        if (sql.includes("FROM workspace WHERE owner_subject")) {
          return [[{ id: "workspace:w1", slug: "kit-ws", name: "Kit WS", db_name: "ws_kit", status: "active", test_expires_at: future }]];
        }
        if (sql.includes("count() AS n FROM user_workspace_index")) return [[{ n: 1 }]];
        if (sql.includes("FROM user_workspace_index WHERE subject")) return [[{ slug: "kit-ws", role: "admin" }]];
        if (sql.includes("FROM billing_account_member WHERE subject")) return [[{ billing_account: "billing_account:personal", role: "owner", status: "active" }]];
        if (sql.includes("FROM billing_account WHERE account_key")) return [[{ id: "billing_account:personal" }]];
        if (sql.includes("FROM billing_account WHERE id")) return [[{ account_key: "personal:sub", kind: "personal", status: "active" }]];
        if (sql.includes("count() AS n FROM billing_account_member")) return [[{ n: 1 }]];
        if (sql.includes("count() AS n FROM quota_subscription")) return [[{ n: 1 }]];
        if (sql.includes("count() AS n FROM billing_transaction")) return [[{ n: 2 }]];
        if (sql.includes("count() AS n FROM billing_subscription")) return [[{ n: 3 }]];
        if (sql.includes("count() AS n FROM paddle_checkout_claim")) return [[{ n: 4 }]];
        return [[]];
      },
    };
    const workspaceDb = {
      async query(sql: string) {
        if (sql.includes("INFO FOR DB")) return [{ user: {}, item: {}, empty_table: {} }];
        if (sql.includes("FROM `user` GROUP ALL")) return [[{ n: 2 }]];
        if (sql.includes("FROM `item` GROUP ALL")) return [[{ n: 3 }]];
        return [[{ n: 0 }]];
      },
    };
    const kit = service({
      getSystemDb: async () => systemDb,
      reaperDeps: async () => ({ systemDb, dropDatabase: async () => {}, workspaceDb: async () => workspaceDb }),
    });
    const result = await kit.inspect(AGENT, { subject: "sub" }) as Record<string, unknown>;
    expect(result).toMatchObject({
      subject: "sub",
      emailMasked: "ki…@example.com",
      purgeInProgress: true,
      purgeStep: "workspace_purge",
      purgeError: "db_error",
      memberships: [{ slug: "kit-ws", role: "admin" }],
    });
    expect(result.workspaces).toMatchObject([{ slug: "kit-ws", memberCount: 1, totalRows: 5, nonemptyTables: [{ table: "item", rows: 3 }, { table: "user", rows: 2 }] }]);
    expect(result.billingAccounts).toMatchObject([{ accountKey: "personal:sub", kind: "personal", status: "active", memberRole: "owner", memberCount: 1, subscriptionCount: 1, billingTransactionCount: 2, billingSubscriptionCount: 3, paddleCheckoutClaimCount: 4 }]);
    expect(JSON.stringify(result)).not.toContain("kit+secret@example.com");
    expect(JSON.stringify(result)).not.toContain("body");
  });

  test("inspect refuses a subject owned by another agent before workspace access", async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    const systemDb = {
      async query(sql: string) {
        if (sql.includes("FROM test_subject WHERE subject")) {
          return [[{ subject: "foreign", email: "kit+foreign@example.com", expires_at: future, origin: "test-kit:other-agent" }]];
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    let workspaceAccess = 0;
    const kit = service({
      getSystemDb: async () => systemDb,
      reaperDeps: async () => ({
        systemDb,
        dropDatabase: async () => {},
        workspaceDb: async () => { workspaceAccess += 1; throw new Error("must not open workspace"); },
      }),
    });
    expect(await code(kit.inspect(AGENT, { subject: "foreign" }))).toBe("not_owned");
    expect(workspaceAccess).toBe(0);
  });

  test("rules report the enforced limits", () => {
    expect(service({ maxActive: 3 }).rules(AGENT)).toMatchObject({ enabled: true, maxActive: 3, ttlDays: 2, defaultTtlHours: 48, plan: "trial", aiAllowance: 100, origin: "test-kit:agent-arch" });
    expect(service({ emailPattern: undefined }).rules(AGENT).enabled).toBe(false);
  });
});

describe("test-kit login reissue boundary", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  const expires = "2026-12-20T12:03:00.000Z";
  const email = "qa-reissue-fixture@qa.maplayer.top";
  const subject = "test-fixture-subject";
  const input = { subject, loginChallenge: "synthetic_challenge_fixture" };
  function harness(over: {
    fixture?: Record<string, unknown>;
    invitation?: Record<string, unknown>;
    protectedEmails?: readonly string[];
    protectedSubjects?: readonly string[];
    protectedSlugs?: readonly string[];
    workspace?: string;
    purgeOnRecheck?: boolean;
    unknownIssue?: boolean;
  } = {}) {
    let reads = 0;
    let sent: Record<string, unknown> | undefined;
    let issued = 0;
    const kit = service({
      now: () => now,
      emailPattern: "qa-[a-z0-9-]+@qa[.]maplayer[.]top",
      protectedEmails: over.protectedEmails,
      protectedSubjects: over.protectedSubjects,
      protectedSlugs: over.protectedSlugs,
      idpFindUser: async () => ({ id: subject, status: "active" }),
      idpLoginChallengeActive: async () => true,
      getSystemDb: async () => ({
        async query(sql: string, bindings?: Record<string, unknown>): Promise<unknown> {
          if (sql.includes("UPSERT $ticket")) {
            issued += 1;
            sent = bindings;
            if (over.unknownIssue) throw new Error("unconfirmed");
            return [[]];
          }
          if (sql.includes("SELECT VALUE issue_id")) return [[]];
          if (sql.includes("FROM test_subject")) {
            reads += 1;
            return [[{
              subject, email, origin: "test-kit:agent-arch", expires_at: expires,
              ...(over.purgeOnRecheck && reads === 2 ? { purge_in_progress: true } : {}),
              ...over.fixture,
            }]];
          }
          if (sql.includes("FROM ops_invitation")) {
            return [[{
              operator_subject: AGENT.subject, idp_user_id: subject, email,
              status: "completed", test_kit_managed: true, ...over.invitation,
            }]];
          }
          if (sql.includes("FROM workspace") || sql.includes("FROM user_workspace_index")) {
            return [over.workspace ? [{ slug: over.workspace }] : []];
          }
          throw new Error("unexpected query");
        },
      }),
    });
    return { kit, issued: () => issued, sent: () => sent };
  }
  test("only the owned current fixture goes to the issuer with its real expiry", async () => {
    const h = harness();
    const result = await h.kit.reissueLogin(AGENT, input);
    expect(result.expiresAt).toBe(expires);
    expect(h.issued()).toBe(1);
    expect(h.sent()?.subject === subject && h.sent()?.agent === AGENT.subject).toBe(true);
    expect(typeof h.sent()?.tokenHash === "string" && typeof h.sent()?.challengeHash === "string").toBe(true);
    expect(Object.hasOwn(h.sent() ?? {}, "token")).toBe(false);
  });
  test("different creator, ordinary user, expired, purging, and mismatched provenance never reach the issuer", async () => {
    for (const options of [
      { fixture: { origin: "test-kit:other-agent" } },
      { fixture: { origin: null } },
      { fixture: { email: "fixture@example.com" } },
      { fixture: { expires_at: now.toISOString() } },
      { fixture: { purge_in_progress: true } },
      { invitation: { idp_user_id: "another-subject" } },
      { invitation: { test_kit_managed: false } },
      { invitation: { status: "failed" } },
      { invitation: { test_kit_purged_at: now.toISOString() } },
      { purgeOnRecheck: true },
    ]) {
      const h = harness(options);
      expect(await code(h.kit.reissueLogin(AGENT, input))).toBe("not_eligible");
      expect(h.issued()).toBe(0);
    }
  });
  test("protected email, subject and slug are each refused", async () => {
    for (const options of [
      { protectedEmails: [email] },
      { protectedSubjects: [subject] },
      { protectedSlugs: ["qa-held"], workspace: "qa-held" },
    ]) {
      const h = harness(options);
      expect(await code(h.kit.reissueLogin(AGENT, input))).toBe("not_eligible");
      expect(h.issued()).toBe(0);
    }
  });
  test("unknown issuance outcome is not blindly retried", async () => {
    const h = harness({ unknownIssue: true });
    expect(await code(h.kit.reissueLogin(AGENT, input))).toBe("login_link_unavailable");
    expect(h.issued()).toBe(1);
  });
});
