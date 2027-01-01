import { describe, expect, test } from "bun:test";
import { DateTime } from "surrealdb";
import { createWorkspaceScopeModule, type Queryable } from "./workspace-scope";

const GATE_ELIGIBLE_WORKSPACE = {
  db_name: "ws_abc",
  id: "workspace:1",
  status: "active",
  slug: "abc",
  name: "ABC",
  desired_entitlement: "resource_entitlement:v1",
  applied_entitlement: "resource_entitlement:v1",
  desired_quota_projection: "quota_policy_projection:v1",
  applied_quota_projection: "quota_policy_projection:v1",
  quota_migration_state: "native_verified",
};

const GATE_ELIGIBLE_RUNTIME = {
  ledger_state: "ready",
  usage_trusted: true,
  last_native_audit_at: new Date().toISOString(),
};

class FakeDb implements Queryable {
  readonly queries: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  readonly useCalls: Array<{ namespace: string; database: string }> = [];

  indexRows: any[] = [];
  workspaceUserRows: Record<string, any[]> = {};
  systemAdminRowCount = 0;
  testSubjectExpiresAt?: string;
  /** Override to fail closed in gate tests. */
  runtimeByWorkspace: Record<string, typeof GATE_ELIGIBLE_RUNTIME | null> = {};
  defaultRuntime: typeof GATE_ELIGIBLE_RUNTIME | null = GATE_ELIGIBLE_RUNTIME;

  async use(scope: { namespace: string; database: string }): Promise<void> {
    this.useCalls.push(scope);
  }

  // Mock 只表示事务的已提交结果；真实的原子性/回滚由 member-rejoin.integration.test.ts 验证。
  protected committedSwitch(params?: Record<string, unknown>): unknown[] {
    const index = this.indexRows.find(row => row.db_name === params?.dbName && row.disabled_at == null);
    const people = this.workspaceUserRows[String(params?.dbName)] ?? [];
    const exact = people.find(user => user.subject === params?.subject);
    const person = exact ?? (params?.emailVerified === true
      ? people.find(user => user.email === index?.email && !user.subject && user.disabled_at == null)
      : undefined);
    if (!index || !person || person.disabled_at != null) {
      return [{ kind: "workspace-switch", outcome: "drift" }];
    }
    person.subject = params?.subject;
    index.subject = params?.subject;
    index.last_selected_at = new Date().toISOString();
    index.role = person.is_admin === true ? "admin" : "participant";
    return [{ kind: "workspace-switch", outcome: "switched", role: index.role,
      viewerPolicy: false, readOnly: false }];
  }

  async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
    this.queries.push({ sql, params });

    const normalizedSql = sql.trim().replace(/\s+/g, " ");

    if (normalizedSql.includes('kind: "workspace-switch"')) return this.committedSwitch(params);

    if (normalizedSql.includes("FROM test_subject")) {
      return [this.testSubjectExpiresAt ? [{ expires_at: this.testSubjectExpiresAt }] : []];
    }

    if (normalizedSql.includes("FROM system_admin")) {
      return [this.systemAdminRowCount > 0 ? ["system_admin:1"] : []];
    }

    if (normalizedSql.includes("FROM user_workspace_index")) {
      return [this.indexRows];
    }

    if (normalizedSql.includes("workspace_quota_runtime")) {
      const key = String(params?.workspace ?? "");
      const runtime =
        key in this.runtimeByWorkspace
          ? this.runtimeByWorkspace[key]
          : this.defaultRuntime;
      return [runtime ? [runtime] : []];
    }

    if (normalizedSql.includes("FROM user WHERE kind = 'human'")) {
      const currentDb = this.useCalls[this.useCalls.length - 1]?.database ?? "ws_unknown";
      const users = this.workspaceUserRows[currentDb] ?? [];
      return [users];
    }

    return [[]];
  }
}

class FilteringFakeDb extends FakeDb {
  override async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
    this.queries.push({ sql, params });

    const normalizedSql = sql.trim().replace(/\s+/g, " ");

    if (normalizedSql.includes('kind: "workspace-switch"')) return this.committedSwitch(params);

