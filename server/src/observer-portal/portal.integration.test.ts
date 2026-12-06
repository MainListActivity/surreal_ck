import { afterEach, expect, test } from "bun:test";
import { DateTime, RecordId, Surreal } from "surrealdb";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import type { ObserverIssuedLink, ObserverRole, ObserverSession, ObserverSnapshot } from "@surreal-ck/shared/observer-portal";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { createCallerSession } from "../ai/caller-session";
import { FAIL_THRESHOLD, LOCK_MS } from "../claims-portal/constants";
import type { AppBindings } from "../hono-types";
import { HttpError } from "../http-error";
import { handleError } from "../middleware/error";
import { createObserverPortalRoutes } from "../routes/observer-portal";
import { generateToken } from "../secure-token";
import { ObserverAccess, OBSERVER_SESSION_TTL_MS } from "./access";
import { publishObserverSnapshot } from "./publication";

const binary = process.env.SURREAL_BINARY;
const forkTest = test.skipIf(!binary);
const clients: Surreal[] = [];
const cleanup: Array<() => void> = [];

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  for (const stop of cleanup.splice(0)) stop();
});

async function fixture(secondCase = false) {
  const keys = await generateKeyPair("ES256");
  const jwk = await exportJWK(keys.publicKey);
  const jwks = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ keys: [{ ...jwk, kid: "fixture", use: "sig", alg: "ES256" }] }) });
  cleanup.push(() => jwks.stop(true));
  const issuer = `http://127.0.0.1:${jwks.port}`;
  const bind = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = bind.port;
  bind.stop(true);
  const password = crypto.randomUUID();
  const fork = Bun.spawn([binary!, "start", "--allow-all", "--bind", `127.0.0.1:${port}`,
    "--user", "fixture", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(() => fork.kill());
  const base = `127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    ready = await fetch(`http://${base}/health`).then((response) => response.ok, () => false);
    if (ready || fork.exitCode !== null) break;
    await Bun.sleep(50);
  }
  if (!ready) throw new Error("Observer fixture fork failed to start");

  const url = `ws://${base}/rpc`;
  const scripts = await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` });
  const roots = new Map<string, Surreal>();
  for (const slug of secondCase ? ["case-a", "case-b"] : ["case-a"]) {
    const root = new Surreal();
    clients.push(root);
    await root.connect(url, { authentication: { username: "fixture", password }, namespace: "main", database: slug });
    roots.set(slug, root);
    for (const script of scripts) await root.query(script.sql).collect();
    await root.query(`CREATE user:admin SET subject = "admin", email = "admin@fixture.test", kind = "human", is_admin = true;
      CREATE user:member SET subject = "member", email = "member@fixture.test", kind = "human", is_admin = false;`).collect();
  }

  const sign = (db: string, ac: "admin" | "participant" = "admin") => new SignJWT({
    ns: "main", db, ac, RL: ac === "admin" ? ["Owner"] : ["Viewer"],
    email: `${ac === "admin" ? "admin" : "member"}@fixture.test`,
  }).setSubject(ac === "admin" ? "admin" : "member").setIssuer(issuer).setIssuedAt().setExpirationTime("120s")
    .setProtectedHeader({ alg: "ES256", kid: "fixture" }).sign(keys.privateKey);
  const login = async (db: string, ac: "admin" | "participant" = "admin") => {
    const caller = await createCallerSession(await sign(db, ac), { surrealUrl: url, logQueries: false });
    clients.push(caller);
    return caller;
  };
  let clock = Date.parse("2026-12-05T12:00:00Z");
  const now = () => clock;
  const testPepper = generateToken();
  const access = () => new ObserverAccess({
    resolveWorkspace: async (slug) => roots.has(slug) ? { dbName: slug } : null,
    getDb: async (name) => roots.get(name)!, getPepper: () => testPepper, now,
  });
  const app = (service = access()) => new Hono<AppBindings>().onError((error, c) => {
    if (!(error instanceof HttpError)) throw error;
    return handleError(error, c);
  }).route("/", createObserverPortalRoutes({
    access: service,
    workspaceScope: { async hasCurrentAdminScope({ subject, dbName, workspaceSlug }) {
      return subject === "admin" && dbName === workspaceSlug && roots.has(dbName);
    } },
    openCaller: (token) => createCallerSession(token, { surrealUrl: url, logQueries: false }),
    source: (c) => c.req.header("x-fixture-source") ?? "fixture",
    requireUser: () => async (c, next) => {
      const token = c.req.header("authorization")?.slice("Bearer ".length);
      if (!token) throw new HttpError(401, "fixture-auth", "需要登录");
      const { payload } = await jwtVerify(token, keys.publicKey, { issuer });
      c.set("user", { raw: payload, subject: payload.sub!, rawToken: token });
      await next();
    },
  }));
  return { root: roots.get("case-a")!, sign, login, app, now, advance: (ms: number) => { clock += ms; } };
}

const adminPath = (slug: string) => `/api/workspaces/${slug}/observer-portal`;
const publicPath = (slug: string) => `/api/observer-portal/${slug}`;
type InputRow = { id: string; week?: string; type?: string; principal?: number };

async function seed(root: Surreal, rows: InputRow[]) {
  for (const { id, week = "2026-11-29T15:59:00Z", type, principal = 120 } of rows) {
    const roster = new RecordId("creditor_roster", id);
    await root.query(`CREATE $roster SET name = "PRIVATE CREDITOR", identity_code = $id, subject_type = "enterprise";
      CREATE $submission SET roster_id = $roster, identity_code = $id, status = "submitted",
        principal = $principal, submitted_at = $date, claim_items = $items, manager_note = "PRIVATE NOTES";`, {
      roster, id, submission: new RecordId("claim_submission", id), principal,
      date: new DateTime(week), items: type ? [{ title: "PRIVATE CLAIM", nature: type, principal }] : undefined,
    }).collect();
  }
}

forkTest("真实 fork 的两角色白名单、跨案链接、期限、作废及最小审计", async () => {
  const { root, sign, login, app, now, advance } = await fixture(true);
  const http = app();
  const headers = { authorization: `Bearer ${await sign("case-a")}`, "content-type": "application/json" };
  await seed(root, [{ id: "one" }, { id: "two" }, { id: "three" }]);
  const caller = await login("case-a");
  await caller.query(`UPDATE claim_submission SET portal_stage = "accepted", portal_stage_by = "admin";
    UPDATE claim_submission SET portal_stage = "under_review", portal_stage_by = "admin";
    FOR $submission IN (SELECT VALUE id FROM claim_submission) {
      CREATE claim_decision SET submission_id = $submission, version = 1,
        confirmed_principal = 90, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 30, reason = "PRIVATE DECISION";
      CREATE claim_decision SET submission_id = $submission, version = 2,
        confirmed_principal = 110, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 10, reason = "PRIVATE DECISION";
    };`).collect();
  await root.query(`
    CREATE claim_objection:self SET target_submission_id = claim_submission:one, objector_roster_id = creditor_roster:one,
      objector_name = "PRIVATE CREDITOR", kind = "self", grounds = "PRIVATE OBJECTION";
  `).collect();
  const published = await http.request(`${adminPath("case-a")}/publish`, { method: "POST", headers });
  expect(published.status, await published.clone().text()).toBe(200);
  expect(await published.json()).toEqual({ status: "published" });

  async function issue(role: ObserverRole, duration: number) {
    const response = await http.request(`${adminPath("case-a")}/tokens`, { method: "POST", headers,
      body: JSON.stringify({ label: `PRIVATE ${role}`, role, expires_at: new Date(now() + duration).toISOString() }) });
    expect(response.status, await response.clone().text()).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    return await response.json() as ObserverIssuedLink;
  }
  const committee = await issue("committee", OBSERVER_SESSION_TTL_MS * 3);
  const court = await issue("court", 30_000);
  const longLived = await issue("court", OBSERVER_SESSION_TTL_MS * 3);
  expect(new Set([committee.token, court.token, longLived.token]).size).toBe(3);
  expect(new Set([committee.access_code, court.access_code, longLived.access_code]).size).toBe(3);
  const open = (link: ObserverIssuedLink, slug = "case-a") => http.request(`${publicPath(slug)}/session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(link),
  });
  const read = (link: ObserverIssuedLink, session: string, slug = "case-a") => http.request(`${publicPath(slug)}/snapshot?role=court`, {
    headers: { authorization: `Bearer ${session}`, "x-observer-token": link.token },
  });

  const committeeOpen = await open(committee);
  expect(committeeOpen.status, await committeeOpen.clone().text()).toBe(200);
  const committeeSession = await committeeOpen.json() as ObserverSession;
  const courtSession = await open(court).then((response) => response.json()) as ObserverSession;
  const longSession = await open(longLived).then((response) => response.json()) as ObserverSession;
  expect(committeeSession.expires_at - now()).toBe(OBSERVER_SESSION_TTL_MS);
  expect(courtSession.expires_at - now()).toBe(30_000);
  const response = await read(committee, committeeSession.session);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const common = await response.json();
  const courtView = await read(court, courtSession.session).then((res) => res.json());
  expect(common).toEqual({ generated_at: expect.any(String), metric_version: "observer/v1",
    submitted_count: 3, reviewed_count: 3, declared_total: 360, confirmed_total: 330,
    stage_counts: [{ group: "decision_published", count: 3 }], claim_type_distribution: [{ group: "ordinary", count: 3 }],
    weekly_progress: [{ week_start: "2026-11-23", count: 3 }] });
  expect(courtView).toEqual({ ...common, open_objection_count: null, oldest_objection_wait_days_band: null });
  const migration = (await loadTemplateScripts()).find(({ name }) => name.endsWith("-observer-aggregate-portal.surql"));
  await root.query(migration!.sql).collect();
  expect(await read(court, courtSession.session).then((res) => res.json())).toEqual(courtView);

  const generic = await open({ ...committee, access_code: "invalid-code" });
  expect(generic.status).toBe(401);
  const failure = await generic.json();
  for (const denied of [await open({ ...committee, token: generateToken() }), await open(committee, "case-b"),
    await read(committee, committeeSession.session, "case-b"), await read(court, committeeSession.session)]) {
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual(failure);
    expect(denied.headers.get("cache-control")).toContain("no-store");
  }

  advance(30_000);
  for (const expired of [await open(court), await read(court, courtSession.session)]) {
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual(failure);
  }
  const [stored] = await root.query<[{ id: RecordId; access_count: number; status: string }[]]>(
    'SELECT * FROM observer_access_token WHERE role = "committee";',
  );
  expect(stored[0]).toMatchObject({ access_count: 1, status: "active" });
  expect(JSON.stringify(stored)).not.toContain(committee.token);
  expect(JSON.stringify(stored)).not.toContain(committee.access_code);
  const id = String(stored[0]!.id.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await http.request(`${adminPath("case-a")}/tokens/${id}`, { method: "DELETE", headers })).status).toBe(204);
  }
  expect(await (await read(committee, committeeSession.session)).json()).toEqual(failure);
  const participant = await login("case-a", "participant");
  expect(await participant.query("SELECT * FROM observer_access_token; SELECT * FROM observer_access_audit; SELECT * FROM observer_snapshot;")
    .collect()).toEqual([[], [], []]);
  for (const denied of [
    await http.request(`${adminPath("case-b")}/publish`, { method: "POST", headers }),
    await http.request(`${adminPath("case-a")}/publish`, { method: "POST", headers: { authorization: `Bearer ${await sign("case-a", "participant")}` } }),
  ]) expect(denied.status).toBe(403);
  const [audit] = await root.query<[Record<string, unknown>[]]>("SELECT * FROM observer_access_audit WHERE token_id = $id ORDER BY occurred_at;", { id: stored[0]!.id });
  expect(audit.map(({ action }) => action).sort()).toEqual(["accessed", "issued", "revoked"]);
  for (const item of audit) {
    expect(Object.keys(item).sort()).toEqual(["action", "id", "occurred_at", "token_id", item.action === "accessed" ? "role" : "actor"].sort());
    expect(item[item.action === "accessed" ? "role" : "actor"]).toBe(item.action === "accessed" ? "committee" : "admin");
  }
  advance(OBSERVER_SESSION_TTL_MS);
  const ended = await read(longLived, longSession.session);
  expect(ended.status).toBe(401);
  expect(await ended.json()).toEqual(failure);
  expect((await open(longLived)).status).toBe(200);
}, 30_000);

