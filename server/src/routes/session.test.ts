import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { createApp } from "../app";
import type { AppBindings } from "../hono-types";
import { OidcUpstreamError } from "../oidc/upstream-fetch";
import type { IdpTokenScopeAdapter } from "../workspaces/idp-scope-adapter";
import type { SurrealTokenScope, WorkspaceScopeModule } from "../workspaces/workspace-scope";

const testUser = {
  subject: "user-123",
  email: "ada@example.test",
  raw: {},
  rawToken: "test-token",
};

const useTestUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("user", testUser);
  await next();
};

function createWorkspaceScopeStub(workspaces: Awaited<ReturnType<WorkspaceScopeModule["listWorkspaces"]>>): WorkspaceScopeModule {
  return {
    async getDefaultScope() {
      return { kind: "login-denied", reason: "no-workspace" };
    },
    async listWorkspaces() {
      return workspaces;
    },
    async hasCurrentAdminScope() { return false; },
    async resolveCollaborationScope() {
      return { kind: "forbidden" };
    },
    async resolveRenewalScope() {
      return { kind: "forbidden" };
    },
    async resolveStartupChoice() { return { kind: "forbidden" }; },
    async switchWorkspace() {
      return { kind: "forbidden" };
    },
  };
}

describe("session workspace list", () => {
  test("returns current user's active workspaces in most-recent-first order", async () => {
    const app = createApp({
      requireUser: () => useTestUser,
      workspaceScope: createWorkspaceScopeStub({
        canCreate: false,
        workspaces: [
          {
            slug: "recent",
            name: "Recent workspace",
            dbName: "ws_recent",
            role: "admin",
            lastSelectedAt: "2026-05-20T00:00:00.000Z",
          },
          {
            slug: "older",
            name: "Older workspace",
            dbName: "ws_older",
            role: "participant",
            lastSelectedAt: "2026-05-10T00:00:00.000Z",
          },
          {
            slug: "never",
            name: "Never selected",
            dbName: "ws_never",
            role: "participant",
            lastSelectedAt: null,
          },
        ],
      }),
    });

    const response = await app.fetch(new Request("http://localhost/api/session/workspaces"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      canCreate: false,
      workspaces: [
        {
          slug: "recent",
          name: "Recent workspace",
          dbName: "ws_recent",
          role: "admin",
          lastSelectedAt: "2026-05-20T00:00:00.000Z",
        },
        {
          slug: "older",
          name: "Older workspace",
          dbName: "ws_older",
          role: "participant",
          lastSelectedAt: "2026-05-10T00:00:00.000Z",
        },
        {
          slug: "never",
          name: "Never selected",
          dbName: "ws_never",
          role: "participant",
          lastSelectedAt: null,
        },
      ],
    });
  });

  test("passes through canCreate=true from the workspace scope module", async () => {
    const app = createApp({
      requireUser: () => useTestUser,
      workspaceScope: createWorkspaceScopeStub({ canCreate: true, workspaces: [] }),
    });

    const response = await app.fetch(new Request("http://localhost/api/session/workspaces"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ canCreate: true, workspaces: [] });
  });

  test("未验证邮箱不能通过直接指定邀请方 slug 或数据库名获得成员身份", async () => {
    for (const verified of [false, undefined, "true"]) {
      const scope = createWorkspaceScopeStub({ canCreate: false, workspaces: [] });
      const calls: Array<Parameters<WorkspaceScopeModule["switchWorkspace"]>[0]> = [];
      scope.switchWorkspace = async (identity) => {
        calls.push(identity);
        return { kind: "forbidden" };
      };
      const requireUser: MiddlewareHandler<AppBindings> = async (c, next) => {
        c.set("user", { ...testUser, raw: { email_verified: verified } });
        await next();
      };
      const app = createApp({ workspaceScope: scope, requireUser: () => requireUser });
      for (const target of [{ workspaceSlug: "team" }, { dbName: "ws_team" }]) {
        const response = await app.request("/api/session/switch-workspace", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(target),
        });
        expect(response.status).toBe(403);
      }
      expect(calls.map(input => input.emailVerified)).toEqual([false, false]);
    }
  });

  test("旧名单入口只传递经核验的邮箱，subject 始终可用", async () => {
    for (const verified of [false, undefined, "true", true]) {
      const scope = createWorkspaceScopeStub({ canCreate: false, workspaces: [] });
      const calls: Array<Parameters<WorkspaceScopeModule["listWorkspaces"]>[0]> = [];
      scope.listWorkspaces = async (identity) => {
        calls.push(identity);
        return { canCreate: false, workspaces: [] };
      };
      const requireUser: MiddlewareHandler<AppBindings> = async (c, next) => {
        c.set("user", { ...testUser, raw: { email_verified: verified } });
        await next();
      };
      const app = createApp({ workspaceScope: scope, requireUser: () => requireUser });
      const response = await app.request("/api/session/workspaces");
      expect(response.status).toBe(200);
      expect(calls.length).toBe(1);
      expect(calls[0]?.subject).toBe(testUser.subject);
      expect(calls[0]?.email).toBe(verified === true ? testUser.email : undefined);
    }
  });

  test("requires OIDC before listing workspaces", async () => {
    let listCalled = false;
    const app = createApp({
      workspaceScope: {
        async getDefaultScope() {
          return { kind: "login-denied", reason: "no-workspace" };
        },
        async listWorkspaces() {
          listCalled = true;
          return { workspaces: [], canCreate: false };
        },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() {
          return { kind: "forbidden" };
        },
        async resolveRenewalScope() {
          return { kind: "forbidden" };
        },
        async switchWorkspace() {
          return { kind: "forbidden" };
        },
      },
    });

    const response = await app.fetch(new Request("http://localhost/api/session/workspaces"));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "oidc-missing" },
    });
    expect(listCalled).toBe(false);
  });
});