    if (normalizedSql.includes("FROM system_admin")) {
      return [this.systemAdminRowCount > 0 ? ["system_admin:1"] : []];
    }

    if (normalizedSql.includes("FROM user_workspace_index")) {
      const subject = params?.subject;
      const email = params?.email;
      const dbName = params?.dbName;
      const workspaceSlug = params?.workspaceSlug;

      return [
        this.indexRows.filter((row) => {
          const subjectMatches = row.subject === subject;
          const pendingEmailMatches =
            normalizedSql.includes("email = $email") &&
            (row.subject === null || row.subject === undefined || row.subject === "") &&
            row.email === email;
          const identityMatches = subjectMatches || pendingEmailMatches;
          const dbMatches = dbName === undefined || row.db_name === dbName;
          const slugMatches = workspaceSlug === undefined || row.workspace?.slug === workspaceSlug;
          const enabled = row.disabled_at === null || row.disabled_at === undefined;
          return identityMatches && dbMatches && slugMatches && enabled;
        }),
      ];
    }

    if (normalizedSql.includes("workspace_quota_runtime")) {
      const key = String(params?.workspace ?? "");
      const runtime =
        key in this.runtimeByWorkspace
          ? this.runtimeByWorkspace[key]
          : this.defaultRuntime;
      return [runtime ? [runtime] : []];
    }

    if (normalizedSql.includes("FROM user WHERE kind = 'human'")) {
      const currentDb = this.useCalls[this.useCalls.length - 1]?.database ?? "ws_unknown";
      const subject = params?.subject;
      const email = params?.email;
      const users = this.workspaceUserRows[currentDb] ?? [];
      return [users.filter((row) => row.subject === subject || row.email === email)];
    }

    return [[]];
  }
}

class ScopedFakeDb extends FakeDb {
  currentDatabase: string;
  rowsByDatabase: Record<string, any[]> = {};

  constructor(initialDatabase: string) {
    super();
    this.currentDatabase = initialDatabase;
  }

  override async use(scope: { namespace: string; database: string }): Promise<void> {
    await super.use(scope);
    this.currentDatabase = scope.database;
  }

  override async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
    this.queries.push({ sql, params });

    const normalizedSql = sql.trim().replace(/\s+/g, " ");

    if (normalizedSql.includes("FROM system_admin")) {
      return [this.currentDatabase === "_system" && this.systemAdminRowCount > 0 ? ["system_admin:1"] : []];
    }

    if (normalizedSql.includes("FROM user_workspace_index")) {
      return [this.rowsByDatabase[this.currentDatabase] ?? []];
    }

    if (normalizedSql.includes("workspace_quota_runtime")) {
      const key = String(params?.workspace ?? "");
      const runtime =
        key in this.runtimeByWorkspace
          ? this.runtimeByWorkspace[key]
          : this.defaultRuntime;
      return [runtime ? [runtime] : []];
    }

    return [[]];
  }
}

