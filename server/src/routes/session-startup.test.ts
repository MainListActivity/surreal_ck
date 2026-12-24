import { describe, expect, mock, test } from "bun:test";
import type { SessionUser } from "@surreal-ck/shared";
import { env, overrideEnv } from "../env";
import { handleError } from "../middleware/error";
import { createSessionRoutes } from "./session";
import type { WorkspaceScopeModule } from "../workspaces/workspace-scope";

const path = "/api/session/startup-workspace";
const subject = "isolated-startup-user";
const exp = Math.floor(Date.now() / 1000) + 300;
const iss = "https://issuer.example.test";
const alpha = { slug: "alpha", name: "Alpha", dbName: "ws_alpha", role: "admin", lastSelectedAt: null } as const;
const beta = { slug: "beta", name: "Beta", dbName: "ws_beta", role: "participant", lastSelectedAt: null } as const;
const admin = { sub: subject, iss, exp, ns: "main", db: alpha.dbName, ac: "admin", RL: ["Owner"] };

function fixture({ raw = {}, members = [alpha], switchStatus = "switched", issueClaims = admin }: {
  raw?: Record<string, unknown>;
  members?: Array<typeof alpha | typeof beta>;
  switchStatus?: "switched" | "forbidden" | "drift";
  issueClaims?: Record<string, unknown>;
} = {}) {
  const caller: SessionUser = { subject, email: "member@example.test", rawToken: "local-verified-session", raw: { sub: subject, iss, exp, email_verified: true, ...raw } };
  const listWorkspaces = mock<WorkspaceScopeModule["listWorkspaces"]>(async () => ({ workspaces: members, canCreate: true }));
  const switchWorkspace = mock<WorkspaceScopeModule["switchWorkspace"]>(async ({ workspaceSlug }) => {
    if (switchStatus !== "switched") return { kind: switchStatus };
    const target = workspaceSlug === beta.slug ? beta : alpha;
    return { kind: "switched", scope: { db: target.dbName, ac: target.role } };
  });
  const resolveStartupChoice = mock<WorkspaceScopeModule["resolveStartupChoice"]>(async ({ dbName, workspaceSlug }) => {
    const found = members.find(member => member.dbName === dbName && member.slug === workspaceSlug);
    return found ? { kind: "active", scope: { db: found.dbName, ac: found.role } } : { kind: "forbidden" };
  });
  const inspectPendingInvite = mock<NonNullable<WorkspaceScopeModule["inspectPendingInvite"]>>(async () => "pending");
  const readMember = mock(async ({ dbName }: { dbName: string }): Promise<"admin" | "participant" | "removed" | "unknown"> =>
    dbName === beta.dbName ? "participant" : "admin");
  const issue = mock(async (_input: unknown) => ({ accessToken: "local-issued-scope", expiresIn: 300 }));
  const verify = mock(async (_token: string) => issueClaims);
  const routes = createSessionRoutes({ listWorkspaces, switchWorkspace, resolveStartupChoice, inspectPendingInvite } as WorkspaceScopeModule,
    { updateUserScope: issue }, () => async (c, next) => {
      if (c.req.header("Authorization") !== "Bearer local-verified-session") return c.json({ error: "denied" }, 401);
      c.set("user", caller);
      return next();
    }, { verify }, readMember).onError(handleError);
  const post = (data: unknown, auth = true, suffix = "") => routes.request(path + suffix, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth && { Authorization: "Bearer local-verified-session" }) },
    body: JSON.stringify(data),
  });
  return { post, listWorkspaces, switchWorkspace, resolveStartupChoice, inspectPendingInvite, issue, readMember, verify, caller };
}

