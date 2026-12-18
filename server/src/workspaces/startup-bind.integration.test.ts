import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Surreal } from "surrealdb";
import { ensureSystemSchema } from "../db/system-schema";
import { createMemberRecheckReader } from "./member-recheck";
import { createWorkspaceScopeModule } from "./workspace-scope";
import { startWorkspaceSession } from "./startup-session";

// 启动流程的待绑定邀请（登记行与库内 user 的 subject 均为空）回归：
// 真实 fork 上复现 #1046 引入的「第一次登录的受邀成员进不去」。
const run = process.env.RUN_LOCAL_SURREALDB_STARTUP_BIND_TESTS === "1";
const localTest = test.skipIf(!run);
const sessions = new Map<string, Surreal>();
let directory = "";
let server: ReturnType<typeof Bun.spawn> | undefined;
let endpoint = "";

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      if (!address || typeof address === "string") return reject(new Error("no test port"));
      listener.close(() => resolve(address.port));
    });
  });
}

async function getDbSession(database: string): Promise<Surreal> {
  const existing = sessions.get(database);
  if (existing) return existing;
  const db = new Surreal();
  await db.connect(`${endpoint}/rpc`, {
    authentication: { username: "root", password: "root" },
    namespace: "main",
    database,
  });
  sessions.set(database, db);
  return db;
}

const WS = ["ws_sa", "ws_sb"] as const;

beforeAll(async () => {
  if (!run) return;
  directory = await mkdtemp(join(tmpdir(), "surreal-ck-startup-bind-"));
  endpoint = `ws://127.0.0.1:${await freePort()}`;
  server = Bun.spawn([
    process.env.SURREAL_BINARY ?? "surreal", "start", "--no-banner", "--log", "none",
    "--bind", endpoint.slice(5), "--user", "root", "--pass", "root",
    `rocksdb:${join(directory, "data")}`,
  ], { stdout: "ignore", stderr: "pipe" });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn([process.env.SURREAL_BINARY ?? "surreal", "is-ready", "--endpoint", endpoint], {
      stdout: "ignore", stderr: "ignore",
    });
    if (await probe.exited === 0) break;
    if (attempt === 49) throw new Error("local SurrealDB did not become ready");
    await Bun.sleep(100);
  }
  const bootstrap = new Surreal();
  await bootstrap.connect(`${endpoint}/rpc`, { authentication: { username: "root", password: "root" } });
  await bootstrap.query("DEFINE NAMESPACE IF NOT EXISTS main; USE NS main; DEFINE DATABASE IF NOT EXISTS _system; DEFINE DATABASE IF NOT EXISTS ws_sa; DEFINE DATABASE IF NOT EXISTS ws_sb;");
  await bootstrap.close();

  const system = await getDbSession("_system");
  await ensureSystemSchema(system, { namespace: "main" });
  for (const [i, db] of WS.entries()) {
    const ws = String.fromCharCode(97 + i); // a / b
    await system.query(`
      CREATE workspace:${ws} CONTENT {
        slug: "slug-${ws}", db_name: $db, name: $db, status: "active", owner_subject: "admin-sub",
        desired_entitlement: resource_entitlement:one, applied_entitlement: resource_entitlement:one,
        desired_quota_projection: quota_policy_projection:one, applied_quota_projection: quota_policy_projection:one,
        quota_migration_state: "native_verified"
      };
      CREATE workspace_quota_runtime:${ws} CONTENT {
        workspace: workspace:${ws}, sync_state: "in_sync", service_mode: "standard",
        quota_compliance: "compliant", capacity_state: "normal", ledger_state: "ready", usage_trusted: true,
        last_native_audit_at: time::now()
      };
    `, { db });
    const session = await getDbSession(db);
    await session.query(`
      DEFINE TABLE user SCHEMALESS;
      DEFINE INDEX user_email_unique ON TABLE user FIELDS email UNIQUE;
      CREATE user:admin CONTENT {
        email: "admin@example.test", subject: "admin-sub", kind: "human",
        is_admin: true, disabled_at: NONE
      };
    `);
  }
}, 30000);

