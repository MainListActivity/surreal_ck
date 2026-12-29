import { describe, expect, test } from "bun:test";
import { RecordId, StringRecordId } from "surrealdb";
import { createMemberManager, type MemberManagerSessionFactory } from "./member-manager";

type QueryCall = { sql: string; params?: Record<string, unknown>; database: string };

type FakeDbState = {
  queries: QueryCall[];
  requestedSessions: string[];
  // _system.workspace rows keyed by slug
  workspaces: Map<string, { id: string | RecordId | StringRecordId; dbName: string; status: string }>;
  // workspace db `user` rows: keyed by dbName, each a list of users
  workspaceUsers: Map<string, Array<{ id: string; subject: string | null; email: string; is_admin: boolean; kind: string; disabled_at: string | null }>>;
  indexRows: Array<{ email: string; subject: string | null; idpUserId: string | null }>;
};

function createFakeDbState(): FakeDbState {
  return {
    queries: [],
    requestedSessions: [],
    workspaces: new Map(),
    workspaceUsers: new Map(),
    indexRows: [],
  };
}

class FakeDb {
  constructor(
    readonly database: string,
    private readonly state: FakeDbState,
  ) {}

  async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
    this.state.queries.push({ sql, params, database: this.database });
    const normalized = sql.trim().replace(/\s+/g, " ");

    if (normalized.startsWith("LET $target =") && normalized.includes("RETURN $result")) {
      return [{ kind: "added" }];
    }
    if (normalized.startsWith("BEGIN TRANSACTION") && normalized.includes("$expectedSubject")) {
      const users = this.state.workspaceUsers.get(params?.dbName as string) ?? [];
      const target = users.find((user) => recordIdMatches(user.id, params?.userRecord));
      if (!target) return [{ kind: "member-not-found", reduced: false }];
      const active = !target.disabled_at;
      const removal = params?.remove === true;
      const reduced = !!target.subject && active && (removal || (target.is_admin && params?.isAdmin === false));
      if (active) {
        if (removal) target.disabled_at = "2026-05-23T00:00:00Z";
        else target.is_admin = params?.isAdmin === true;
      }
      return [{ kind: removal ? "removed" : "updated", reduced }];
    }
    if (normalized.startsWith("BEGIN TRANSACTION") && normalized.includes("member_admission_revision")) {
      return [{ kind: "added" }];
    }
    // _system: resolve workspace by slug
    if (this.database === "_system" && normalized.includes("FROM workspace WHERE slug")) {
      const ws = this.state.workspaces.get(params?.slug as string);
      return [ws ? [{ id: ws.id, db_name: ws.dbName, status: ws.status }] : []];
    }

    // workspace db: caller admin check / roster read
    if (normalized.includes("FROM user WHERE") && normalized.includes("kind = 'human'")) {
      const users = this.state.workspaceUsers.get(this.database) ?? [];
      if (normalized.includes("subject = $callerSubject")) {
        return [users.filter((u) => u.subject === params?.callerSubject)];
      }
      if (normalized.includes("email = $email")) {
        return [users.filter((u) => u.email === params?.email)];
      }
      return [users];
    }

    // workspace db: read a single member by record id (PATCH/DELETE 定位目标)
    if (normalized.startsWith("SELECT") && normalized.includes("FROM $userRecord")) {
      const users = this.state.workspaceUsers.get(this.database) ?? [];
      const target = users.find((u) => recordIdMatches(u.id, params?.userRecord));
      return [target ? [{ id: target.id, subject: target.subject, email: target.email, kind: target.kind, is_admin: target.is_admin, disabled_at: target.disabled_at }] : []];
    }

    // workspace db: update a member's is_admin by record id
    if (normalized.startsWith("UPDATE $userRecord") && normalized.includes("is_admin")) {
      const users = this.state.workspaceUsers.get(this.database) ?? [];
      const target = users.find((u) => recordIdMatches(u.id, params?.userRecord));
      if (target) target.is_admin = params?.isAdmin === true;
      return [[]];
    }

    // workspace db: soft-remove a member by record id (write disabled_at, never DELETE)
    if (normalized.startsWith("UPDATE $userRecord") && normalized.includes("disabled_at")) {
      const users = this.state.workspaceUsers.get(this.database) ?? [];
      const target = users.find((u) => recordIdMatches(u.id, params?.userRecord));
      if (target) target.disabled_at = "2026-05-23T00:00:00Z";
      return [[]];
    }