describe("authenticated workspace startup", () => {
  test("same workspace startup renews when the database role changes, not merely for the same Viewer role", async () => {
    const old = { DEPLOYMENT_MODE: env.DEPLOYMENT_MODE, EXPIRED_WORKSPACE_VIEWER: env.EXPIRED_WORKSPACE_VIEWER,
      EXPIRED_WORKSPACE_VIEWER_SLUGS: env.EXPIRED_WORKSPACE_VIEWER_SLUGS };
    overrideEnv({ DEPLOYMENT_MODE: "saas", EXPIRED_WORKSPACE_VIEWER: "on", EXPIRED_WORKSPACE_VIEWER_SLUGS: alpha.slug });
    try {
      const viewer = { db: alpha.dbName, ac: "admin" as const, viewerPolicy: true as const, workspaceReadOnly: true as const };
      const f = fixture({ raw: admin, issueClaims: { ...admin, RL: ["Viewer"] } });
      f.resolveStartupChoice.mockImplementation(async () => ({ kind: "active", scope: viewer }));
      f.switchWorkspace.mockImplementation(async () => ({ kind: "switched", scope: viewer }));
      const reply = await f.post({ workspaceSlug: alpha.slug });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toMatchObject({ kind: "selected", ticket: { accessToken: "local-issued-scope" } });
      expect(f.issue).toHaveBeenCalledTimes(1);
      const same = fixture({ raw: { ...admin, RL: ["Viewer"] } });
      same.resolveStartupChoice.mockImplementation(async () => ({ kind: "active", scope: viewer }));
      const selected = await same.post({ workspaceSlug: alpha.slug });
      expect(selected.status).toBe(200);
      expect(await selected.json()).toMatchObject({ kind: "selected", ticket: null });
      expect(same.issue).not.toHaveBeenCalled();
      const unknown = fixture({ raw: { ...admin, RL: ["Viewer"] } });
      unknown.resolveStartupChoice.mockImplementation(async () => ({ kind: "forbidden" }));
      expect((await unknown.post({ workspaceSlug: alpha.slug })).status).toBe(503);
      expect(unknown.issue).not.toHaveBeenCalled();
    } finally { overrideEnv(old); }
  });

  test("session → own list → fresh selected membership → scope and signature; no other workspace in response or cache", async () => {
    const f = fixture();
    const reply = await f.post({});
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("private, no-store");
    expect(reply.headers.get("server-timing")).toMatch(/^origin;dur=\d+\.\d$/);
    expect(await reply.json()).toEqual({ kind: "selected", target: alpha, ticket: { accessToken: "local-issued-scope", expiresIn: 300 } });
    expect(f.listWorkspaces).toHaveBeenCalledWith({ subject, email: f.caller.email });
    expect(f.switchWorkspace).toHaveBeenCalledWith({ subject, email: f.caller.email, emailVerified: true, workspaceSlug: "alpha" });
    expect(f.issue).toHaveBeenCalledWith({ subjectToken: f.caller.rawToken, scope: { db: alpha.dbName, ac: "admin" } });
    expect(f.verify).toHaveBeenCalledWith("local-issued-scope");
  });

  test("explicit authorized cross-workspace participant uses verified server role and only that target", async () => {
    const f = fixture({ members: [alpha, beta], raw: admin, issueClaims: { ...admin, db: beta.dbName, ac: "participant", RL: ["Editor"] } });
    const reply = await f.post({ workspaceSlug: beta.slug });
    expect(reply.status).toBe(200);
    expect((await reply.json()).target).toEqual(beta);
    expect(f.resolveStartupChoice).not.toHaveBeenCalled();
    expect(f.issue).toHaveBeenCalledWith({ subjectToken: f.caller.rawToken, scope: { db: beta.dbName, ac: "participant" } });
  });

  test("already scoped: current membership verified, no new ticket on same scope", async () => {
    const f = fixture({ raw: admin });
    const reply = await f.post({});
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ kind: "selected", target: alpha, ticket: null });
    expect(f.readMember).toHaveBeenCalledWith({ subject, dbName: alpha.dbName, namespace: "main" });
    expect(f.issue).not.toHaveBeenCalled();
    // 库内读不到成员且绑定复核也失败（已非成员）才拒绝
    f.readMember.mockImplementation(async () => "removed");
    f.switchWorkspace.mockImplementation(async () => ({ kind: "forbidden" }));
    expect((await f.post({})).status).toBe(403);
    expect(f.issue).not.toHaveBeenCalled();
  });

  test("missing identity, removed workspace, stale local membership, and empty list never mint", async () => {
    const f = fixture({ members: [] });
    const unauthenticated = await f.post({}, false);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe("private, no-store");
    expect(f.listWorkspaces).not.toHaveBeenCalled();
    expect((await f.post({ workspaceSlug: alpha.slug })).status).toBe(403);
    expect(await (await f.post({})).json()).toEqual({ kind: "empty", canCreate: true });
    expect(f.switchWorkspace).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
    for (const switchStatus of ["forbidden", "drift"] as const) {
      const blocked = fixture({ switchStatus });
      const reply = await blocked.post({ workspaceSlug: alpha.slug });
      expect(reply.status).toBe(switchStatus === "forbidden" ? 403 : 409);
      expect(reply.headers.get("cache-control")).toBe("private, no-store");
      expect(blocked.issue).not.toHaveBeenCalled();
    }
  });

  test("invalid or empty explicit target and caller-controlled scope fields never fall back", async () => {
    const f = fixture();
    // 未知字段（含 subject/db/ac 等客户端附带字段）不再因此返回 400，而是被忽略，见下方前后兼容用例。
    for (const bad of [null, [], { workspaceSlug: "" }, { workspaceSlug: null },
      { workspaceSlug: "alpha", listOnly: true }, { listOnly: false }, { listOnly: 1 }]) {
      expect((await f.post(bad)).status).toBe(400);
    }
    expect((await f.post({}, true, "?workspaceSlug=beta")).status).toBe(400);
    expect(f.listWorkspaces).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });

  test("reject mismatch on subject, issuer, namespace, database, role or expiration without returning a ticket", async () => {
    for (const patch of [
      { sub: "other" }, { iss: "https://unrelated.example.test" }, { ns: "company" }, { db: beta.dbName },
      { ac: "participant" }, { RL: ["Owner", "Editor"] }, { exp: exp + 1 }, { exp: exp - 500 }, { exp: null },
    ]) {
      const f = fixture({ issueClaims: { ...admin, ...patch } });
      const reply = await f.post({});
      expect(reply.status).toBe(502);
      expect((await reply.json()).error.code).toBe("workspace-startup-token-invalid");
    }
  });

  test("a role change while the IdP was signing prevents delivery of the stale ticket", async () => {
    const f = fixture();
    f.readMember.mockImplementationOnce(async () => "participant");
    const reply = await f.post({});
    expect(f.issue).toHaveBeenCalledTimes(1);
    expect(reply.status).toBe(403);
    expect(JSON.stringify(await reply.json())).not.toContain("local-issued-scope");
  });

  test("multi-workspace response returns only this subject's verified choices; no ticket or last selection write", async () => {
    const f = fixture({ members: [alpha, beta] });
    const reply = await f.post({});
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("private, no-store");
    expect(await reply.json()).toEqual({ kind: "choices", workspaces: [alpha, beta] });
    expect(f.resolveStartupChoice.mock.calls.map(([input]) => input)).toEqual([
      { subject, dbName: alpha.dbName, workspaceSlug: alpha.slug },
      { subject, dbName: beta.dbName, workspaceSlug: beta.slug },
    ]);
    expect(f.switchWorkspace).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });

  test("角色漂移标 unverifiable、成员缺失标 inactive，不再隐藏也不拖垮名单", async () => {
    const f = fixture({ members: [alpha, beta] });
    // alpha 核验角色与登记角色不符（participant≠admin）→ unverifiable；beta 正常
    f.resolveStartupChoice.mockImplementation(async ({ dbName }) => dbName === alpha.dbName
      ? { kind: "active", scope: { db: alpha.dbName, ac: "participant" } }
      : { kind: "active", scope: { db: beta.dbName, ac: "participant" } });
    const first = await (await f.post({ listOnly: true })).json();
    expect(first.kind).toBe("choices");
    expect(first.workspaces.find((w) => w.slug === "alpha")?.availability).toBe("unverifiable");
    expect(first.workspaces.find((w) => w.slug === "beta")?.availability).toBeUndefined();
    // member-missing（登记有效、库内已停用/不存在）→ inactive，仍展示
    f.resolveStartupChoice.mockImplementation(async () => ({ kind: "member-missing" }));
    const second = await (await f.post({ listOnly: true })).json();
    expect(second.workspaces.every((w) => w.availability === "inactive")).toBe(true);
    expect(f.switchWorkspace).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });

  test("待加入行用已核邮箱只读确认，不误走已绑定主体证明，名单不写数据", async () => {
    const pendingInvite = { slug: "gamma", name: "Gamma", dbName: "ws_gamma", role: "participant", lastSelectedAt: null, pending: true } as const;
    const f = fixture({ members: [alpha, pendingInvite as unknown as typeof alpha] });
    const reply = await f.post({ listOnly: true });
    expect(reply.status).toBe(200);
    const body = await reply.json();
    expect(body.kind).toBe("choices");
    const row = body.workspaces.find((w) => w.slug === "gamma");
    expect(row?.pending).toBe(true);
    expect(f.inspectPendingInvite).toHaveBeenCalledWith({
      subject, email: f.caller.email, emailVerified: true, dbName: pendingInvite.dbName, workspaceSlug: pendingInvite.slug,
    });
    // 待加入行只用待绑定证明，不误用仅按 subject 的已绑定证明。
    expect(f.resolveStartupChoice.mock.calls.map(([input]) => input.dbName)).not.toContain("ws_gamma");
    expect(f.switchWorkspace).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });

  test("单库读取失败标 unverifiable 不拖垮整份名单", async () => {
    const f = fixture({ members: [alpha, beta] });
    f.resolveStartupChoice.mockImplementationOnce(async () => { throw new Error("local fixture error"); });
    const reply = await f.post({});
    expect(reply.status).toBe(200);
    expect(reply.headers.get("server-timing")).toMatch(/^origin;dur=\d+\.\d$/);
    const body = await reply.json();
    expect(body.kind).toBe("choices");
    expect(body.workspaces.find((w) => w.slug === "alpha")?.availability).toBe("unverifiable");
    expect(body.workspaces.find((w) => w.slug === "beta")?.availability).toBeUndefined();
    expect(f.switchWorkspace).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });
});