describe("session workspace switch", () => {
  test("rejects signing overrides before membership lookup or exchange", async () => {
    let called = 0;
    const scope = createWorkspaceScopeStub({ workspaces: [], canCreate: false });
    scope.switchWorkspace = scope.resolveCollaborationScope = async () => { called++; return { kind: "forbidden" }; };
    const app = createApp({
      requireUser: () => useTestUser, workspaceScope: scope,
      idpTokenScopeAdapter: { async updateUserScope() { called++; throw new Error("unexpected exchange"); } },
    });
    for (const route of ["switch-workspace", "collaboration-scope"]) {
      for (const extra of [{ ac: "admin" }, { RL: ["Owner"] }, { claims: { db: "_system" } }]) {
        const response = await app.fetch(new Request(`http://localhost/api/session/${route}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceSlug: "synthetic", ...extra }),
        }));
        expect(response.status).toBe(400);
      }
    }
    expect(called).toBe(0);
  });

  test("switches to an accessible workspace and asks IdP to update the token scope", async () => {
    let switchInput: unknown;
    const adapterCalls: Array<{ subjectToken: string; scope: SurrealTokenScope }> = [];
    const idpTokenScopeAdapter: IdpTokenScopeAdapter = {
      async updateUserScope(input) {
        adapterCalls.push(input);
        return { accessToken: "scoped-token", expiresIn: 3600 };
      },
    };
    const app = createApp({
      requireUser: () => useTestUser,
      idpTokenScopeAdapter,
      workspaceScope: {
        async getDefaultScope() {
          return { kind: "login-denied", reason: "no-workspace" };
        },
        async listWorkspaces() {
          return { workspaces: [], canCreate: false };
        },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() {
          return { kind: "forbidden" };
        },
        async resolveRenewalScope() {
          return { kind: "forbidden" };
        },
        async switchWorkspace(input) {
          switchInput = input;
          return { kind: "switched", scope: { db: "ws_recent", ac: "admin" } };
        },
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/api/session/switch-workspace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceSlug: "recent" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      accessToken: "scoped-token",
      expiresIn: 3600,
    });
    expect(switchInput).toEqual({
      subject: "user-123",
      email: "ada@example.test",
      emailVerified: false,
      workspaceSlug: "recent",
    });
    expect(adapterCalls).toEqual([
      { subjectToken: "test-token", scope: { db: "ws_recent", ac: "admin" } },
    ]);
  });

  test("rejects inaccessible workspace switches without calling IdP", async () => {
    let adapterCalled = false;
    const app = createApp({
      requireUser: () => useTestUser,
      idpTokenScopeAdapter: {
        async updateUserScope() {
          adapterCalled = true;
          return { accessToken: "unused", expiresIn: null };
        },
      },
      workspaceScope: {
        async getDefaultScope() {
          return { kind: "login-denied", reason: "no-workspace" };
        },
        async listWorkspaces() {
          return { workspaces: [], canCreate: false };
        },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() {
          return { kind: "forbidden" };
        },
        async resolveRenewalScope() {
          return { kind: "forbidden" };
        },
        async switchWorkspace() {
          return { kind: "forbidden" };
        },
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/api/session/switch-workspace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceSlug: "not-mine" }),
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "workspace-forbidden" },
    });
    expect(adapterCalled).toBe(false);
  });

  test("returns 409 workspace-user-drift when target db is drifted", async () => {
    let adapterCalled = false;
    const app = createApp({
      requireUser: () => useTestUser,
      idpTokenScopeAdapter: {
        async updateUserScope() {
          adapterCalled = true;
          return { accessToken: "unused", expiresIn: null };
        },
      },
      workspaceScope: {
        async getDefaultScope() {
          return { kind: "login-denied", reason: "no-workspace" };
        },
        async listWorkspaces() {
          return { workspaces: [], canCreate: false };
        },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() {
          return { kind: "forbidden" };
        },
        async resolveRenewalScope() {
          return { kind: "forbidden" };
        },
        async switchWorkspace() {
          return { kind: "drift" };
        },
      },
    });

    const response = await app.fetch(
      new Request("http://localhost/api/session/switch-workspace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceSlug: "drifted-ws" }),
      }),
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "workspace-user-drift" },
    });
    expect(adapterCalled).toBe(false);
  });

  test.each([
    ["非网络错误", Object.assign(new TypeError("sensitive-user-token-abc"), { name: "fixture-raw-error-name" }), undefined],
    ["上游状态错误", new OidcUpstreamError({ reason: "upstream_status", upstreamStatus: 503 }), {
      reason: "upstream_status", upstreamStatus: 503,
    }],
  ] as const)("IdP 换票%s时返回脱敏的 502", async (_label, upstreamError, details) => {
    const logs: string[] = [];
    const originalConsoleError = console.error;
    const originalConsoleLog = console.log;
    console.error = (...args: unknown[]) => {
      logs.push(Bun.inspect(args));
    };
    console.log = (...args: unknown[]) => {
      logs.push(Bun.inspect(args));
    };

    const useSensitiveUser: MiddlewareHandler<AppBindings> = async (c, next) => {
      c.set("user", { ...testUser, rawToken: "sensitive-user-token-abc" });
      await next();
    };

    try {
      const app = createApp({
        requireUser: () => useSensitiveUser,
        idpTokenScopeAdapter: {
          async updateUserScope() {
            throw upstreamError;
          },
        },
        workspaceScope: {
          async getDefaultScope() {
            return { kind: "login-denied", reason: "no-workspace" };
          },
          async listWorkspaces() {
            return { workspaces: [], canCreate: false };
          },
          async hasCurrentAdminScope() { return false; },
          async resolveCollaborationScope() {
            return { kind: "forbidden" };
          },
          async switchWorkspace() {
            return { kind: "switched", scope: { db: "ws_recent", ac: "admin" } };
          },
        },
      });

      const response = await app.fetch(
        new Request("http://localhost/api/session/switch-workspace", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workspaceSlug: "recent" }),
        }),
      );

      expect(response.status).toBe(502);
      const body: unknown = await response.json();
      expect(body).toEqual({ error: {
        code: "idp-scope-exchange-failed",
        message: "IdP token scope exchange failed",
        ...(details === undefined ? {} : { details }),
      } });
      const output = JSON.stringify({ logs, body });
      expect(output.includes("sensitive-user-token-abc")).toBe(false);
      expect(output.includes("fixture-raw-error-name")).toBe(false);
    } finally {
      console.error = originalConsoleError;
      console.log = originalConsoleLog;
    }
  });

  test("security audit: drift and forbidden errors do not leak token or secrets in logs", async () => {
    const logs: unknown[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args);
    };

    try {
      const app = createApp({
        requireUser: () => useTestUser,
        workspaceScope: {
          async getDefaultScope() {
            return { kind: "login-denied", reason: "no-workspace" };
          },
          async listWorkspaces() {
            return { workspaces: [], canCreate: false };
          },
          async hasCurrentAdminScope() { return false; },
          async resolveCollaborationScope() {
            return { kind: "forbidden" };
          },
          async switchWorkspace() {
            return { kind: "drift" };
          },
        },
      });

      const response = await app.fetch(
        new Request("http://localhost/api/session/switch-workspace", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sensitive-user-token-abc",
          },
          body: JSON.stringify({ workspaceSlug: "drifted-ws" }),
        }),
      );

      expect(response.status).toBe(409);
      const logText = JSON.stringify(logs);
      expect(logText).not.toContain("sensitive-user-token-abc");
    } finally {
      console.error = originalConsoleError;
    }
  });
});

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "ES256", typ: "JWT" })}.${encode(payload)}.fixture-signature`;
}

const ADMIN_EXP = Math.floor(Date.now() / 1000) + 600;

function userWithClaims(raw: Record<string, unknown>): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    c.set("user", { ...testUser, raw });
    await next();
  };
}

type CollaborationResult = Awaited<ReturnType<WorkspaceScopeModule["resolveCollaborationScope"]>>;

function collaborationApp(options: {
  raw: Record<string, unknown>;
  result?: CollaborationResult;
  issued?: Record<string, unknown>;
  exchangeError?: OidcUpstreamError;
}) {
  const resolveCalls: unknown[] = [];
  const switchCalls: unknown[] = [];
  const adapterCalls: Array<{ subjectToken: string; scope: SurrealTokenScope }> = [];
  const app = createApp({
    requireUser: () => userWithClaims(options.raw),
    idpTokenScopeAdapter: {
      async updateUserScope(input) {
        adapterCalls.push(input);
        if (options.exchangeError) throw options.exchangeError;
        return {
          accessToken: unsignedJwt(
            options.issued ?? { sub: "user-123", db: input.scope.db, ac: input.scope.ac, exp: ADMIN_EXP },
          ),
          expiresIn: 300,
        };
      },
    },
    workspaceScope: {
      async getDefaultScope() {
        return { kind: "login-denied", reason: "no-workspace" };
      },
      async listWorkspaces() {
        return { workspaces: [], canCreate: false };
      },
      async switchWorkspace(input) {
        switchCalls.push(input);
        return { kind: "switched", scope: { db: "ws_recent", ac: "admin" } };
      },
      async hasCurrentAdminScope() { return false; },
      async resolveCollaborationScope(input) {
        resolveCalls.push(input);
        return options.result ?? { kind: "participant", scope: { db: "ws_recent", ac: "participant" } };
      },
    },
  });
  const post = (path: string, body: unknown) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { post, resolveCalls, switchCalls, adapterCalls };
}

const ADMIN_RAW = { ac: "admin", db: "ws_recent", exp: ADMIN_EXP, RL: ["Owner"] };

describe("session collaboration scope", () => {
  test("降级换票超时返回既有 502 错误码和归一化原因", async () => {
    const harness = collaborationApp({
      raw: ADMIN_RAW,
      exchangeError: new OidcUpstreamError({ reason: "timeout" }),
    });

    const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "idp-scope-exchange-failed", details: { reason: "timeout" } },
    });
  });

  test("downgrades a workspace admin to a same-subject participant token for the selected workspace", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW });

    const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, expiresIn: 300 });
    expect(harness.resolveCalls).toEqual([{ subject: "user-123", workspaceSlug: "recent" }]);
    expect(harness.adapterCalls).toEqual([
      { subjectToken: "test-token", scope: { db: "ws_recent", ac: "participant" } },
    ]);
    expect(harness.switchCalls).toEqual([]);
  });

  test("accepts dbName target with the same shape as switch-workspace", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW });

    const response = await harness.post("/api/session/collaboration-scope", { dbName: "ws_recent" });

    expect(response.status).toBe(200);
    expect(harness.resolveCalls).toEqual([{ subject: "user-123", dbName: "ws_recent" }]);
  });

  test("rejects requests for any access other than participant without exchanging", async () => {
    for (const raw of [ADMIN_RAW, { ...ADMIN_RAW, ac: "participant", RL: ["Editor"] }]) {
      for (const ac of ["admin", "owner", null]) {
        const harness = collaborationApp({ raw });
        const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent", ac });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: "collaboration-scope-access-invalid" } });
        expect(harness.resolveCalls).toEqual([]);
        expect(harness.adapterCalls).toEqual([]);
      }
    }
  });

  test("a participant token can only ever receive participant scope", async () => {
    const harness = collaborationApp({ raw: { ...ADMIN_RAW, ac: "participant", RL: ["Editor"] } });

    const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });

    expect(response.status).toBe(200);
    expect(harness.adapterCalls.map((call) => call.scope.ac)).toEqual(["participant"]);
  });

  test("returns 409 when no live human user row matches the subject", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW, result: { kind: "member-missing" } });

    const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "collaboration-member-missing" } });
    expect(harness.adapterCalls).toEqual([]);
  });

  test("returns 403 for inaccessible workspaces", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW, result: { kind: "forbidden" } });

    const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });

    expect(response.status).toBe(403);
    expect(harness.adapterCalls).toEqual([]);
  });

  test("refuses to exchange for a workspace other than the token's current db", async () => {
    for (const raw of [
      { ...ADMIN_RAW, db: "ws_other" },
      { ...ADMIN_RAW, db: undefined },
      { ...ADMIN_RAW, ac: "content_reader" },
      { ...ADMIN_RAW, ac: undefined },
    ]) {
      const harness = collaborationApp({ raw });
      const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "collaboration-scope-workspace-not-selected" } });
      expect(harness.adapterCalls).toEqual([]);
    }
  });

  test("requires a workspace target", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW });

    const response = await harness.post("/api/session/collaboration-scope", {});

    expect(response.status).toBe(400);
    expect(harness.resolveCalls).toEqual([]);
  });

  test("rejects IdP tokens that extend expiry or change sub/db/ac", async () => {
    for (const issued of [
      { sub: "user-123", db: "ws_recent", ac: "participant", exp: ADMIN_EXP + 1 },
      { sub: "someone-else", db: "ws_recent", ac: "participant", exp: ADMIN_EXP },
      { sub: "user-123", db: "ws_other", ac: "participant", exp: ADMIN_EXP },
      { sub: "user-123", db: "ws_recent", ac: "admin", exp: ADMIN_EXP },
      { sub: "user-123", db: "ws_recent", ac: "participant" },
    ]) {
      const harness = collaborationApp({ raw: ADMIN_RAW, issued });
      const response = await harness.post("/api/session/collaboration-scope", { workspaceSlug: "recent" });
      expect(response.status).toBe(502);
      expect(JSON.stringify(await response.json())).not.toContain("fixture-signature");
    }
  });

  test("default switch-workspace for admins still issues ac=admin", async () => {
    const harness = collaborationApp({ raw: ADMIN_RAW });

    const response = await harness.post("/api/session/switch-workspace", { workspaceSlug: "recent" });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(harness.adapterCalls).toEqual([
      { subjectToken: "test-token", scope: { db: "ws_recent", ac: "admin" } },
    ]);
    expect(harness.resolveCalls).toEqual([]);
  });
});


const renewUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("user", { ...testUser, raw: { iss: "test-issuer", exp: Math.floor(Date.now() / 1000) + 3600 } });
  await next();
};

const renewJwt = (claims: Record<string, unknown>): string => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256" })}.${encode(claims)}.sig`;
};

const validRenewedToken = (db: string, ac: string) => renewJwt({
  sub: "user-123", iss: "test-issuer", ns: "main", RL: [ac === "admin" ? "Owner" : "Editor"], db, ac, exp: Math.floor(Date.now() / 1000) + 3500,
});

function renewScopeApp(result: unknown, adapter?: IdpTokenScopeAdapter) {
  return createApp({
    renewal: { enabled: async () => true, verify: async token => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) },
    requireUser: () => renewUser,
    idpTokenScopeAdapter: adapter ?? {
      async updateUserScope() {
        return { accessToken: validRenewedToken("ws_target", "admin"), expiresIn: 3500 };
      },
    },
    workspaceScope: {
      async getDefaultScope() { return { kind: "login-denied", reason: "no-workspace" }; },
      async listWorkspaces() { return { workspaces: [], canCreate: false }; },
      async hasCurrentAdminScope() { return false; },
      async resolveCollaborationScope() { return { kind: "forbidden" }; },
      async resolveRenewalScope() { return result as never; },
      async switchWorkspace() { return { kind: "forbidden" }; },
    },
  });
}