afterAll(async () => {
  await Promise.all([...sessions.values()].map((db) => db.close()));
  sessions.clear();
  server?.kill();
  if (server) await server.exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** 造一个「邀请未激活」状态：登记行与库内 user 的 subject 都为空（member-manager 对 provisioned 账号的真实写法）。 */
async function plantUnboundInvite(db: string, wsSlug: string, email: string, admin = false) {
  const system = await getDbSession("_system");
  await system.query(`INSERT INTO user_workspace_index {
    subject: NONE, email: $email, workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1),
    db_name: $db, role: $role, disabled_at: NONE, joined_at: time::now()
  };`, { email, slug: wsSlug, db, role: admin ? "admin" : "participant" });
  await (await getDbSession(db)).query(
    `CREATE user CONTENT { email: $email, subject: NONE, kind: "human", is_admin: $admin, disabled_at: NONE };`,
    { email, admin },
  );
}

async function plantBoundMembership(db: string, wsSlug: string, email: string, subject: string, withUser = true) {
  const system = await getDbSession("_system");
  await system.query(`INSERT INTO user_workspace_index {
    subject: $subject, email: $email, workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1),
    db_name: $db, role: "participant", disabled_at: NONE, joined_at: time::now()
  };`, { email, slug: wsSlug, db, subject });
  if (!withUser) return;
  await (await getDbSession(db)).query(
    `CREATE user CONTENT { email: $email, subject: $subject, kind: "human", is_admin: false, disabled_at: NONE };`,
    { email, subject },
  );
}

function makeDeps(subject = "x") {
  const workspaceScope = createWorkspaceScopeModule({ getDbSession, namespace: "main" });
  const readMember = createMemberRecheckReader(getDbSession);
  let lastSubject = subject;
  let lastScope: { db: string; ac: string } | undefined;
  return {
    workspaceScope,
    readMember,
    idp: {
      updateUserScope: async ({ scope }: { scope: { db: string; ac: string } }) => { lastScope = scope; return { accessToken: "issued-token" }; },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    verifyIssued: async () => ({ db: lastScope?.db ?? "ws_sa", ac: lastScope?.ac ?? "participant", RL: [lastScope?.ac === "admin" ? "Owner" : "Editor"], ns: "main", sub: lastSubject, iss: "i", exp: Math.floor(Date.now() / 1000) + 300 }),
  };
}

function makeUser(subject: string, email: string, rawScope?: { db: string; ac: string }, opts?: { emailVerified?: boolean }) {
  const exp = Math.floor(Date.now() / 1000) + 600;
  return {
    subject, email, rawToken: "raw-token",
    raw: {
      exp, iss: "i", sub: subject, email_verified: opts?.emailVerified ?? true,
      ...(rawScope ? { ns: "main", db: rawScope.db, ac: rawScope.ac, RL: [rawScope.ac === "admin" ? "Owner" : "Editor"] } : {}),
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function expectStartupError(promise: Promise<any>) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as { status?: number; code?: string; message?: string };
  }
}

localTest("只有一个待绑定邀请 + 登录票已带该库：应绑定后进入，而不是 403", async () => {
  const email = "s1@example.test";
  await plantUnboundInvite("ws_sa", "slug-a", email);
  const deps = makeDeps();
  const user = makeUser("s1-sub", email, { db: "ws_sa", ac: "participant" });
  const result = await startWorkspaceSession({ user }, deps);
  expect(result.kind).toBe("selected");
  // 绑定真实发生：登记行与库内 user 都按 subject 绑好
  const system = await getDbSession("_system");
  const rows = await system.query(
    "SELECT subject FROM user_workspace_index WHERE email = $email AND disabled_at = NONE;", { email },
  ) as Array<Array<{ subject?: string }>>;
  expect(rows[0]?.[0]?.subject).toBe("s1-sub");
  const users = await (await getDbSession("ws_sa")).query(
    "SELECT subject FROM user WHERE email = $email;", { email },
  ) as Array<Array<{ subject?: string }>>;
  expect(users[0]?.[0]?.subject).toBe("s1-sub");
});

localTest("只有一个待绑定邀请 + 登录票未带该库：走切库绑定可进入", async () => {
  const email = "s3@example.test";
  await plantUnboundInvite("ws_sa", "slug-a", email);
  const deps = makeDeps("s3-sub");
  const user = makeUser("s3-sub", email);
  const result = await startWorkspaceSession({ user }, deps);
  expect(result.kind).toBe("selected");
});

localTest("已有一个工作区又收到新邀请：待绑定邀请应出现在选择器里", async () => {
  const email = "s2@example.test";
  const subject = "s2-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  await plantUnboundInvite("ws_sb", "slug-b", email);
  const deps = makeDeps(subject);
  const user = makeUser(subject, email);
  const result = await startWorkspaceSession({ user, listOnly: true }, deps);
  expect(result.kind).toBe("choices");
  if (result.kind !== "choices") throw new Error("unreachable");
  const slugs = result.workspaces.map((w) => w.slug).sort();
  expect(slugs).toEqual(["slug-a", "slug-b"]);
});

localTest("库内用户已停用：不能借绑定获得访问，返回拒绝且不写绑定", async () => {
  const email = "s4@example.test";
  await plantUnboundInvite("ws_sa", "slug-a", email);
  // 停用库内 user——撤权语义：disabled_at 置位
  await (await getDbSession("ws_sa")).query(
    "UPDATE user SET disabled_at = time::now() WHERE email = $email;", { email },
  );
  const deps = makeDeps();
  const user = makeUser("s4-sub", email, { db: "ws_sa", ac: "participant" });
  const error = await expectStartupError(startWorkspaceSession({ user }, deps));
  expect(error).not.toBeNull();
  expect([403, 503]).toContain(error?.status);
  // 不得写入任何绑定
  const users = await (await getDbSession("ws_sa")).query(
    "SELECT subject FROM user WHERE email = $email;", { email },
  ) as Array<Array<{ subject?: string }>>;
  expect(users[0]?.[0]?.subject).toBeUndefined();
});

localTest("单库不可用不拖垮名单：正常库照显示，故障库标 unverifiable", async () => {
  const email = "z1@example.test";
  const subject = "z1-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  // 登记一个指向不存在数据库的工作区——读取必然失败
  const system = await getDbSession("_system");
  await system.query(`
    CREATE workspace:ghost CONTENT {
      slug: "slug-ghost", db_name: "ws_ghost", name: "Ghost", status: "active", owner_subject: "admin-sub",
      desired_entitlement: resource_entitlement:one, applied_entitlement: resource_entitlement:one,
      desired_quota_projection: quota_policy_projection:one, applied_quota_projection: quota_policy_projection:one,
      quota_migration_state: "native_verified"
    };
    INSERT INTO user_workspace_index {
      subject: $subject, email: $email, workspace: workspace:ghost,
      db_name: "ws_ghost", role: "participant", disabled_at: NONE, joined_at: time::now()
    };
  `, { subject, email });
  const deps = makeDeps(subject);
  const user = makeUser(subject, email);
  const result = await startWorkspaceSession({ user, listOnly: true }, deps);
  expect(result.kind).toBe("choices");
  if (result.kind !== "choices") throw new Error("unreachable");
  const good = result.workspaces.find((w) => w.slug === "slug-a");
  const bad = result.workspaces.find((w) => w.slug === "slug-ghost");
  expect(good?.availability).toBeUndefined();
  expect(bad?.availability).toBe("unverifiable");
  await system.query("DELETE workspace:ghost; DELETE user_workspace_index WHERE db_name = 'ws_ghost';");
});

localTest("登记有效但库内用户已停用：标 inactive，不拖垮其余", async () => {
  const email = "z2@example.test";
  const subject = "z2-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  await plantBoundMembership("ws_sb", "slug-b", email, subject);
  // 停用 ws_sb 里的用户行
  await (await getDbSession("ws_sb")).query(
    "UPDATE user SET disabled_at = time::now() WHERE email = $email;", { email },
  );
  const deps = makeDeps(subject);
  const user = makeUser(subject, email);
  const result = await startWorkspaceSession({ user, listOnly: true }, deps);
  expect(result.kind).toBe("choices");
  if (result.kind !== "choices") throw new Error("unreachable");
  const good = result.workspaces.find((w) => w.slug === "slug-a");
  const inactive = result.workspaces.find((w) => w.slug === "slug-b");
  expect(good?.availability).toBeUndefined();
  expect(inactive?.availability).toBe("inactive");
});

localTest("listOnly 不写任何数据：登记行与库内用户逐字段不变，待加入行标 pending", async () => {
  const email = "s5@example.test";
  const subject = "s5-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  await plantUnboundInvite("ws_sb", "slug-b", email);
  const snap = async () => {
    const system = await getDbSession("_system");
    const index = await system.query(
      "SELECT subject, email, db_name, role, disabled_at, last_selected_at, joined_at FROM user_workspace_index WHERE email = $email ORDER BY db_name;",
      { email },
    );
    const usersA = await (await getDbSession("ws_sa")).query("SELECT email, subject, kind, is_admin, disabled_at FROM user ORDER BY email;");
    const usersB = await (await getDbSession("ws_sb")).query("SELECT email, subject, kind, is_admin, disabled_at FROM user ORDER BY email;");
    return JSON.stringify([index, usersA, usersB]);
  };
  const before = await snap();
  const deps = makeDeps(subject);
  const user = makeUser(subject, email);
  const result = await startWorkspaceSession({ user, listOnly: true }, deps);
  expect(result.kind).toBe("choices");
  if (result.kind !== "choices") throw new Error("unreachable");
  const pendingRow = result.workspaces.find((w) => w.slug === "slug-b");
  expect(pendingRow?.pending).toBe(true);
  expect(result.workspaces.find((w) => w.slug === "slug-a")?.pending).toBeUndefined();
  expect(await snap()).toBe(before);
  await (await getDbSession("_system")).query("DELETE user_workspace_index WHERE email = $email;", { email });
  await (await getDbSession("ws_sb")).query("DELETE user WHERE email = $email;", { email });
});

localTest("降级管理员不得沿用旧票：库内已降为成员，断言重签新票且角色为 participant", async () => {
  const email = "s6@example.test";
  const subject = "s6-sub";
  // 登记行仍是 admin（纠正前），票面也是 admin；库内 user 已降级 is_admin=false
  const system = await getDbSession("_system");
  await system.query(`INSERT INTO user_workspace_index {
    subject: $subject, email: $email, workspace: (SELECT VALUE id FROM ONLY workspace WHERE slug = 'slug-a' LIMIT 1),
    db_name: "ws_sa", role: "admin", disabled_at: NONE, joined_at: time::now()
  };`, { email, subject });
  await (await getDbSession("ws_sa")).query(
    `CREATE user CONTENT { email: $email, subject: $subject, kind: "human", is_admin: false, disabled_at: NONE };`,
    { email, subject },
  );
  const deps = makeDeps(subject);
  // 登录票带 admin scope——降级前的旧票
  const user = makeUser(subject, email, { db: "ws_sa", ac: "admin" });
  const result = await startWorkspaceSession({ user }, deps);
  expect(result.kind).toBe("selected");
  if (result.kind !== "selected") throw new Error("unreachable");
  // 不得沿用旧票（ticket: null 意味着浏览器继续用 admin 票）
  expect(result.ticket).not.toBeNull();
  expect(result.target.role).toBe("participant");
  await system.query("DELETE user_workspace_index WHERE email = $email;", { email });
  await (await getDbSession("ws_sa")).query("DELETE user WHERE email = $email;", { email });
});

localTest("email_verified 非 true 不按邮箱绑定：未验证邮箱证明不了受邀人持有该邮箱", async () => {
  const email = "s7@example.test";
  const deps = makeDeps("s7-sub");
  const user = makeUser("s7-sub", email, undefined, { emailVerified: false });
  const before = await startWorkspaceSession({ user }, deps);
  const priorList = await startWorkspaceSession({ user, listOnly: true }, deps);
  await plantUnboundInvite("ws_sa", "slug-a", email);
  // 有无邮箱邀请对未验证主体的整个结果完全相同，不给出名称、数量或有无邀请信号。
  expect(before.kind).toBe("empty");
  expect(await startWorkspaceSession({ user }, deps)).toEqual(before);
  expect(await startWorkspaceSession({ user, listOnly: true }, deps)).toEqual(priorList);
  const error = await expectStartupError(startWorkspaceSession({ user, workspaceSlug: "slug-a" }, deps));
  expect(error?.status).toBe(403);
  // 未写入任何绑定
  const users = await (await getDbSession("ws_sa")).query(
    "SELECT subject FROM user WHERE email = $email;", { email },
  ) as Array<Array<{ subject?: string }>>;
  expect(users[0]?.[0]?.subject).toBeUndefined();
  await (await getDbSession("_system")).query("DELETE user_workspace_index WHERE email = $email;", { email });
  await (await getDbSession("ws_sa")).query("DELETE user WHERE email = $email;", { email });
});

localTest("列表只按已验证邮箱发现邀请，不影响已有主体关系", async () => {
  const email = "picker-member@example.test";
  const subject = "picker-bound-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  await plantUnboundInvite("ws_sb", "slug-b", email);
  const deps = makeDeps(subject);
  const session = makeUser(subject, email);
  const list = async (verified: unknown) => {
    const user = { ...session, raw: { ...session.raw, email_verified: verified } };
    const response = await startWorkspaceSession({ user, listOnly: true }, deps);
    if (response.kind !== "choices") throw new Error("expected workspace choices");
    return response.workspaces.map((w) => ({ slug: w.slug, pending: w.pending === true })).sort((a,b) => a.slug.localeCompare(b.slug));
  };
  const own = { slug: "slug-a", pending: false };
  for (const mark of [false, undefined, "true"]) {
    expect(await list(mark)).toEqual([own]);
  }
  expect(await list(true)).toEqual([own, { slug: "slug-b", pending: true }]);
});

localTest("仅有登记、库内成员缺失：单行重查为 inactive；不同票面直达都不签票", async () => {
  const email = "missing-row@example.test";
  const subject = "missing-row-sub";
  await plantBoundMembership("ws_sb", "slug-b", email, subject, false);
  const deps = makeDeps(subject);
  let minted = 0;
  const issue = deps.idp.updateUserScope;
  deps.idp.updateUserScope = async (input: Parameters<import("./idp-scope-adapter").IdpTokenScopeAdapter["updateUserScope"]>[0]) => { minted++; return issue(input); };
  for (const scope of [undefined, { db: "ws_sb", ac: "participant" }]) {
    const user = makeUser(subject, email, scope);
    const checked = await startWorkspaceSession({ user, recheckSlug: "slug-b" }, deps);
    expect(checked.kind === "choices" && checked.workspaces.map(row => row.availability)).toEqual(["inactive"]);
    const missing = await expectStartupError(startWorkspaceSession({ user, workspaceSlug: "slug-b" }, deps));
    expect(missing).toMatchObject({ status: 403, code: "workspace-membership-inactive" });
  }
  expect(minted).toBe(0);
});

localTest("已验证的 pending 邀请仅作只读分类：有效、停用、库内缺失，不替用户绑定", async () => {
  const email = "unbound-picker@example.test";
  const subject = "unbound-picker-sub";
  await plantUnboundInvite("ws_sb", "slug-b", email);
  const scope = makeDeps(subject).workspaceScope;
  if (!scope.inspectPendingInvite) throw new Error("missing read-only probe");
  const input = { subject, email, emailVerified: true, dbName: "ws_sb", workspaceSlug: "slug-b" };
  const system = await getDbSession("_system");
  const target = await getDbSession("ws_sb");
  const readIndex = () => system.query("SELECT subject, disabled_at, last_selected_at, role FROM user_workspace_index WHERE email = $email;", { email });
  const readUser = () => target.query("SELECT subject, disabled_at FROM user WHERE email = $email;", { email });
  const before = JSON.stringify(await readIndex());
  const original = JSON.stringify(await readUser());
  expect(await scope.inspectPendingInvite({ ...input, emailVerified: false })).toBe("unverifiable");
  expect(await scope.inspectPendingInvite(input)).toBe("pending");
  expect(JSON.stringify(await readUser())).toBe(original);
  await target.query("UPDATE user SET disabled_at = time::now() WHERE email = $email;", { email });
  const paused = JSON.stringify(await readUser());
  expect(await scope.inspectPendingInvite(input)).toBe("member-missing");
  expect(JSON.stringify(await readUser())).toBe(paused);
  await target.query("DELETE user WHERE email = $email;", { email });
  expect(await scope.inspectPendingInvite(input)).toBe("member-missing");
  expect(JSON.stringify(await readIndex())).toBe(before);
});

localTest("重复只读名单及单行核验：未绑定邀请、现有成员、选择时间和出票调用均不变", async () => {
  const email = "double-read@example.test", subject = "double-read-sub";
  await plantBoundMembership("ws_sa", "slug-a", email, subject);
  await plantUnboundInvite("ws_sb", "slug-b", email);
  const system = await getDbSession("_system"), target = await getDbSession("ws_sb");
  const snapshot = async () => JSON.stringify([
    await system.query("SELECT subject, last_selected_at, role FROM user_workspace_index WHERE email=$email ORDER BY db_name;", {email}),
    await target.query("SELECT subject, disabled_at FROM user WHERE email=$email;", {email}),
  ]);
  const deps = makeDeps(subject), user = makeUser(subject, email), before = await snapshot();
  let switches = 0, issued = 0;
  const original = deps.workspaceScope.switchWorkspace.bind(deps.workspaceScope);
  deps.workspaceScope.switchWorkspace = async input => { switches++; return original(input); };
  deps.idp.updateUserScope = async () => { issued++; throw new Error("unexpected mint"); };
  await Promise.all([0, 1].map(async () => {
    const list = await deps.workspaceScope.listWorkspaces({subject, email});
    expect(list.workspaces.length).toBeGreaterThan(0);
    for (const mode of [{listOnly:true as const}, {recheckSlug:"slug-b"}]) {
      const result = await startWorkspaceSession({user, ...mode}, deps);
      expect(result.kind).toBe("choices");
    }
  }));
  // 隔离：第一次核验已经在真实数据库执行，两种网络卡法都不能把读放大为写。
  const { workspaceRequest } = await import("../../../web/src/lib/workspace-read-request");
  for (const stall of ["headers", "body"] as const) {
    const executions: number[] = [], headersToClient: number[] = [];
    let calls = 0;
    const checked = await workspaceRequest({
      intent: "startup-read", current: () => true,
      observe: () => ({headers() {}, end() {}, finish() {}}),
      send: async signal => {
        const n = ++calls;
        if (n === 2) expect(executions).toEqual([1]);
        const result = await startWorkspaceSession({user, recheckSlug:"slug-b"}, deps);
        executions.push(n);
        if (n === 1) {
          if (stall === "headers") return new Promise<Response>((_, reject) => {
            if (signal.aborted) return reject(new DOMException("aborted", "AbortError"));
            signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {once:true});
          });
          headersToClient.push(n);
          const body = new ReadableStream({
            start(stream) {
              stream.enqueue(new TextEncoder().encode('{"kind":"choices",'));
              signal.addEventListener("abort", () => stream.error(new DOMException("aborted", "AbortError")), {once:true});
            },
          });
          return new Response(body, {headers: {"Content-Type": "application/json"}});
        }
        headersToClient.push(n);
        return Response.json(result);
      },
      read: async r => r.json() as Promise<{kind: string}>,
    }, {firstMs: 1000, totalMs: 6000});
    expect(checked.kind).toBe("choices");
    expect(executions).toEqual([1, 2]); expect(headersToClient).toEqual(stall === "headers" ? [2] : [1, 2]);
  }
  expect(await snapshot()).toBe(before); expect(switches).toBe(0); expect(issued).toBe(0);
});