describe("workspace scope target boundaries", () => {
  test("requires an explicit workspace target", async () => {
    const db = new FakeDb();
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "admin",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE } }];
    const module = createWorkspaceScopeModule(db);
    expect(await module.switchWorkspace({ subject: "synthetic" })).toEqual({ kind: "forbidden" });
    expect(db.queries).toHaveLength(0);
  });
  test("cannot select a valid database under a different supplied workspace slug", async () => {
    const db = new FakeDb();
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "admin",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE } }];
    const module = createWorkspaceScopeModule(db);
    const target = { subject: "synthetic", dbName: "ws_abc", workspaceSlug: "different" };
    expect(await module.switchWorkspace(target)).toEqual({ kind: "forbidden" });
    expect(await module.resolveCollaborationScope(target)).toEqual({ kind: "forbidden" });
    expect(db.useCalls.every(({database}) => database === "_system")).toBe(true);
  });
  test("rejects reserved and mismatched catalog rows on all lookup paths before any target connection", async () => {
    for (const [indexDb, catalogDb] of [["_system", "_system"], ["platform_content", "platform_content"],
      ["ws_first", "ws_other"], ["ws_first", "_system"], ["_system", "ws_first"], ["ws_first", undefined]]) {
      const db = new FakeDb();
      db.systemAdminRowCount = 1;
      db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: indexDb, role: "admin",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: catalogDb } }];
      const service = createWorkspaceScopeModule(db);
      expect(await service.getDefaultScope({ subject: "synthetic" })).toEqual({ kind: "onboarding", canCreateWorkspace: true });
      expect(await service.listWorkspaces({ subject: "synthetic" })).toEqual({ workspaces: [], canCreate: true });
      for (const target of [{ workspaceSlug: "abc" }, { dbName: indexDb }]) {
        expect(await service.switchWorkspace({ subject: "synthetic", ...target })).toEqual({ kind: "forbidden" });
        expect(await service.resolveCollaborationScope({ subject: "synthetic", ...target })).toEqual({ kind: "forbidden" });
      }
      expect(db.queries.some(({ sql }) => /FROM user WHERE|UPDATE |workspace_quota_runtime/.test(sql))).toBe(false);
      expect(db.useCalls.every(({ database }) => database === "_system")).toBe(true);
    }
  });
});

describe("WorkspaceScopeModule.switchWorkspace consistency & drift", () => {
  for (const fault of ["malformed", "unknown"] as const) {
    test(`transaction response verification: ${fault}`, async () => {
      let batches = 0;
      class UnconfirmedDb extends FakeDb {
        override async query(sql: string, params?: Record<string, unknown>): Promise<any[]> {
          if (sql.includes('kind: "workspace-switch"')) {
            batches++;
            if (fault === "unknown") throw new Error("unconfirmed transaction response");
            return [{ kind: "workspace-switch", outcome: "switched", role: "admin" }];
          }
          return super.query(sql, params);
        }
      }
      const db = new UnconfirmedDb();
      db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "admin",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE } }];
      const scope = createWorkspaceScopeModule(db);
      const result = scope.switchWorkspace({ subject: "synthetic", workspaceSlug: "abc" });
      if (fault === "malformed") await expect(result).rejects.toMatchObject({ status: 503, code: "workspace-state-unavailable" });
      else await expect(result).rejects.toThrow("unconfirmed transaction response");
      expect(batches).toBe(1);
    });
  }
  test("Scenario A: successful switch when user exists in target db and role aligns", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        db_name: "ws_abc",
        role: "admin",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = [
      {
        id: "user:1",
        subject: "user-123",
        email: "ada@example.test",
        is_admin: true,
      },
    ];

    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
    });

    expect(result).toEqual({
      kind: "switched",
      scope: { db: "ws_abc", ac: "admin" },
    });
    const writes = db.queries.filter(q => q.sql.includes('kind: "workspace-switch"'));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.sql).toContain("BEGIN TRANSACTION;");
    expect(writes[0]!.sql).toContain("last_selected_at = $now");
    expect(writes[0]!.sql).toContain("COMMIT TRANSACTION;");
    expect(db.indexRows[0].last_selected_at).toBeDefined();
    expect(db.indexRows[0].role).toBe("admin");
  });

  test("Scenario A (drift corrected): index role is corrected based on target db user.is_admin", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        db_name: "ws_abc",
        role: "participant", // mismatch: index says participant
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = [
      {
        id: "user:1",
        subject: "user-123",
        email: "ada@example.test",
        is_admin: true, // db says is_admin: true (admin)
      },
    ];

    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
    });

    // scope ac should match the db user's admin status
    expect(result).toEqual({
      kind: "switched",
      scope: { db: "ws_abc", ac: "admin" },
    });

    expect(db.indexRows[0].role).toBe("admin");
    expect(db.queries.filter(q => q.sql.includes('kind: "workspace-switch"'))).toHaveLength(1);
  });

  test("Scenario B: binds subject by email when subject is not yet bound in target db user table", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        db_name: "ws_abc",
        role: "participant",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = [
      {
        id: "user:1",
        subject: null, // subject not bound yet
        email: "ada@example.test",
        is_admin: false,
      },
    ];

    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
      emailVerified: true,
    });

    expect(result).toEqual({
      kind: "switched",
      scope: { db: "ws_abc", ac: "participant" },
    });

    expect(db.workspaceUserRows.ws_abc![0].subject).toBe("user-123");
    expect(db.queries.filter(q => q.sql.includes('kind: "workspace-switch"'))).toHaveLength(1);
  });

  function pendingInvitation() {
    const db = new FilteringFakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        subject: null,
        db_name: "ws_abc",
        role: "participant",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, slug: "abc", name: "ABC" },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = [
      {
        id: "user:1",
        subject: null,
        email: "ada@example.test",
        is_admin: false,
      },
    ];

    return db;
  }

  test("邮箱匹配但未验证时不绑定待接受邀请", async () => {
    const db = pendingInvitation();
    const module = createWorkspaceScopeModule(db);
    const rejected = await module.switchWorkspace({
      subject: "user-123",
      email: "ada@example.test",
      workspaceSlug: "abc",
      emailVerified: false,
    });
    expect(rejected.kind).not.toBe("switched");
    expect(db.workspaceUserRows.ws_abc![0].subject).toBeNull();
    expect(db.indexRows[0].subject).toBeNull();
  });

  test("Scenario B: finds pending index rows by email and binds the _system subject", async () => {
    const db = pendingInvitation();
    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      email: "ada@example.test",
      workspaceSlug: "abc",
      emailVerified: true,
    });

    expect(result).toEqual({
      kind: "switched",
      scope: { db: "ws_abc", ac: "participant" },
    });

    // 只在 _system 发出一次跨库事务，不在 RPC 外切换作用域。
    expect(db.useCalls.map(call => call.database)).toEqual(["_system"]);
    expect(db.workspaceUserRows.ws_abc![0].subject).toBe("user-123");
    expect(db.indexRows[0].subject).toBe("user-123");
    expect(db.queries.filter(q => q.sql.includes('kind: "workspace-switch"'))).toHaveLength(1);
  });

  test("Scenario C: drift conflict (409) when user is not in target db user table", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        db_name: "ws_abc",
        role: "participant",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = []; // Empty: no matching user by subject or email

    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
    });

    expect(result).toEqual({
      kind: "drift",
    });
  });

  test("Scenario C: drift conflict (409) when user matches by email but already has a different subject bound", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        db_name: "ws_abc",
        role: "participant",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
      },
    ];
    db.workspaceUserRows["ws_abc"] = [
      {
        id: "user:1",
        subject: "user-456", // different subject bound
        email: "ada@example.test",
        is_admin: false,
      },
    ];

    const module = createWorkspaceScopeModule(db);
    const result = await module.switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
    });

    expect(result).toEqual({
      kind: "drift",
    });
  });
});