forkTest("真实 fork 发布保护覆盖不足三人的其他组、单人新增、跨周与历史差分", async () => {
  const { root, login, now, advance } = await fixture();
  const admin = await login("case-a");
  const publish = () => publishObserverSnapshot(admin, now);
  const snapshot = async () => (await root.query<[ObserverSnapshot]>("SELECT VALUE body FROM ONLY observer_snapshot:published;"))[0];
  const thirdWeek = "2026-12-06T16:00:00Z";
  const nextWeek = "2026-11-29T16:00:00Z";
  await seed(root, [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `ordinary${index}` })),
    { id: "special1", type: "secured" }, { id: "special2", type: "tax" },
  ]);
  expect(await publish()).toEqual({ status: "published" });
  const first = await snapshot();
  expect(first).toMatchObject({ submitted_count: 8, claim_type_distribution: null,
    weekly_progress: [{ week_start: "2026-11-23", count: 8 }] });
  await seed(root, [{ id: "new1", week: nextWeek }]);
  advance(1_000);
  expect(await publish()).toEqual({ status: "held" });
  expect(await snapshot()).toEqual(first);
  await seed(root, [{ id: "new2", week: nextWeek }, { id: "new3", week: nextWeek }]);
  expect(await publish()).toEqual({ status: "published" });
  const second = await snapshot();
  expect(second).toMatchObject({ submitted_count: 11,
    weekly_progress: [{ week_start: "2026-11-23", count: 8 }, { week_start: "2026-11-30", count: 3 }] });

  const move = (week: string, subjects: string[]) => root.query("UPDATE $ids SET submitted_at = $date;", {
    ids: subjects.map((id) => new RecordId("claim_submission", id)), date: new DateTime(week),
  }).collect();
  await move(nextWeek, ["ordinary0"]);
  // 两个周次仍各有至少三人，但时间序列可以隔离一次单人迁移。
  expect(await publish()).toEqual({ status: "held" });
  await move(nextWeek, ["ordinary1", "ordinary2"]);
  advance(1_000);
  expect(await publish()).toEqual({ status: "published" });
  const third = await snapshot();
  expect(third.weekly_progress).toEqual([{ week_start: "2026-11-23", count: 5 }, { week_start: "2026-11-30", count: 6 }]);
  await move(thirdWeek, ["ordinary0", "new1", "new2"]);
  // 虽然有三人移动，过去的首次提交周仍能把他们分成 1 人与 2 人。
  expect(await publish()).toEqual({ status: "held" });
  expect(await snapshot()).toEqual(third);
  await move(thirdWeek, ["ordinary1", "ordinary2", "new3"]);
  expect(await publish()).toEqual({ status: "published" });
  expect((await snapshot()).weekly_progress).toEqual([{ week_start: "2026-11-23", count: 5 }, { week_start: "2026-12-07", count: 6 }]);
  await root.query("UPDATE claim_submission:ordinary0 SET principal = 888;").collect();
  expect(await publish()).toEqual({ status: "held" });
}, 30_000);