test("单行重查只读本人这一项，其他库不探测、不签票、不选库", async () => {
  const f = fixture({ members: [alpha, beta] });
  for (const phase of ["temporary", "inactive", "recovered"] as const) {
    f.resolveStartupChoice.mockImplementation(async ({ dbName, workspaceSlug, subject: claimant }) => {
      expect([dbName, workspaceSlug, claimant]).toEqual([beta.dbName, beta.slug, subject]);
      if (phase === "temporary") throw new Error("temporary");
      if (phase === "inactive") return { kind: "member-missing" };
      return { kind: "active", scope: { db: beta.dbName, ac: beta.role } };
    });
    const response = await f.post({ recheckSlug: beta.slug });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ kind: "choices", workspaces: [
      phase === "recovered" ? beta : { ...beta, availability: phase === "inactive" ? "inactive" : "unverifiable" },
    ] });
  }
  expect(f.resolveStartupChoice).toHaveBeenCalledTimes(3);
  expect(await (await f.post({ recheckSlug: "not-in-my-list" })).json()).toEqual({ kind: "choices", workspaces: [] });
  expect(f.resolveStartupChoice).toHaveBeenCalledTimes(3);
  expect(f.switchWorkspace).not.toHaveBeenCalled();
  expect(f.issue).not.toHaveBeenCalled();
  expect(f.verify).not.toHaveBeenCalled();
  for (const bad of [{ recheckSlug: "" }, { recheckSlug: beta.slug, listOnly: true }, { recheckSlug: beta.slug, workspaceSlug: beta.slug }])
    expect((await f.post(bad)).status).toBe(400);
});