    if (this.database === "_system" && normalized.startsWith("SELECT subject, idp_user_id FROM user_workspace_index")) {
      const row = this.state.indexRows.find((entry) => entry.email === params?.email);
      return [row ? [{ subject: row.subject, idp_user_id: row.idpUserId }] : []];
    }

    // _system: update index role by workspace + email
    if (this.database === "_system" && normalized.startsWith("UPDATE user_workspace_index") && normalized.includes("role")) {
      return [[]];
    }

    // _system: soft-remove index row by workspace + email
    if (this.database === "_system" && normalized.startsWith("UPDATE user_workspace_index") && normalized.includes("disabled_at")) {
      return [[]];
    }

    return [[]];
  }
}

function recordIdMatches(storedId: string, recordParam: unknown): boolean {
  if (recordParam === undefined || recordParam === null) return false;
  if (recordParam instanceof RecordId || recordParam instanceof StringRecordId) {
    return storedId === recordParam.toString();
  }
  return false;
}

function fakeSessionFactory(state: FakeDbState): MemberManagerSessionFactory {
  return async (database) => {
    state.requestedSessions.push(database);
    return new FakeDb(database, state);
  };
}

describe("MemberManager.addMember", () => {
  test("admin pre-creates a human member: writes ws db user and _system active index row", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.addMember({
      callerSubject: "admin-sub",
      slug: "acme",
      email: "newbie@example.test",
      displayName: "New Bie",
      isAdmin: false,
    });

    expect(result).toEqual({ kind: "added" });

    const userInsert = state.queries.find(
      (q) => q.database === "_system" && q.sql.includes("INSERT INTO user {") && q.params?.email === "newbie@example.test",
    );
    expect(userInsert).toBeDefined();
    expect(userInsert?.params?.isAdmin).toBe(false);

    const indexInsert = state.queries.find(
      (q) => q.database === "_system" && q.sql.includes("INSERT INTO user_workspace_index") && q.params?.email === "newbie@example.test",
    );
    expect(indexInsert).toBeDefined();
    expect(indexInsert).toBe(userInsert);
    expect(indexInsert?.sql).toContain("USE DB $dbName");
    expect(indexInsert?.sql).toContain("COMMIT TRANSACTION");
    expect(indexInsert?.params?.role).toBe("participant");
    // workspace 字段是 record<workspace>，必须用 SurrealDB RecordId 值对象而非裸字符串。
    expect(indexInsert?.params?.workspace).toBeInstanceOf(StringRecordId);
    expect((indexInsert?.params?.workspace as StringRecordId).toString()).toBe("workspace:acme");
    expect(indexInsert?.params?.dbName).toBe("ws_acme");
  });

  test("reinvite without displayName keeps the existing display name out of the duplicate update", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    await manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "member@example.test", isAdmin: false });

    const write = state.queries.find((q) => q.sql.includes("INSERT INTO user {") && q.params?.email === "member@example.test");
    expect(write?.params?.displayName).toBe("member@example.test");
    expect(write?.sql).toContain("INSERT INTO user { email: $email, display_name: $displayName");
    expect(write?.sql).toContain("ON DUPLICATE KEY UPDATE is_admin = $isAdmin");
    expect(write?.sql).not.toContain("ON DUPLICATE KEY UPDATE display_name = $displayName");
  });

  test("reinvite with explicit displayName still updates the existing display name", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    await manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "member@example.test", displayName: " 新名字 ", isAdmin: false });

    const write = state.queries.find((q) => q.sql.includes("INSERT INTO user {") && q.params?.email === "member@example.test");
    expect(write?.params?.displayName).toBe("新名字");
    expect(write?.sql).toContain("ON DUPLICATE KEY UPDATE display_name = $displayName, is_admin = $isAdmin");
  });

  test("uses SurrealDB value helpers when _system returns a RecordId object", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: new RecordId("workspace", "acme"), dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.addMember({
      callerSubject: "admin-sub",
      slug: "acme",
      email: "newbie@example.test",
      isAdmin: false,
    });

    expect(result).toEqual({ kind: "added" });

    const indexInsert = state.queries.find(
      (q) => q.database === "_system" && q.sql.includes("INSERT INTO user_workspace_index") && q.params?.email === "newbie@example.test",
    );
    expect(indexInsert?.params?.workspace).toBeInstanceOf(StringRecordId);
    expect((indexInsert?.params?.workspace as StringRecordId).toString()).toBe("workspace:acme");
  });

  test("returns forbidden and writes nothing when the caller is not a workspace admin", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:member", subject: "member-sub", email: "member@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.addMember({
      callerSubject: "member-sub",
      slug: "acme",
      email: "newbie@example.test",
      isAdmin: false,
    });

    expect(result).toEqual({ kind: "forbidden" });
    expect(state.queries.find((q) => q.sql.includes("INSERT INTO user"))).toBeUndefined();
    expect(state.queries.find((q) => q.sql.includes("user_workspace_index"))).toBeUndefined();
  });

  test("returns workspace-not-found and writes nothing when the slug has no active workspace", async () => {
    const state = createFakeDbState();

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.addMember({
      callerSubject: "admin-sub",
      slug: "ghost",
      email: "newbie@example.test",
      isAdmin: false,
    });

    expect(result).toEqual({ kind: "workspace-not-found" });
    expect(state.queries.find((q) => q.sql.includes("INSERT INTO user"))).toBeUndefined();
    expect(state.queries.find((q) => q.sql.includes("user_workspace_index"))).toBeUndefined();
  });
  test("provisions a new IdP user and returns the one-time activation link without logging it", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    const activationUrl = "https://idp.example.test/t/ck/activate-account?token=fixture-token";
    let ensured = 0;
    let ensureInput: unknown;
    const manager = createMemberManager({
      getDbSession: fakeSessionFactory(state),
      namespace: "main",
      idpAdminSource: async () => ({
        findUserByEmail: async () => null,
        ensureUser: async (input: unknown) => {
          ensured++;
          ensureInput = input;
          return {
            created: true,
            activationUrl,
            user: { id: "idp-user-1", email: "newbie@example.test", displayName: "New Bie", status: "provisioned" },
          };
        },
        reissueActivation: async () => { throw new Error("unexpected reissue"); },
        cancelProvisionedUser: async () => "cancelled" as const,
      }),
    });

    const result = await manager.addMember({
      callerSubject: "admin-sub", slug: "acme", email: "newbie@example.test", displayName: "New Bie", isAdmin: false,
      idpCancellationToken: "11111111-1111-4111-8111-111111111111",
    });

    expect(ensured).toBe(1);
    expect(ensureInput).toEqual({
      email: "newbie@example.test",
      displayName: "New Bie",
      sendInvitation: true,
      cancellationToken: "11111111-1111-4111-8111-111111111111",
    });
    expect(result).toEqual({ kind: "added", activationUrl, accountState: "new", idpUserId: "idp-user-1" });
    const write = state.queries.find((q) => q.sql.includes("INSERT INTO user_workspace_index"));
    expect(write?.params?.subject).toBeUndefined();
    expect(write?.params?.idpUserId).toBe("idp-user-1");
    expect(write?.sql).toContain("idp_user_id: $idpUserId");
  });

  test("reissues only the workspace's own pending invitation; active users are linked without an activation URL", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    state.indexRows.push({ email: "pending@example.test", subject: null, idpUserId: "idp-pending" });
    const reissueUrl = "https://idp.example.test/t/ck/activate-account?token=reissued";
    const reissueOptions: unknown[] = [];
    let available = false;
    const idp = {
      invitationMailAvailable: async () => available,
      findUserByEmail: async (email: string) => ({
        id: email === "pending@example.test" ? "idp-pending" : "idp-active",
        email,
        displayName: "Fixture",
        status: email === "pending@example.test" ? "provisioned" : "active",
      }),
      ensureUser: async () => { throw new Error("unexpected ensure"); },
      reissueActivation: async (userId: string, options?: unknown) => {
        reissueOptions.push(options);
        return {
          user: { id: userId, email: "pending@example.test", displayName: "Fixture", status: "provisioned" },
          activationUrl: reissueUrl,
        };
      },
      cancelProvisionedUser: async () => "cancelled" as const,
    };
    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main", idpAdminSource: async () => idp });

    await expect(manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "pending@example.test", isAdmin: false }))
      .resolves.toEqual({ kind: "added", activationUrl: reissueUrl, accountState: "existing-provisioned", idpUserId: "idp-pending" });
    await expect(manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "active@example.test", isAdmin: false }))
      .resolves.toEqual({ kind: "added", activationUrl: null, accountState: "existing-active" });
    expect(reissueOptions).toEqual([{ sendInvitation: true }]);
    state.workspaceUsers.get("ws_acme")!.push({
      id: "user:pending", subject: null, email: "pending@example.test", is_admin: true, kind: "human", disabled_at: null,
    });
    const input = { callerSubject: "admin-sub", slug: "acme", userId: "pending" };
    expect(await manager.resendActivation({ ...input, callerSubject: "other" })).toEqual({ kind: "forbidden" });
    expect(await manager.resendActivation(input)).toEqual({ kind: "unavailable" });
    expect(await manager.resendActivation({ ...input, userId: "missing" })).toEqual({ kind: "unavailable" });
    expect(reissueOptions).toHaveLength(1);
    available = true;
    expect(await manager.resendActivation(input)).toEqual({ kind: "accepted" });
    state.indexRows.length = 0;
    expect(await manager.resendActivation(input)).toEqual({ kind: "accepted" });
    expect(reissueOptions).toEqual([{ sendInvitation: true }, { sendInvitation: true, requireEmail: true }]);
    expect(state.workspaceUsers.get("ws_acme")!.at(-1)?.is_admin).toBe(true);
  });
  test("does not reissue when ensureUser loses the creation race to another invitation", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    let reissued = 0;
    const manager = createMemberManager({
      getDbSession: fakeSessionFactory(state),
      namespace: "main",
      idpAdminSource: async () => ({
        findUserByEmail: async () => null,
        ensureUser: async () => ({
          created: false,
          activationUrl: null,
          user: { id: "idp-race-winner", email: "race@example.test", displayName: "Fixture", status: "provisioned" },
        }),
        reissueActivation: async () => {
          reissued++;
          throw new Error("must not reissue a foreign race winner");
        },
        cancelProvisionedUser: async () => "cancelled" as const,
      }),
    });

    await expect(manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "race@example.test", isAdmin: false }))
      .resolves.toEqual({ kind: "added", activationUrl: null, accountState: "existing-provisioned" });
    expect(reissued).toBe(0);
    const write = state.queries.find((q) => q.sql.includes("INSERT INTO user_workspace_index"));
    expect(write?.params?.idpUserId).toBeUndefined();
  });

  test("does not reissue or claim an unrelated provisioned IdP account", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);
    let reissued = 0;
    const manager = createMemberManager({
      getDbSession: fakeSessionFactory(state),
      namespace: "main",
      idpAdminSource: async () => ({
        findUserByEmail: async () => ({ id: "idp-foreign", email: "pending@example.test", displayName: "Fixture", status: "provisioned" }),
        ensureUser: async () => { throw new Error("unexpected ensure"); },
        reissueActivation: async () => {
          reissued++;
          throw new Error("must not reissue foreign invitation");
        },
        cancelProvisionedUser: async () => "cancelled" as const,
      }),
    });

    await expect(manager.addMember({ callerSubject: "admin-sub", slug: "acme", email: "pending@example.test", isAdmin: false }))
      .resolves.toEqual({ kind: "added", activationUrl: null, accountState: "existing-provisioned" });
    expect(reissued).toBe(0);
    const write = state.queries.find((q) => q.sql.includes("INSERT INTO user_workspace_index"));
    expect(write?.params?.idpUserId).toBeUndefined();
  });
});

