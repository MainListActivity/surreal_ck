import { afterAll, beforeAll, expect, test } from "bun:test";
import { homedir } from "node:os";
import type { MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { exportSPKI, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { Surreal } from "surrealdb";
import { atomicRescopeRenewal } from "../../../web/src/lib/renewal-rescope";
import { startMemorySurrealFork } from "../../test/memory-surreal-fork";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { createMemberRecheckReader } from "../workspaces/member-recheck";
import { createWorkspaceScopeModule } from "../workspaces/workspace-scope";
import { createSessionRoutes } from "./session";

const NS = "main";
const A = "ws_renewal_a";
const B = "ws_renewal_b";
const SUBJECT = "synthetic-member";
const ISSUER = "https://issuer.example.test";
const AUDIENCE = "synthetic-web";

let fork: ReturnType<typeof startMemorySurrealFork> | undefined;
let system: Surreal;
let workspaceA: Surreal;
let workspaceB: Surreal;
let app: ReturnType<typeof createSessionRoutes>;
let signer: Awaited<ReturnType<typeof generateKeyPair>>;
let enabled = false;
let exchanges = 0;
let duringSigning: (() => Promise<void>) | undefined;
const routeSql: string[] = [];
let exp = 0;

async function issue(db: string, ac: string, roles?: string[]) {
  return new SignJWT({ ns: NS, db, ac, ...(roles ? { RL: roles } : {}) })
    .setProtectedHeader({ alg: "RS256" })
    .setSubject(SUBJECT).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt().setJti(crypto.randomUUID()).setExpirationTime(exp).sign(signer.privateKey);
}

async function verify(token: string) {
  const { payload } = await jwtVerify(token, signer.publicKey, { issuer: ISSUER, audience: AUDIENCE });
  if (!payload.sub) throw new Error("Fixture subject missing");
  return { subject: payload.sub, raw: payload, rawToken: token };
}

beforeAll(async () => {
  fork = startMemorySurrealFork(process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`);
  await fork.ready();
  system = await fork.connect({ namespace: NS, database: "_system" });
  await system.query(`
    DEFINE DATABASE ${A}; DEFINE DATABASE ${B};
    DEFINE TABLE test_subject SCHEMALESS;
    DEFINE TABLE system_admin SCHEMALESS;
    DEFINE TABLE workspace SCHEMALESS;
    DEFINE TABLE user_workspace_index SCHEMALESS;
    DEFINE TABLE workspace_quota_runtime SCHEMALESS;
    CREATE workspace:a SET slug = 'renew-a', name = 'Renewal fixture A', db_name = '${A}', status = 'active',
      desired_entitlement = 'same', applied_entitlement = 'same',
      desired_quota_projection = 'same', applied_quota_projection = 'same';
    CREATE workspace:b SET slug = 'renew-b', name = 'Renewal fixture B', db_name = '${B}', status = 'active';
    CREATE user_workspace_index:issuer SET subject = $subject, email = 'fixture@example.test', db_name = '${A}',
      workspace = workspace:a, role = 'admin', last_selected_at = d'2025-01-01T00:00:00Z';
    CREATE workspace_quota_runtime:a SET workspace = workspace:a, service_mode = 'standard',
      ledger_state = 'ready', usage_trusted = true, last_native_audit_at = time::now();
  `, { subject: SUBJECT }).collect();
  workspaceA = await fork.connect({ namespace: NS, database: A });
  workspaceB = await fork.connect({ namespace: NS, database: B });
  signer = await generateKeyPair("RS256", { extractable: true });
  const publicKey = JSON.stringify(await exportSPKI(signer.publicKey));
  for (const db of [workspaceA, workspaceB]) {
    await db.query(`
      DEFINE ACCESS admin ON DATABASE TYPE JWT ALGORITHM RS256 KEY ${publicKey};
      DEFINE ACCESS participant ON DATABASE TYPE RECORD
        WITH JWT ALGORITHM RS256 KEY ${publicKey}
        AUTHENTICATE { RETURN user:issuer; };
      DEFINE TABLE user SCHEMALESS;
      DEFINE TABLE probe SCHEMAFULL PERMISSIONS FULL;
      DEFINE FIELD value ON probe TYPE int;
    `).collect();
  }
  await workspaceA.query("CREATE user:issuer SET subject = $subject, kind = 'human', is_admin = true;", { subject: SUBJECT }).collect();
  exp = Math.floor(Date.now() / 1000) + 3600;
  const scope = createWorkspaceScopeModule({
    namespace: NS,
    getDbSession: async (database) => {
      const session = new Map([["_system", system], [A, workspaceA], [B, workspaceB]]).get(database);
      if (!session) throw new Error("Unexpected fixture database");
      return {
        use: async () => { throw new Error("Bound database session unexpectedly switched"); },
        query: async (sql, params) => {
          routeSql.push(sql.trim());
          return await session.query(sql, params).collect();
        },
      };
    },
  });
  const requireUser = (): MiddlewareHandler<AppBindings> => async (c, next) => {
    const authorization = c.req.header("authorization");
    if (!authorization?.startsWith("Bearer ")) throw new HttpError(401, "oidc-missing", "Missing test bearer");
    c.set("user", await verify(authorization.slice(7)));
    await next();
  };
  // Only the external signing service is a fixture. Production route, target
  // resolution, query strings, signed ticket verification and WSS are real.
  app = createSessionRoutes(scope, {
    async updateUserScope({ subjectToken, scope }) {
      await verify(subjectToken);
      exchanges++;
      const accessToken = await issue(scope.db, scope.ac, scope.ac === "admin" ? ["Owner"] : ["Editor"]);
      await duringSigning?.();
      return { accessToken, expiresIn: 300 };
    },
  }, requireUser, { enabled: async () => enabled, verify: async (token) => (await verify(token)).raw },
  createMemberRecheckReader(async (database) => {
    const db = new Map([["_system", system], [A, workspaceA], [B, workspaceB]]).get(database);
    if (!db) throw new Error("Unrecognized isolated database");
    return { query: async (sql, params) => await db.query(sql, params).collect() };
  }));
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: { code: error.code } }, error.status as ContentfulStatusCode);
    return c.json({ error: { code: "fixture-internal" } }, 500);
  });
}, 15_000);

afterAll(async () => {
  await fork?.close();
});

async function renew(candidate: string, dbName: string) {
  return app.request("/api/session/renew-scope", {
    method: "POST",
    headers: { authorization: `Bearer ${candidate}`, "content-type": "application/json" },
    body: JSON.stringify({ dbName }),
  });
}

test("renewal runtime switch defaults off; disabled means no scope read or exchange", async () => {
  const config = await app.request("/api/session/renewal-config");
  expect(config.headers.get("cache-control")).toContain("no-store");
  expect(await config.json()).toEqual({ enabled: false });
  expect((await renew(await issue("_system", "madocs"), A)).status).toBe(403);
  expect(routeSql).toHaveLength(0);
  expect(exchanges).toBe(0);
});

test("real renewal route stays read-only; rescoped WSS writes to A and leaves B untouched", async () => {
  enabled = true;
  const current = new Surreal();
  try {
    await current.connect(fork!.url, { reconnect: false });
    await current.authenticate(await issue(A, "admin", ["Owner"]));
    await current.query("CREATE probe:before SET value = 1;").collect();
    const result = await atomicRescopeRenewal({
      candidateToken: await issue("_system", "madocs"),
      lockedDbName: A,
      expectedNamespace: NS,
      expectedSubject: SUBJECT,
      expectedAccess: "admin",
      expectedIssuer: ISSUER,
      current: () => true,
      apiBase: "http://localhost",
      fetchFn: (input, init) => Promise.resolve(app.request(new Request(input, init))),
      authenticateOnConnection: (token) => current.authenticate(token),
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("Renewal did not produce a scoped token");
    expect((await verify(result.accessToken)).raw).toMatchObject({ ns: NS, db: A, ac: "admin" });
    await current.query("CREATE probe:after SET value = 2;").collect();
    const [a] = await workspaceA.query("SELECT VALUE value FROM probe ORDER BY value;").collect();
    const [b] = await workspaceB.query("SELECT VALUE value FROM probe;").collect();
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([]);
    expect(routeSql.length).toBeGreaterThan(0);
    expect(routeSql.every(sql => /^SELECT\b/u.test(sql))).toBe(true);
    expect(exchanges).toBe(1);
  } finally {
    await current.close();
  }
});

test("non-member and indexed/local role drift do not reach the signer", async () => {
  enabled = true;
  const before = exchanges;
  const candidate = await issue("_system", "madocs");
  expect((await renew(candidate, B)).status).toBe(403);
  await workspaceA.query("UPDATE user:issuer SET is_admin = false;").collect();
  try {
    expect((await renew(candidate, A)).status).toBe(403);
    expect(exchanges).toBe(before);
    expect(routeSql.every(sql => /^SELECT\b/u.test(sql))).toBe(true);
  } finally {
    await workspaceA.query("UPDATE user:issuer SET is_admin = true;").collect();
  }
});


test("matching participant is signed only for the participant ACCESS; runtime can be switched off without restart", async () => {
  enabled = true;
  await system.query("UPDATE user_workspace_index:issuer SET role = 'participant';").collect();
  await workspaceA.query("UPDATE user:issuer SET is_admin = false;").collect();
  const client = new Surreal();
  try {
    const response = await renew(await issue("_system", "madocs"), A);
    expect(response.status).toBe(200);
    const { accessToken } = await response.json() as { accessToken: string };
    expect((await verify(accessToken)).raw).toMatchObject({ ns: NS, db: A, ac: "participant", RL: ["Editor"] });
    await client.connect(fork!.url, { reconnect: false });
    await client.authenticate(accessToken);
    expect(await client.query("SELECT VALUE value FROM probe ORDER BY value;").collect()).toEqual([[1, 2]]);
    enabled = false;
    expect(await (await app.request("/api/session/renewal-config")).json()).toEqual({ enabled: false });
    const before = exchanges;
    expect((await renew(await issue("_system", "madocs"), A)).status).toBe(403);
    expect(exchanges).toBe(before);
  } finally {
    await client.close();
    await workspaceA.query("UPDATE user:issuer SET is_admin = true;").collect();
    await system.query("UPDATE user_workspace_index:issuer SET role = 'admin';").collect();
  }
});


test("membership changing during signing prevents delivery of the old role", async () => {
  enabled = true;
  duringSigning = async () => { await workspaceA.query("UPDATE user:issuer SET is_admin = false;").collect(); };
  try {
    const response = await renew(await issue("_system", "madocs"), A);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { code: "renewal-membership-changed" } });
  } finally {
    duringSigning = undefined;
    await workspaceA.query("UPDATE user:issuer SET is_admin = true;").collect();
  }
});

test("merged workspace startup verifies the actual fork before and after signing; nonmember and role race receive no ticket", async () => {
  const token = await issue("_system", "madocs");
  const req = (body: Record<string, string>) => app.request("/api/session/startup-workspace", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const before = exchanges;
  expect((await req({ workspaceSlug: "renew-b" })).status).toBe(403);
  expect(exchanges).toBe(before);
  const approved = await req({ workspaceSlug: "renew-a" });
  expect(approved.status).toBe(200);
  expect(approved.headers.get("cache-control")).toBe("private, no-store");
  const body = await approved.json() as { target: { dbName: string }; ticket: { accessToken: string } };
  expect(body.target.dbName).toBe(A);
  expect((await verify(body.ticket.accessToken)).raw).toMatchObject({ db: A, ac: "admin", exp, sub: SUBJECT });

  duringSigning = async () => {
    await workspaceA.query("UPDATE user:issuer SET is_admin = false;").collect();
    await system.query("UPDATE user_workspace_index:issuer SET role = 'participant';").collect();
  };
  try {
    const changed = await req({ workspaceSlug: "renew-a" });
    expect(changed.status).toBe(403);
    expect(await changed.json()).toEqual({ error: { code: "workspace-forbidden" } });
    expect(exchanges).toBe(before + 2);
  } finally {
    duringSigning = undefined;
    await workspaceA.query("UPDATE user:issuer SET is_admin = true;").collect();
    await system.query("UPDATE user_workspace_index:issuer SET role = 'admin';").collect();
  }
});

test("fresh picker verifies both members on the real fork; removing one leaves no stale row and no exchange", async () => {
  await system.query(`
    UPDATE workspace:b SET desired_entitlement = 'same', applied_entitlement = 'same',
      desired_quota_projection = 'same', applied_quota_projection = 'same';
    CREATE workspace_quota_runtime:b SET workspace = workspace:b, service_mode = 'standard',
      ledger_state = 'ready', usage_trusted = true, last_native_audit_at = time::now();
    CREATE user_workspace_index:picker SET subject = $subject, db_name = '${B}',
      workspace = workspace:b, role = 'participant';
  `, { subject: SUBJECT }).collect();
  await workspaceB.query("CREATE user:picker SET subject = $subject, kind = 'human', is_admin = false;", { subject: SUBJECT }).collect();
  try {
    const token = await issue("_system", "madocs");
    const req = (body: object) => app.request("/api/session/startup-workspace", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const before = exchanges;
    const firstSql = routeSql.length;
    const opened = await req({});
    expect(opened.status).toBe(200);
    expect(opened.headers.get("cache-control")).toBe("private, no-store");
    const initial = await opened.json() as { kind: string; workspaces: { slug: string }[] };
    expect(initial.kind).toBe("choices");
    expect(initial.workspaces.map(ws => ws.slug).sort()).toEqual(["renew-a", "renew-b"]);

    // Read the picker after the local membership is no longer authorized, while the
    // index row still exists. Absence of a database error is not itself permission.
    await workspaceB.query("UPDATE user:picker SET disabled_at = time::now();").collect();
    const refreshed = await req({ listOnly: true });
    expect(refreshed.status).toBe(200);
    const latest = await refreshed.json() as { kind: string; workspaces: { slug: string; availability?: string }[] };
    expect(latest.kind).toBe("choices");
    // 新语义：停用成员不再隐藏，标明 inactive 且不写任何数据、不换票
    expect(latest.workspaces.map(ws => ws.slug).sort()).toEqual(["renew-a", "renew-b"]);
    expect(latest.workspaces.find(ws => ws.slug === "renew-b")?.availability).toBe("inactive");
    expect(latest.workspaces.find(ws => ws.slug === "renew-a")?.availability).toBeUndefined();
    expect(exchanges).toBe(before);
    expect(routeSql.slice(firstSql).every(sql => /^SELECT\b/iu.test(sql))).toBe(true);
  } finally {
    await workspaceB.query("DELETE user:picker;").collect();
    await system.query("DELETE user_workspace_index:picker; DELETE workspace_quota_runtime:b;").collect();
  }
});