test("直达时目标成员缺失，不管票有无目标 scope，都告知联系管理员而不是重试", async () => {
  for (const raw of [{}, admin]) {
    const f = fixture({ raw, switchStatus: "drift" });
    f.readMember.mockImplementation(async () => "unknown");
    f.resolveStartupChoice.mockImplementation(async () => ({ kind: "member-missing" }));
    const response = await f.post({ workspaceSlug: alpha.slug });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("workspace-membership-inactive");
    expect(f.issue).not.toHaveBeenCalled();
  }
});

test("登记待绑定时，停用/缺失与暂态无法核验也分别显示；两种票面均不签发", async () => {
  const pending = { ...alpha, pending: true } as const;
  for (const state of ["member-missing", "unverifiable"] as const) {
    for (const raw of [{}, admin]) {
      const f = fixture({ members: [pending, beta], raw, switchStatus: "drift" });
      f.inspectPendingInvite.mockImplementation(async () => state);
      f.readMember.mockImplementation(async () => "removed");
      const checked = await f.post({ recheckSlug: pending.slug });
      expect((await checked.json()).workspaces).toEqual([{
        ...pending, availability: state === "member-missing" ? "inactive" : "unverifiable",
      }]);
      expect(f.switchWorkspace).not.toHaveBeenCalled();
      const selected = await f.post({ workspaceSlug: pending.slug });
      expect(selected.status).toBe(state === "member-missing" ? 403 : 503);
      expect((await selected.json()).error.code).toBe(state === "member-missing"
        ? "workspace-membership-inactive" : "workspace-startup-membership-unavailable");
      expect(f.issue).not.toHaveBeenCalled();
    }
  }
});

test("首次默认直达只有一库但该库暂时不可读，返回可单独重查的一行而不是整页错误", async () => {
  for (const raw of [{}, admin]) {
    const f = fixture({ raw });
    f.readMember.mockImplementation(async () => "unknown");
    f.switchWorkspace.mockImplementation(async () => { throw new Error("temporary store failure"); });
    f.resolveStartupChoice.mockImplementation(async () => { throw new Error("temporary store failure"); });
    const reply = await f.post({});
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ kind: "choices", workspaces: [{ ...alpha, availability: "unverifiable" }] });
    expect(f.issue).not.toHaveBeenCalled();
  }
});