describe("MemberManager.updateMemberRole", () => {
  test("admin promotes a member: updates ws db user.is_admin and _system index.role together", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
      { id: "user:member", subject: "member-sub", email: "member@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.updateMemberRole({
      callerSubject: "admin-sub",
      slug: "acme",
      userId: "member",
      isAdmin: true,
    });

    expect(result).toEqual({ kind: "updated" });

    const userUpdate = state.queries.find((q) => q.database === "_system" && q.sql.includes("UPDATE $userRecord SET is_admin"));
    expect(userUpdate).toBeDefined();
    expect(userUpdate?.params?.isAdmin).toBe(true);

    const indexUpdate = state.queries.find((q) => q.database === "_system" && q.sql.includes("UPDATE user_workspace_index") && q.sql.includes("role"));
    expect(indexUpdate).toBeDefined();
    expect(indexUpdate?.params?.role).toBe("admin");
    expect(indexUpdate?.params?.email).toBe("member@example.test");
    expect((indexUpdate?.params?.workspace as StringRecordId).toString()).toBe("workspace:acme");

    // 状态校验：fake user.is_admin 已被改写
    expect(state.workspaceUsers.get("ws_acme")?.find((u) => u.id === "user:member")?.is_admin).toBe(true);
  });

  test("returns forbidden and writes nothing when the caller is not a workspace admin", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:member", subject: "member-sub", email: "member@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.updateMemberRole({
      callerSubject: "member-sub",
      slug: "acme",
      userId: "member",
      isAdmin: true,
    });

    expect(result).toEqual({ kind: "forbidden" });
    expect(state.queries.find((q) => q.sql.includes("UPDATE $userRecord"))).toBeUndefined();
    expect(state.queries.find((q) => q.sql.includes("UPDATE user_workspace_index"))).toBeUndefined();
  });

  test("returns member-not-found when the target user id does not exist in the workspace", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.updateMemberRole({
      callerSubject: "admin-sub",
      slug: "acme",
      userId: "ghost",
      isAdmin: true,
    });

    expect(result).toEqual({ kind: "member-not-found" });
    expect(state.queries.find((q) => q.sql.includes("UPDATE $userRecord"))).toBeUndefined();
    expect(state.queries.find((q) => q.sql.includes("UPDATE user_workspace_index"))).toBeUndefined();
  });
});