describe("WorkspaceScopeModule disabled member filtering", () => {
  test("listWorkspaces reselects _system before reading the workspace index", async () => {
    const db = new ScopedFakeDb("ws_previous");
    db.rowsByDatabase._system = [
      {
        subject: "user-123",
        db_name: "ws_abc",
        role: "participant",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, slug: "abc", name: "ABC" },
      },
    ];
    const module = createWorkspaceScopeModule(db);

    const { workspaces } = await module.listWorkspaces({ subject: "user-123" });

    expect(db.useCalls.at(-1)).toEqual({ namespace: "main", database: "_system" });
    expect(workspaces).toEqual([
      {
        slug: "abc",
        name: "ABC",
        dbName: "ws_abc",
        role: "participant",
        lastSelectedAt: null,
      },
    ]);
  });

  test("listWorkspaces filters out disabled index rows at the query level", async () => {
    const db = new FakeDb();
    const module = createWorkspaceScopeModule(db);

    await module.listWorkspaces({ subject: "user-123" });

    const indexQuery = db.queries.find((q) => q.sql.includes("FROM user_workspace_index"));
    expect(indexQuery?.sql).toContain("disabled_at = NONE");
  });

  test("listWorkspaces serializes SurrealDB DateTime values through SDK helpers", async () => {
    const db = new FakeDb();
    db.indexRows = [
      {
        db_name: "ws_older",
        role: "participant",
        last_selected_at: new DateTime("2026-05-22T01:00:00.000Z"),
        joined_at: new DateTime("2026-05-20T01:00:00.000Z"),
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_older", id: "workspace:older", slug: "older", name: "Older" },
      },
      {
        db_name: "ws_newer",
        role: "admin",
        last_selected_at: new DateTime("2026-05-23T01:00:00.000Z"),
        joined_at: new DateTime("2026-05-21T01:00:00.000Z"),
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_newer", id: "workspace:newer", slug: "newer", name: "Newer" },
      },
    ];
    const module = createWorkspaceScopeModule(db);

    const { workspaces } = await module.listWorkspaces({ subject: "user-123" });

    expect(workspaces.map((item) => item.slug)).toEqual(["newer", "older"]);
    expect(workspaces[0]?.lastSelectedAt).toBe("2026-05-23T01:00:00.000Z");
  });

  test("listWorkspaces returns canCreate=true when system_admin has any row", async () => {
    const db = new FakeDb();
    db.systemAdminRowCount = 1;
    const module = createWorkspaceScopeModule(db);

    const { canCreate } = await module.listWorkspaces({ subject: "not-in-system-admin" });

    expect(canCreate).toBe(true);
  });

  test("listWorkspaces returns canCreate=false when system_admin is empty", async () => {
    const db = new FakeDb();
    const module = createWorkspaceScopeModule(db);

    const { canCreate } = await module.listWorkspaces({ subject: "user-123" });

    expect(canCreate).toBe(false);
  });

  test("listWorkspaces includes pending invitation rows matched by email", async () => {
    const db = new FilteringFakeDb();
    db.indexRows = [
      {
        subject: null,
        db_name: "ws_invited",
        role: "participant",
        email: "ada@example.test",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_invited", id: "workspace:invited", slug: "invited", name: "Invited" },
      },
    ];
    const module = createWorkspaceScopeModule(db);

    const { workspaces } = await module.listWorkspaces({
      subject: "user-123",
      email: "ada@example.test",
    });

    expect(workspaces).toEqual([
      {
        slug: "invited",
        name: "Invited",
        dbName: "ws_invited",
        role: "participant",
        lastSelectedAt: null,
        pending: true,
      },
    ]);
  });

  test("getDefaultScope can select a pending invitation row matched by email", async () => {
    const db = new FilteringFakeDb();
    db.indexRows = [
      {
        subject: null,
        db_name: "ws_invited",
        role: "participant",
        email: "ada@example.test",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_invited", id: "workspace:invited", slug: "invited", name: "Invited" },
      },
    ];
    const module = createWorkspaceScopeModule(db);

    const result = await module.getDefaultScope({
      subject: "user-123",
      email: "ada@example.test",
    });

    expect(result).toEqual({
      kind: "scope",
      scope: { db: "ws_invited", ac: "participant" },
      canCreateWorkspace: false,
    });
  });

  test("getDefaultScope filters out disabled index rows at the query level", async () => {
    const db = new FakeDb();
    const module = createWorkspaceScopeModule(db);

    await module.getDefaultScope({ subject: "user-123" });

    const indexQuery = db.queries.find((q) => q.sql.includes("FROM user_workspace_index"));
    expect(indexQuery?.sql).toContain("disabled_at = NONE");
  });
});