describe("startup-workspace ignores unknown request fields (forward/backward compatibility)", () => {
  const extras: Array<Record<string, unknown>> = [
    { futureHint: "v2" },
    { role: "owner" },
    { roles: ["admin"] },
    { userId: "other-user" },
    { subject: "other-subject" },
    { permissions: ["*"] },
    { isAdmin: true },
    { tenantId: "other-tenant" },
    { workspaceRole: "admin" },
    {
      futureHint: "v2", role: "owner", roles: ["admin"], userId: "other-user", subject: "other-subject",
      permissions: ["*"], isAdmin: true, tenantId: "other-tenant", workspaceRole: "admin", db: beta.dbName, ac: "admin",
    },
  ];
  const calls = (f: ReturnType<typeof fixture>) => [
    f.listWorkspaces.mock.calls, f.switchWorkspace.mock.calls, f.resolveStartupChoice.mock.calls,
    f.issue.mock.calls, f.readMember.mock.calls, f.verify.mock.calls,
  ].map(list => JSON.stringify(list));

  type Case = { name: string; make: () => ReturnType<typeof fixture>; body: Record<string, unknown>; status: number };
  const cases: Case[] = [
    { name: "default selection of the single authorized workspace", make: () => fixture(), body: {}, status: 200 },
    {
      name: "explicit authorized participant workspace uses the server-side role",
      make: () => fixture({ members: [alpha, beta], raw: admin, issueClaims: { ...admin, db: beta.dbName, ac: "participant", RL: ["Editor"] } }),
      body: { workspaceSlug: beta.slug }, status: 200,
    },
    { name: "list-only request", make: () => fixture({ members: [alpha, beta] }), body: { listOnly: true }, status: 200 },
    { name: "single-row recheck", make: () => fixture({ members: [alpha, beta] }), body: { recheckSlug: beta.slug }, status: 200 },
    { name: "explicit workspace not in the caller's list is forbidden", make: () => fixture(), body: { workspaceSlug: "gamma" }, status: 403 },
    { name: "switch refused as forbidden", make: () => fixture({ switchStatus: "forbidden" }), body: { workspaceSlug: alpha.slug }, status: 403 },
    { name: "switch refused as drift", make: () => fixture({ switchStatus: "drift" }), body: { workspaceSlug: alpha.slug }, status: 409 },
    { name: "empty membership list", make: () => fixture({ members: [] }), body: {}, status: 200 },
  ];

  for (const c of cases) {
    test(`${c.name}: extra role/user/permission fields give the identical status, body and authorization calls`, async () => {
      const base = c.make();
      const baseReply = await base.post(c.body);
      const baseBody = await baseReply.text();
      expect(baseReply.status).toBe(c.status);
      const baseCalls = calls(base);
      for (const extra of extras) {
        const f = c.make();
        const reply = await f.post({ ...c.body, ...extra });
        expect(reply.status).toBe(baseReply.status);
        expect(await reply.text()).toBe(baseBody);
        expect(reply.headers.get("cache-control")).toBe(baseReply.headers.get("cache-control"));
        expect(calls(f)).toEqual(baseCalls);
        // 附带的 subject 不会替换会话主体
        for (const [arg] of f.listWorkspaces.mock.calls) expect(arg.subject).toBe(subject);
        for (const [arg] of f.switchWorkspace.mock.calls) expect(arg.subject).toBe(subject);
      }
    });
  }

  test("unknown-only body still requires authentication before any lookup", async () => {
    const f = fixture();
    expect((await f.post({ role: "owner", subject: "other-subject" }, false)).status).toBe(401);
    expect(f.listWorkspaces).not.toHaveBeenCalled();
  });

  test("malformed JSON, non-object bodies, invalid known fields and query strings are still rejected", async () => {
    const f = fixture();
    for (const bad of [null, [], "alpha", 3, { workspaceSlug: "", role: "owner" }, { listOnly: false, isAdmin: true },
      { recheckSlug: "beta", listOnly: true, permissions: ["*"] }]) {
      expect((await f.post(bad)).status).toBe(400);
    }
    const malformed = await f.post(undefined);
    expect(malformed.status).toBe(400);
    expect((await f.post({ role: "owner" }, true, "?workspaceSlug=beta")).status).toBe(400);
    expect(f.listWorkspaces).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });
});