describe("MemberManager.removeMember", () => {
  test("admin soft-removes a member: writes disabled_at on ws db user and _system index, never DELETE", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
      { id: "user:member", subject: "member-sub", email: "member@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.removeMember({
      callerSubject: "admin-sub",
      slug: "acme",
      userId: "member",
    });

    expect(result).toEqual({ kind: "removed" });

    const userDisable = state.queries.find((q) => q.database === "_system" && q.sql.includes("UPDATE $userRecord SET disabled_at"));
    expect(userDisable).toBeDefined();

    const indexDisable = state.queries.find((q) => q.database === "_system" && q.sql.includes("UPDATE user_workspace_index") && q.sql.includes("disabled_at"));
    expect(indexDisable).toBeDefined();
    expect(indexDisable?.params?.email).toBe("member@example.test");
    expect((indexDisable?.params?.workspace as StringRecordId).toString()).toBe("workspace:acme");

    // 历史归因所需的 user record 不被删除
    expect(state.queries.find((q) => /\bDELETE\s+(?:ONLY\s+)?(?:user\b|\$userRecord\b)/iu.test(q.sql))).toBeUndefined();
    expect(state.workspaceUsers.get("ws_acme")?.find((u) => u.id === "user:member")?.disabled_at).not.toBeNull();
  });

  test("revokes the IdP invitation before removing a pending member", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
      { id: "user:pending", subject: null, email: "pending@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);
    state.indexRows.push({ email: "pending@example.test", subject: null, idpUserId: "idp-pending" });
    const calls: string[] = [];
    const manager = createMemberManager({
      getDbSession: fakeSessionFactory(state),
      namespace: "main",
      idpAdminSource: async () => ({
        findUserByEmail: async () => null,
        ensureUser: async () => { throw new Error("unused"); },
        reissueActivation: async () => { throw new Error("unused"); },
        cancelProvisionedUser: async (userId: string) => {
          calls.push(`cancel:${userId}`);
          return "cancelled" as const;
        },
      }),
    });

    const result = await manager.removeMember({ callerSubject: "admin-sub", slug: "acme", userId: "pending" });

    expect(result).toEqual({ kind: "removed" });
    expect(calls).toEqual(["cancel:idp-pending"]);
    expect(state.workspaceUsers.get("ws_acme")?.find((u) => u.id === "user:pending")?.disabled_at).not.toBeNull();
  });

  test("returns forbidden and writes nothing when the caller is not a workspace admin", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:member", subject: "member-sub", email: "member@example.test", is_admin: false, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.removeMember({
      callerSubject: "member-sub",
      slug: "acme",
      userId: "member",
    });

    expect(result).toEqual({ kind: "forbidden" });
    expect(state.queries.find((q) => q.sql.includes("SET disabled_at"))).toBeUndefined();
  });

  test("returns member-not-found when the target user id does not exist", async () => {
    const state = createFakeDbState();
    state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
    state.workspaceUsers.set("ws_acme", [
      { id: "user:admin", subject: "admin-sub", email: "admin@example.test", is_admin: true, kind: "human", disabled_at: null },
    ]);

    const manager = createMemberManager({ getDbSession: fakeSessionFactory(state), namespace: "main" });

    const result = await manager.removeMember({
      callerSubject: "admin-sub",
      slug: "acme",
      userId: "ghost",
    });

    expect(result).toEqual({ kind: "member-not-found" });
    expect(state.queries.find((q) => q.sql.includes("SET disabled_at"))).toBeUndefined();
  });
});