forkTest("真实 fork 合并三个小类型组，抑制总数减审查数与不足三人的金额", async () => {
  const { root, login, now } = await fixture();
  const admin = await login("case-a");
  await seed(root, [
    { id: "a", principal: 0 }, { id: "b", principal: 0 }, { id: "c", principal: 0 },
    { id: "d", type: "secured", principal: 0 }, { id: "e", type: "tax", principal: 100 },
    { id: "f", type: "subordinated", principal: 110 },
  ]);
  await admin.query(`
    UPDATE claim_submission SET portal_stage = "accepted", portal_stage_by = "admin";
    UPDATE claim_submission SET portal_stage = "under_review", portal_stage_by = "admin";
    FOR $submission IN [claim_submission:a, claim_submission:b, claim_submission:c, claim_submission:d] {
      CREATE claim_decision SET submission_id = $submission, version = 1,
        confirmed_principal = 0, confirmed_interest = 0, confirmed_penalty = 0, unconfirmed_amount = 0, reason = "Fixture review";
    };
  `).collect();
  expect(await publishObserverSnapshot(admin, now)).toEqual({ status: "published" });
  const [body] = await root.query<[ObserverSnapshot]>("SELECT VALUE body FROM ONLY observer_snapshot:published;");
  expect(body).toMatchObject({ submitted_count: 6, reviewed_count: null, declared_total: null, confirmed_total: null,
    stage_counts: null, claim_type_distribution: [{ group: "ordinary", count: 3 }, { group: "other", count: 3 }] });
}, 30_000);