describe("WorkspaceScopeModule.getDefaultScope system-admin creation switch", () => {
  test("user with a workspace and empty system_admin: returns ws scope, canCreateWorkspace=false", async () => {
    const db = new FakeDb();
    db.indexRows = [
      { db_name: "ws_abc", role: "participant", workspace: { ...GATE_ELIGIBLE_WORKSPACE } },
    ];
    const module = createWorkspaceScopeModule(db);

    const result = await module.getDefaultScope({ subject: "user-123" });

    expect(result).toEqual({
      kind: "scope",
      scope: { db: "ws_abc", ac: "participant" },
      canCreateWorkspace: false,
    });
  });

  test("user with a workspace and non-empty system_admin: returns ws scope, canCreateWorkspace=true", async () => {
    const db = new FakeDb();
    db.systemAdminRowCount = 1;
    db.indexRows = [
      { db_name: "ws_abc", role: "admin", workspace: { ...GATE_ELIGIBLE_WORKSPACE } },
    ];
    const module = createWorkspaceScopeModule(db);

    const result = await module.getDefaultScope({ subject: "user-123" });

    expect(result).toEqual({
      kind: "scope",
      scope: { db: "ws_abc", ac: "admin" },
      canCreateWorkspace: true,
    });
  });

  test("user with no workspace and non-empty system_admin: onboarding capability only; no database scope", async () => {
    const db = new FakeDb();
    db.systemAdminRowCount = 1;
    const module = createWorkspaceScopeModule(db);

    const result = await module.getDefaultScope({ subject: "not-in-system-admin" });

    expect(result).toEqual({
      kind: "onboarding",
      canCreateWorkspace: true,
    });
  });

  test("user with no workspace and empty system_admin: login-denied", async () => {
    const db = new FakeDb();
    const module = createWorkspaceScopeModule(db);

    const result = await module.getDefaultScope({ subject: "user-123" });

    expect(result).toEqual({ kind: "login-denied", reason: "no-workspace" });
  });
});