test("本库角色降低、成员移除才通知交付端；普通修改和他库无影响", async () => {
  const state = createFakeDbState();
  state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
  state.workspaceUsers.set("ws_acme", [
    { id: "user:owner", subject: "owner-sub", email: "o@fixture.test", is_admin: true, kind: "human", disabled_at: null },
    { id: "user:member", subject: "member-sub", email: "m@fixture.test", is_admin: false, kind: "human", disabled_at: null },
  ]);
  const log: string[][] = [];
  const manager = createMemberManager({
    getDbSession: fakeSessionFactory(state),
    onAccessReduced: (db, subject) => { log.push([db, subject]); },
  });
  const target = { callerSubject: "owner-sub", userId: "member", slug: "acme" };
  await manager.updateMemberRole({ ...target, isAdmin: true });
  expect(log).toEqual([]);
  await manager.updateMemberRole({ ...target, isAdmin: false });
  expect(log).toEqual([["ws_acme", "member-sub"]]);
  await manager.updateMemberRole({ ...target, isAdmin: false });
  expect(log).toHaveLength(1);
  await manager.removeMember(target);
  expect(log).toEqual([["ws_acme", "member-sub"], ["ws_acme", "member-sub"]]);
});


test("事务失败不触发进程内断流；成功回执仅在提交后交给合法调用方", async () => {
  const state = createFakeDbState();
  state.workspaces.set("acme", { id: "workspace:acme", dbName: "ws_acme", status: "active" });
  state.workspaceUsers.set("ws_acme", [
    { id: "user:admin", subject: "admin-sub", email: "owner@example.test", is_admin: true, kind: "human", disabled_at: null },
    { id: "user:peer", subject: "peer-sub", email: "peer@example.test", is_admin: false, kind: "human", disabled_at: null },
  ]);
  let fail = true;
  const writes: string[] = [];
  const manager = createMemberManager({
    namespace: "main",
    onAccessReduced: () => { writes.push("after_commit"); },
    getDbSession: async (database) => {
      const fake = new FakeDb(database, state);
      return { async query(sql, params) {
        if (sql.includes("$expectedSubject")) {
          expect(database).toBe("_system");
          expect(sql.indexOf("BEGIN TRANSACTION")).toBeLessThan(sql.indexOf("UPDATE user_workspace_index"));
          expect(sql.indexOf("UPDATE user_workspace_index")).toBeLessThan(sql.indexOf("UPSERT type::record('workspace_member_recheck'"));
          expect(sql.indexOf("UPSERT type::record('workspace_member_recheck'")).toBeLessThan(sql.indexOf("COMMIT TRANSACTION"));
          if (fail) throw new Error("isolated commit rejected");
          writes.push("committed");
          return [{ kind: "removed", reduced: true, recheckRevision: params?.revision }];
        }
        return fake.query(sql, params);
      }};
    },
  });
  const remove = () => manager.removeMember({ callerSubject: "admin-sub", slug: "acme", userId: "peer" });
  await expect(remove()).rejects.toThrow("isolated commit rejected");
  expect(writes).toEqual([]);
  fail = false;
  expect(await remove()).toEqual({ kind: "removed", recheckRevision: expect.any(String) });
  expect(writes).toEqual(["committed", "after_commit"]);
});
