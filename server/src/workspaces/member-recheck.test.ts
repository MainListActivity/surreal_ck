import { expect, mock, test } from "bun:test";
import { createSessionRoutes } from "../routes/session";
import { env } from "../env";
import { createMemberRecheckReader } from "./member-recheck";

const scope = { subject: "fixture-peer", namespace: env.SURREAL_NS, dbName: "ws_fixture_p2" };
const index = {
  subject: scope.subject, role: "participant", target: scope.dbName, status: "active",
};
const user = { subject: scope.subject, is_admin: false };

test("Hono 监管面和工作区现时资格一致才确认， drift、非本库、畸形回执不是撤权", async () => {
  const fixture = (indexResult: unknown, userResult: unknown) => {
    const system = mock(async (_sql: string, _params: unknown) => indexResult);
    const db = mock(async (_sql: string, _params: unknown) => userResult);
    const connect = mock(async (database: string) => ({ query: database === "_system" ? system : db }));
    return { system, db, connect, read: createMemberRecheckReader(connect) };
  };
  const current = fixture([[index]], [[user]]);
  expect(await current.read(scope)).toBe("participant");
  expect(current.connect.mock.calls).toEqual([["_system", scope.namespace], [scope.dbName, scope.namespace]]);
  expect(current.system.mock.calls[0]?.[0]).not.toMatch(/workspace_member_recheck|\bUPDATE\b|\bCREATE\b/iu);
  expect(current.system.mock.calls[0]?.[1]).toEqual({ subject: scope.subject, dbName: scope.dbName });
  expect(current.db.mock.calls[0]?.[1]).toEqual({ subject: scope.subject });

  expect(await fixture([[]], [[]]).read(scope)).toBe("removed");
  expect(await fixture([[]], [[user]]).read(scope)).toBe("unknown");
  expect(await fixture([[index]], [[{ ...user, is_admin: true }]]).read(scope)).toBe("unknown");
  expect(await fixture([[index]], [[]]).read(scope)).toBe("unknown");
  expect(await fixture([[{ ...index, target: "ws_other" }]], [[]]).read(scope)).toBe("unknown");
  expect(await fixture([[{ ...index, subject: "someone-else" }]], [[]]).read(scope)).toBe("unknown");
  expect(await fixture([null], [[]]).read(scope)).toBe("unknown");
  expect(await fixture([[]], [[null]]).read(scope)).toBe("unknown");

  const invalid = fixture([[]], [[]]);
  expect(await invalid.read({ ...scope, dbName: "_system" })).toBe("unknown");
  expect(await invalid.read({ ...scope, namespace: "wrong-namespace" })).toBe("unknown");
  expect(invalid.connect).not.toHaveBeenCalled();
});

test("只读接口不接受其他人或库的地址，不签到或替换票据；失败为 unknown", async () => {
  const issue = mock(() => { throw new Error("must not issue"); });
  const reader = mock(async (_scope: typeof scope) => "removed" as const);
  const routes = createSessionRoutes({} as never, { updateUserScope: issue } as never, () => async (c, next) => {
    if (!c.req.header("Authorization")) return c.json({ error: "missing" }, 401);
    c.set("user", { subject: scope.subject, email: "irrelevant@example.test", rawToken: "fixture", raw: {
      ac: "participant", ns: scope.namespace, db: c.req.header("X-Test-DB") ?? scope.dbName,
    }});
    await next();
  }, {}, reader);
  const address = "/api/session/workspace-membership?subject=other&db=ws_other&ns=company";
  expect((await routes.request(address)).status).toBe(401);
  expect((await routes.request(address, { headers: { Authorization: "fixture", "X-Test-DB": "_system" } })).status).toBe(403);
  expect(reader).not.toHaveBeenCalled();

  const reply = await routes.request(address, { headers: { Authorization: "fixture" } });
  expect(reply.status).toBe(200);
  expect(reply.headers.get("Cache-Control")).toBe("no-store");
  expect(await reply.json()).toEqual({ state: "removed" });
  expect(reader.mock.calls).toEqual([[scope]]);
  expect(issue).not.toHaveBeenCalled();

  reader.mockImplementationOnce(async () => { throw new Error("connection"); });
  const unavailable = await routes.request(address, { headers: { Authorization: "fixture" } });
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ state: "unknown" });
});