forkTest("限速按来源和令牌独立生效，重启后仍检查令牌锁定", async () => {
  const { app, sign, now, advance } = await fixture();
  const http = app();
  const admin = { authorization: `Bearer ${await sign("case-a")}`, "content-type": "application/json" };
  async function issue(label: string) {
    const response = await http.request(`${adminPath("case-a")}/tokens`, { method: "POST", headers: admin,
      body: JSON.stringify({ label, role: "court", expires_at: new Date(now() + 2 * LOCK_MS).toISOString() }) });
    expect(response.status).toBe(201);
    return await response.json() as ObserverIssuedLink;
  }
  const locked = await issue("受限令牌");
  const fresh = await issue("其他令牌");
  const open = (link: ObserverIssuedLink, source: string, target = http) => target.request(`${publicPath("case-a")}/session`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-source": source }, body: JSON.stringify(link),
  });
  const expectLocked = async (response: Response, seconds: number) => {
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(String(seconds));
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body).toEqual({ error: {
      code: "observer-access-locked", message: expect.any(String), details: { retryAfterSeconds: seconds },
    } });
    return body;
  };
  const wrongCode = { ...locked, access_code: "invalid-code" };
  const unknownLink = { ...wrongCode, token: generateToken() };
  const restarted = app();
  for (let i = 0; i < FAIL_THRESHOLD - 1; i++) {
    const denied = await open(wrongCode, "source-a");
    const unknown = await open(unknownLink, "source-unknown");
    expect(denied.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await denied.json()).toEqual(await unknown.json());
  }
  const lockSeconds = LOCK_MS / 1000;
  const knownLock = await expectLocked(await open(wrongCode, "source-a"), lockSeconds);
  const unknownLock = await expectLocked(await open(unknownLink, "source-unknown"), lockSeconds);
  expect(knownLock).toEqual(unknownLock);
  await expectLocked(await open(fresh, "source-a"), lockSeconds);
  await expectLocked(await open(locked, "source-b"), lockSeconds);
  const deniedOnRestart = await open(wrongCode, "source-b", restarted);
  expect(deniedOnRestart.status).toBe(401);
  expect(await deniedOnRestart.json()).toEqual(await open(unknownLink, "source-b", restarted).then(res => res.json()));
  await expectLocked(await open(locked, "source-b", restarted), lockSeconds);
  expect((await open(fresh, "source-b")).status).toBe(200);
  advance(120_000);
  await expectLocked(await open(locked, "source-c", restarted), lockSeconds - 120);
  advance(LOCK_MS - 120_000);
  expect((await open(locked, "source-a", restarted)).status).toBe(200);
}, 30_000);