describe("WorkspaceScopeModule.resolveCollaborationScope", () => {
  function adminIndexDb(users: any[], indexOverrides: Record<string, unknown> = {}) {
    const db = new FakeDb();
    db.indexRows = [
      {
        id: "user_workspace_index:1",
        subject: "user-123",
        db_name: "ws_abc",
        role: "admin",
        workspace: { ...GATE_ELIGIBLE_WORKSPACE },
        email: "ada@example.test",
        ...indexOverrides,
      },
    ];
    db.workspaceUserRows["ws_abc"] = users;
    return db;
  }
  const adminUser = {
    id: "user:admin",
    subject: "user-123",
    kind: "human",
    is_admin: true,
    disabled_at: undefined,
  };

  test("admin subject with a live human user row gets participant scope without writes", async () => {
    const db = adminIndexDb([adminUser]);

    const result = await createWorkspaceScopeModule(db).resolveCollaborationScope({
      subject: "user-123",
      workspaceSlug: "abc",
    });

    expect(result).toEqual({ kind: "participant", scope: { db: "ws_abc", ac: "participant" } });
    expect(db.queries.some((q) => /\b(UPDATE|CREATE|UPSERT|DELETE|INSERT)\b/.test(q.sql))).toBe(false);
    const userQuery = db.queries.find((q) => q.sql.includes("FROM user WHERE kind = 'human'"));
    expect(userQuery?.sql).toContain("subject = $subject");
    expect(userQuery?.sql).toContain("disabled_at = NONE");
    expect(userQuery?.params).toEqual({ subject: "user-123" });
    // 读完 workspace 库后回到 _system，避免共享注入连接停在业务库。
    expect(db.useCalls.at(-1)?.database).toBe("_system");
  });

  test("only requested workspace labels are returned, excluding default identifiers", async () => {
    for (const label of [" 合成用户 ", "ada@example.test", "user-123", "  "]) {
      const db = adminIndexDb([{ ...adminUser, display_name: label }]);
      const service = createWorkspaceScopeModule(db);
      const target = { subject: "user-123", dbName: "ws_abc" };
      expect(await service.resolveCollaborationScope(target)).not.toHaveProperty("displayName");
      const result = await service.resolveCollaborationScope({ ...target, includeDisplayName: true });
      expect(result.kind === "participant" && result.displayName).toBe(label.trim() === "合成用户" ? "合成用户" : undefined);
    }
  });

  test("index lookup binds strictly by subject, never the email invite path", async () => {
    const db = adminIndexDb([adminUser]);

    await createWorkspaceScopeModule(db).resolveCollaborationScope({ subject: "user-123", dbName: "ws_abc" });

    const indexQuery = db.queries.find((q) => q.sql.includes("FROM user_workspace_index"));
    expect(indexQuery?.sql).not.toContain("email");
    expect(indexQuery?.params).toEqual({ subject: "user-123", dbName: "ws_abc" });
  });

  test("rejects when no matching human user row exists", async () => {
    for (const users of [
      [],
      [{ ...adminUser, subject: "someone-else" }],
      [{ ...adminUser, kind: "virtual" }],
      [{ ...adminUser, disabled_at: "2026-11-01T00:00:00Z" }],
      [{ ...adminUser, subject: undefined, email: "ada@example.test" }],
      [adminUser, { ...adminUser, id: "user:dup" }],
    ]) {
      const db = adminIndexDb(users);
      const result = await createWorkspaceScopeModule(db).resolveCollaborationScope({
        subject: "user-123",
        workspaceSlug: "abc",
      });
      expect(result).toEqual({ kind: "member-missing" });
    }
  });

  test("rejects unbound, foreign, inactive, or gated memberships", async () => {
    for (const overrides of [
      { subject: undefined },
      { subject: "someone-else" },
      { workspace: { ...GATE_ELIGIBLE_WORKSPACE, status: "suspended" } },
      { workspace: { ...GATE_ELIGIBLE_WORKSPACE, applied_entitlement: "resource_entitlement:v0" } },
      { role: "owner" },
      { db_name: "_system" },
    ]) {
      const db = adminIndexDb([adminUser], overrides);
      const result = await createWorkspaceScopeModule(db).resolveCollaborationScope({
        subject: "user-123",
        workspaceSlug: "abc",
      });
      expect(result).toEqual({ kind: "forbidden" });
    }
  });

  test("rejects a slug that does not match the index row's workspace", async () => {
    const db = adminIndexDb([adminUser]);
    const result = await createWorkspaceScopeModule(db).resolveCollaborationScope({
      subject: "user-123",
      workspaceSlug: "other",
    });
    expect(result).toEqual({ kind: "forbidden" });
  });

  test("participant members also resolve to participant (never admin)", async () => {
    const db = adminIndexDb([{ ...adminUser, is_admin: false }], { role: "participant" });
    const result = await createWorkspaceScopeModule(db).resolveCollaborationScope({
      subject: "user-123",
      workspaceSlug: "abc",
    });
    expect(result).toEqual({ kind: "participant", scope: { db: "ws_abc", ac: "participant" } });
  });

  test("switchWorkspace for an admin member still returns ac=admin", async () => {
    const db = adminIndexDb([{ ...adminUser, email: "ada@example.test" }]);
    const result = await createWorkspaceScopeModule(db).switchWorkspace({
      subject: "user-123",
      workspaceSlug: "abc",
    });
    expect(result).toEqual({ kind: "switched", scope: { db: "ws_abc", ac: "admin" } });
  });
});