const postRenew = (app: ReturnType<typeof createApp>, body: unknown) => app.fetch(new Request("http://localhost/api/session/renew-scope", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}));

describe("session renew-scope（静默续期只读重签）", () => {
  test("成功：保留成员真实 admin 角色签发并返回票", async () => {
    const app = renewScopeApp({ kind: "active", scope: { db: "ws_target", ac: "admin" } });
    const response = await postRenew(app, { dbName: "ws_target" });
    expect(response.status).toBe(200);
    const json = await response.json() as { ok: boolean; accessToken: string };
    expect(json.ok).toBe(true);
    expect(json.accessToken).toContain(".");
  });

  test("participant 成员不升级为 admin", async () => {
    const app = createApp({
      renewal: { enabled: async () => true, verify: async token => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) },
    requireUser: () => renewUser,
      idpTokenScopeAdapter: {
        async updateUserScope() {
          return { accessToken: validRenewedToken("ws_target", "participant"), expiresIn: 3500 };
        },
      },
      workspaceScope: {
        async getDefaultScope() { return { kind: "login-denied", reason: "no-workspace" }; },
        async listWorkspaces() { return { workspaces: [], canCreate: false }; },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() { return { kind: "forbidden" }; },
        async resolveRenewalScope() { return { kind: "active", scope: { db: "ws_target", ac: "participant" } }; },
        async switchWorkspace() { return { kind: "forbidden" }; },
      },
    });
    const response = await postRenew(app, { dbName: "ws_target" });
    expect(response.status).toBe(200);
  });

  test("签发参数覆盖在任何查找前被拒（ac/RL/db/claims）", async () => {
    let called = 0;
    const app = createApp({
      renewal: { enabled: async () => true, verify: async token => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) },
    requireUser: () => renewUser,
      idpTokenScopeAdapter: { async updateUserScope() { called++; throw new Error("unexpected"); } },
      workspaceScope: {
        async getDefaultScope() { return { kind: "login-denied", reason: "no-workspace" }; },
        async listWorkspaces() { return { workspaces: [], canCreate: false }; },
        async hasCurrentAdminScope() { return false; },
        async resolveCollaborationScope() { return { kind: "forbidden" }; },
        async resolveRenewalScope() { called++; return { kind: "forbidden" }; },
        async switchWorkspace() { return { kind: "forbidden" }; },
      },
    });
    for (const extra of [{ ac: "admin" }, { RL: ["Owner"] }, { claims: { db: "x" } }, { db: "ws_x" }, { ns: "main" }]) {
      const response = await postRenew(app, { dbName: "ws_target", ...extra });
      expect(response.status).toBe(400);
    }
    expect(called).toBe(0);
  });

  test("silent renewal verifies the selected Viewer role while keeping the administrator identity", async () => {
    const scope = { kind: "active", scope: { db: "ws_target", ac: "admin", viewerPolicy: true, workspaceReadOnly: true } };
    const viewer = renewJwt({ sub: "user-123", iss: "test-issuer", ns: "main", RL: ["Viewer"], db: "ws_target",
      ac: "admin", exp: Math.floor(Date.now() / 1000) + 3500 });
    const valid = renewScopeApp(scope, { async updateUserScope() { return { accessToken: viewer, expiresIn: 3500 }; } });
    expect((await postRenew(valid, { dbName: "ws_target" })).status).toBe(200);
    expect((await postRenew(renewScopeApp(scope), { dbName: "ws_target" })).status).toBe(502);
  });

  test("缺 dbName 400", async () => {
    const app = renewScopeApp({ kind: "forbidden" });
    expect((await postRenew(app, {})).status).toBe(400);
  });

  test("forbidden → 403 workspace-forbidden；member-missing → 409", async () => {
    expect((await postRenew(renewScopeApp({ kind: "forbidden" }), { dbName: "ws_x" })).status).toBe(403);
    expect((await postRenew(renewScopeApp({ kind: "member-missing" }), { dbName: "ws_x" })).status).toBe(409);
  });

  test("签发票声明与 scope 不符（sub/db/ac 错位或 exp 倒退）→ 502 不下发", async () => {
    const bad = renewJwt({ sub: "user-123", db: "ws_other", ac: "admin", exp: Math.floor(Date.now() / 1000) + 3500 });
    const app = renewScopeApp({ kind: "active", scope: { db: "ws_target", ac: "admin" } }, {
      async updateUserScope() { return { accessToken: bad, expiresIn: 3500 }; },
    });
    expect((await postRenew(app, { dbName: "ws_target" })).status).toBe(502);
  });

  test("IdP 兑换失败 → 映射错误不下发", async () => {
    const app = renewScopeApp({ kind: "active", scope: { db: "ws_target", ac: "admin" } }, {
      async updateUserScope() { throw new OidcUpstreamError({ reason: "upstream_status", upstreamStatus: 500 }); },
    });
    const response = await postRenew(app, { dbName: "ws_target" });
    expect(response.status).toBeGreaterThanOrEqual(500);
  });
});

