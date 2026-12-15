// 入参校验与授权门（不触库）。开通/续跑/对账/清理流程在 service.integration.test.ts 里
// 用真实 SurrealDB 与真实 InviteService 覆盖（RUN_LOCAL_SURREALDB_TEST_SUBJECT_TESTS=1）。
import { describe, expect, test } from "bun:test";
import { TestKitError, TestKitService, type TestKitDeps } from "./service";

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

  test("rules report the enforced limits", () => {
    expect(service({ maxActive: 3 }).rules(AGENT)).toMatchObject({ enabled: true, maxActive: 3, ttlDays: 30, plan: "trial", aiAllowance: 100, origin: "test-kit:agent-arch" });
    expect(service({ emailPattern: undefined }).rules(AGENT).enabled).toBe(false);
  });
});