describe("resolveRenewalScope（静默续期只读重签）", () => {
  test("保留成员真实角色且全程零写入（无 UPDATE/INSERT/CREATE）", async () => {
    const db = new FakeDb();
    db.defaultRuntime = { ...GATE_ELIGIBLE_RUNTIME, service_mode: "standard" } as typeof GATE_ELIGIBLE_RUNTIME;
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "admin",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_abc" } }];
    db.workspaceUserRows["ws_abc"] = [{ id: "user:1", subject: "synthetic", kind: "human", is_admin: true }];
    const module = createWorkspaceScopeModule(db);
    const result = await module.resolveRenewalScope({ subject: "synthetic", dbName: "ws_abc" });
    expect(result).toEqual({ kind: "active", scope: { db: "ws_abc", ac: "admin" } });
    const writes = db.queries.filter(({ sql }) => /UPDATE|INSERT|CREATE|DELETE|UPSERT/i.test(sql));
    expect(writes).toEqual([]);
  });

  test("participant 成员保持 participant 不升级", async () => {
    const db = new FakeDb();
    db.defaultRuntime = { ...GATE_ELIGIBLE_RUNTIME, service_mode: "standard" } as typeof GATE_ELIGIBLE_RUNTIME;
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "participant",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_abc" } }];
    db.workspaceUserRows["ws_abc"] = [{ id: "user:1", subject: "synthetic", kind: "human", is_admin: false }];
    const module = createWorkspaceScopeModule(db);
    const result = await module.resolveRenewalScope({ subject: "synthetic", dbName: "ws_abc" });
    expect(result).toEqual({ kind: "active", scope: { db: "ws_abc", ac: "participant" } });
  });

  test("异库/保留库目标立即 forbidden 且不触及目标库", async () => {
    const db = new FakeDb();
    db.defaultRuntime = { ...GATE_ELIGIBLE_RUNTIME, service_mode: "standard" } as typeof GATE_ELIGIBLE_RUNTIME;
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role: "admin",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_abc" } }];
    const module = createWorkspaceScopeModule(db);
    for (const dbName of ["ws_other", "_system", "platform_content"]) {
      expect(await module.resolveRenewalScope({ subject: "synthetic", dbName })).toEqual({ kind: "forbidden" });
    }
  });
});

