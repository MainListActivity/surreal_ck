import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { createApp } from "../app";
import type { AppBindings } from "../hono-types";
import type {
  AddMemberInput,
  AddMemberResult,
  MemberManager,
  RemoveMemberInput,
  RemoveMemberResult,
  UpdateMemberRoleInput,
  UpdateMemberRoleResult,
} from "../workspaces/member-manager";
import { createMemberManager } from "../workspaces/member-manager";

const testUser = {
  subject: "admin-sub",
  email: "admin@example.test",
  raw: {},
  rawToken: "test-token",
};

const useTestUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("user", testUser);
  await next();
};

type StubCalls = {
  add: AddMemberInput[];
  update: UpdateMemberRoleInput[];
  remove: RemoveMemberInput[];
};

function stubManager(handlers: {
  add?: (input: AddMemberInput) => AddMemberResult;
  update?: (input: UpdateMemberRoleInput) => UpdateMemberRoleResult;
  remove?: (input: RemoveMemberInput) => RemoveMemberResult;
}): { manager: MemberManager; calls: StubCalls } {
  const calls: StubCalls = { add: [], update: [], remove: [] };
  return {
    calls,
    manager: {
      async resendActivation() { return { kind: "accepted" }; },
      async addMember(input) {
        calls.add.push(input);
        return handlers.add?.(input) ?? { kind: "added" };
      },
      async updateMemberRole(input) {
        calls.update.push(input);
        return handlers.update?.(input) ?? { kind: "updated" };
      },
      async removeMember(input) {
        calls.remove.push(input);
        return handlers.remove?.(input) ?? { kind: "removed" };
      },
    },
  };
}

function appWith(manager: MemberManager, requireUser = () => useTestUser) {
  return createApp({ memberManager: manager, requireUser });
}

test.each([
  { method: "POST", path: "/member-id/resend-activation", body: undefined },
  { method: "POST", path: "", body: { email: "newbie@example.test", isAdmin: true } },
  { method: "PATCH", path: "/member-id", body: { isAdmin: true } },
  { method: "DELETE", path: "/member-id", body: undefined },
])("JJI-016 $method 成员接口拒绝目标工作区中的普通成员，且不会写入", async ({ method, path, body }) => {
  const databases: string[] = [];
  const memberManager = createMemberManager({
    async getDbSession(database) {
      databases.push(database);
      return {
        async query(sql, params) {
          if (database === "_system" && sql.startsWith("SELECT id, db_name, status FROM workspace")) {
            expect(params).toEqual({ slug: "acme" });
            return [[{ id: "workspace:acme", db_name: "ws_acme", status: "active" }]];
          }
          if (database === "ws_acme" && sql.startsWith("SELECT is_admin FROM user")) {
            expect(params).toEqual({ callerSubject: "member-sub" });
            expect(sql).toContain("kind = 'human'");
            expect(sql).toContain("disabled_at = NONE");
            return [[{ is_admin: false }]];
          }
          throw new Error(`成员写入校验前不应执行查询：${sql}`);
        },
      };
    },
  });
  const app = appWith(memberManager, () => async (c, next) => {
    c.set("user", {
      subject: "member-sub",
      rawToken: "test-token",
      raw: { sub: "member-sub", db: "ws_other", ac: "admin" },
    });
    await next();
  });

  const response = await app.request(`/api/workspaces/acme/members${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: "member-admin-forbidden" } });
  expect(databases).toEqual(["_system", "ws_acme"]);
});

describe("POST /api/workspaces/:slug/members", () => {
  test("requires OIDC", async () => {
    const { manager, calls } = stubManager({});
    const app = createApp({ memberManager: manager });

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "newbie@example.test" }),
      }),
    );

    expect(response.status).toBe(401);
    expect(calls.add).toEqual([]);
  });

  test("pre-creates a member from the caller's OIDC subject and the slug", async () => {
    const { manager, calls } = stubManager({});
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "Newbie@Example.test", displayName: "New Bie", isAdmin: true }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls.add).toEqual([
      { callerSubject: "admin-sub", slug: "acme", email: "newbie@example.test", displayName: "New Bie", isAdmin: true },
    ]);
  });

  test("passes a one-time activation URL through without transforming it", async () => {
    const activationUrl = "https://idp.example.test/t/ck/activate-account?token=fixture";
    const { manager } = stubManager({ add: () => ({ kind: "added", activationUrl, accountState: "new" }) });
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "newbie@example.test" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, activation_url: activationUrl });
  });

  test("rejects a missing or invalid email with 400 before touching the manager", async () => {
    const { manager, calls } = stubManager({});
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "No Email" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "member-email-invalid" } });
    expect(calls.add).toEqual([]);
  });

  test("maps forbidden to 403", async () => {
    const { manager } = stubManager({ add: () => ({ kind: "forbidden" }) });
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "newbie@example.test" }),
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "member-admin-forbidden" } });
  });

  test("maps workspace-not-found to 404", async () => {
    const { manager } = stubManager({ add: () => ({ kind: "workspace-not-found" }) });
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/ghost/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "newbie@example.test" }),
      }),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "workspace-not-found" } });
  });
});

describe("PATCH /api/workspaces/:slug/members/:userId", () => {
  test("updates a member's role from isAdmin", async () => {
    const { manager, calls } = stubManager({});
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members/member-id", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isAdmin: true }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls.update).toEqual([
      { callerSubject: "admin-sub", slug: "acme", userId: "member-id", isAdmin: true },
    ]);
  });

  test("rejects a non-boolean isAdmin with 400", async () => {
    const { manager, calls } = stubManager({});
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members/member-id", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "member-role-invalid" } });
    expect(calls.update).toEqual([]);
  });

  test("maps member-not-found to 404", async () => {
    const { manager } = stubManager({ update: () => ({ kind: "member-not-found" }) });
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members/ghost", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isAdmin: false }),
      }),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "member-not-found" } });
  });
});

describe("DELETE /api/workspaces/:slug/members/:userId", () => {
  test("soft-removes a member", async () => {
    const { manager, calls } = stubManager({});
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members/member-id", {
        method: "DELETE",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls.remove).toEqual([{ callerSubject: "admin-sub", slug: "acme", userId: "member-id" }]);
  });

  test("maps forbidden to 403", async () => {
    const { manager } = stubManager({ remove: () => ({ kind: "forbidden" }) });
    const app = appWith(manager);

    const response = await app.fetch(
      new Request("http://localhost/api/workspaces/acme/members/member-id", {
        method: "DELETE",
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "member-admin-forbidden" } });
  });
});

test("重发只接受当前成员编号，不返回激活链接，也不触发增删或角色写入", async () => {
  const { manager, calls } = stubManager({});
  const path = "/api/workspaces/acme/members/pending/resend-activation";
  expect((await createApp({ memberManager: manager }).request(path, { method: "POST" })).status).toBe(401);
  const response = await appWith(manager).request(path, { method: "POST" });
  expect(response.status).toBe(202);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ accepted: true });
  expect(calls).toEqual({ add: [], update: [], remove: [] });
});