test("续期开关实时往返、no-store；关闭时不触发鉴权", async () => {
  let on = false;
  let auth = 0;
  const app = createApp({ renewal: { enabled: async () => on }, requireUser: () => async (c) => {
    auth++; return c.json({error:"synthetic"}, 401);
  }});
  for (const value of [false,true,false]) {
    on = value;
    const res = await app.fetch(new Request("http://localhost/api/session/renewal-config"));
    expect(await res.json()).toEqual({enabled:value});
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await postRenew(app, {dbName:"ws_target"})).status).toBe(value ? 401 : 403);
  }
  expect(auth).toBe(1);
});

test("续期：限频、超时、上游故障与拒绝可区分", async () => {
  for (const [detail, expected] of [
    [{reason:"upstream_status",upstreamStatus:429},429], [{reason:"timeout"},504],
    [{reason:"network"},503], [{reason:"upstream_status",upstreamStatus:503},503],
    [{reason:"upstream_status",upstreamStatus:403},403],
  ] as const) {
    const app = renewScopeApp({kind:"active",scope:{db:"ws_target",ac:"participant"}}, {
      async updateUserScope() { throw new OidcUpstreamError(detail); },
    });
    expect((await postRenew(app,{dbName:"ws_target"})).status).toBe(expected);
  }
});

test("续期：IdP 扩大角色、串 issuer/namespace 或返回过期票，零票交付", async () => {
  const valid = { sub:"user-123", iss:"test-issuer", ns:"main", db:"ws_target", ac:"participant", RL:["Editor"], exp:Math.floor(Date.now()/1000)+300 };
  for (const claims of [{RL:["Editor","Owner"]},{RL:["Owner"]},{iss:"other"},{ns:"other"},{exp:0}]) {
    const app = renewScopeApp({kind:"active",scope:{db:"ws_target",ac:"participant"}}, {
      async updateUserScope() { return {accessToken:renewJwt({...valid,...claims}),expiresIn:300}; },
    });
    const result = await postRenew(app,{dbName:"ws_target"});
    expect(result.status).toBe(502);
    expect(await result.json()).not.toHaveProperty("accessToken");
  }
});