test("续期：双向角色冲突、角色缺失、父库错配、未知管理员服务模式都拒绝且零写", async () => {
  for (const [role, actual, parent, mode] of [
    ["admin", false, "ws_abc", "standard"], ["participant", true, "ws_abc", "standard"],
    ["participant", undefined, "ws_abc", "standard"], ["admin", true, "ws_other", "standard"],
    ["admin", true, "ws_abc", "read_only"], ["admin", true, "ws_abc", undefined],
  ] as const) {
    const db = new FakeDb();
    db.defaultRuntime = { ...GATE_ELIGIBLE_RUNTIME, service_mode: mode } as typeof GATE_ELIGIBLE_RUNTIME;
    db.indexRows = [{ id: "index:1", subject: "synthetic", db_name: "ws_abc", role,
      workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: parent } }];
    db.workspaceUserRows.ws_abc = [{ id:"user:1", subject:"synthetic", kind:"human", is_admin:actual }];
    expect(await createWorkspaceScopeModule(db).resolveRenewalScope({ subject:"synthetic", dbName:"ws_abc" })).toEqual({kind:"forbidden"});
    expect(db.queries.some(q=>/UPDATE|INSERT|CREATE|DELETE|UPSERT/i.test(q.sql))).toBe(false);
  }
});

test("登录选择器：复用当前 quota 和绑定检查，缺资格、邀请未绑定、角色漂移或测试账户过期时不显示", async () => {
  const input = { subject: "synthetic", dbName: "ws_abc", workspaceSlug: "abc" };
  for (const variant of ["allowed", "role drift", "not bound", "quota blocked", "expired", "ambiguous local rows"] as const) {
    const db = new FakeDb();
    db.defaultRuntime = {
      ...GATE_ELIGIBLE_RUNTIME, ledger_state: variant === "quota blocked" ? "dirty" : GATE_ELIGIBLE_RUNTIME.ledger_state,
    } as typeof GATE_ELIGIBLE_RUNTIME;
    db.indexRows = [{ id: "index:1", subject: variant === "not bound" ? null : "synthetic", db_name: "ws_abc", role: "admin",
      workspace: { ...GATE_ELIGIBLE_WORKSPACE, db_name: "ws_abc", slug: "abc" } }];
    db.workspaceUserRows.ws_abc = [
      { id: "user:1", subject: "synthetic", kind: "human", is_admin: variant !== "role drift" },
    ];
    if (variant === "ambiguous local rows") db.workspaceUserRows.ws_abc!.push({ id: "user:2", subject: "synthetic", kind: "human", is_admin: true });
    if (variant === "expired") db.testSubjectExpiresAt = "2000-01-01T00:00:00Z";
    const expected = variant === "allowed" ? { kind: "active", scope: { db: "ws_abc", ac: "admin" } } : { kind: "forbidden" };
    expect(await createWorkspaceScopeModule(db).resolveStartupChoice(input)).toEqual(expected);
    expect(db.queries.some(q => /UPDATE|INSERT|CREATE|DELETE|UPSERT/iu.test(q.sql))).toBe(false);
  }
});
