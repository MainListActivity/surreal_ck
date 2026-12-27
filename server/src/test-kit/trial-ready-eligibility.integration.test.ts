import { purgeTestKitTrial } from "./purge-trial";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { DateTime, Surreal } from "surrealdb";
import { pickForkPort } from "../../test/memory-surreal-fork";
import { ensureSystemSchema } from "../db/system-schema";
import { ensurePlatformContentSchema } from "../content/schema";
import { seedQuotaPlans } from "../db/quota-plan-seed";
import { createWorkspaceCreator } from "../workspaces/create-workspace";
import { ProTrialService, type TrialOffer } from "../workspaces/pro-trial";
import { setTrialEligibility, SurrealTrialStore } from "../workspaces/pro-trial-store";
import { InviteService } from "../invitations/invite-service";
import { SurrealInviteAuditStore } from "../invitations/invite-store";
import { TestKitService, type TestKitActor, type TestKitDeps } from "./service";

const actor: TestKitActor = { subject: "qa-trial-ready-fixture", kind: "agent", capabilities: ["test.provision"] };
const origin = TestKitService.originFor(actor.subject);
const namespace = `trial_ready_fixture_${crypto.randomUUID().replaceAll("-", "")}`;
const connections: Surreal[] = [];
let child: ReturnType<typeof Bun.spawn> | undefined;
let endpoint: string, authentication: { username: string; password: string };
let system: Surreal, inspector: Surreal, peer: Surreal;
const users = new Map<string, { id: string; email: string; displayName: string; status: string }>();
const email = (name: string) => `kit+${name}@example.invalid`;
const input = (name: string) => ({ email: email(name), displayName: "Synthetic test", workspaceSlug: `kit-${name}`, trialReady: true });
const fakeIdp = {
  async ensureUser(request: { email: string; displayName: string }) {
    const existing = users.get(request.email);
    if (existing) return { user: existing, created: false, activationUrl: null };
    const user = { id: `qa-trial-user-${users.size + 1}`, email: request.email, displayName: request.displayName, status: "provisioned" };
    users.set(request.email, user);
    return { user, created: true, activationUrl: "https://example.invalid/synthetic-fixture" };
  },
  async findUserByEmail(value: string) { return users.get(value) ?? null; },
};
async function connect(database = "_system") {
  const db = new Surreal();
  connections.push(db);
  await db.connect(endpoint, { namespace, database, authentication, reconnect: false });
  return db;
}
beforeAll(async () => {
  // 正式 CI 的独立 memory 夹具；同一组回归也可在本地专用、已启动的 TiKV 夹具执行。
  const local = process.env.TEST_KIT_TRIAL_READY_FIXTURE_URL;
  if (local) {
    if (!/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/u.test(local)) throw new Error("local fixture required");
    endpoint = local;
    authentication = { username: "root", password: "root" }; // CI disposable TiKV
  } else {
    const port = pickForkPort();
    authentication = { username: "fixture", password: crypto.randomUUID() };
    endpoint = `ws://127.0.0.1:${port}/rpc`;
    child = Bun.spawn([process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`, "start", "--allow-all",
      "--no-banner", "--log", "none", "--bind", `127.0.0.1:${port}`, "--user", authentication.username,
      "--pass", authentication.password, "memory"], { stdout: "ignore", stderr: "ignore" });
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; } } catch { /* wait */ }
      await Bun.sleep(100);
    }
    if (!ready) throw new Error("isolated trial fixture unavailable");
  }
  system = await connect();
  await ensurePlatformContentSchema(system, { namespace });
  await system.use({ namespace, database: "_system" });
  await ensureSystemSchema(system, { namespace });
  inspector = await connect(); peer = await connect();
}, 120_000);
afterAll(async () => {
  await Promise.allSettled(connections.map(db => db.close()));
  child?.kill("SIGTERM");
  if (child) await child.exited;
}, 15_000);

function kit(db = system, options: { now?: () => Date; getSystemDb?: TestKitDeps["getSystemDb"] } = {}) {
  const invites = new InviteService({
    idp: async () => fakeIdp as never,
    store: new SurrealInviteAuditStore(async () => db),
    // trialReady 不应调用真实建库/产品/额度外部动作。
    workspaceCreator: { async createWorkspace() { throw new Error("unexpected fixture workspace creation"); } } as never,
    products: { async assign() { throw new Error("unexpected fixture product assignment"); } },
    allowance: {
      async balance() { throw new Error("unexpected fixture allowance read"); },
      async grant() { throw new Error("unexpected fixture allowance grant"); },
    },
    defaultProductRevision: async () => "product_plan_revision:fixture",
  });
  return new TestKitService({
    invites,
    members: { async addMember() { throw new Error("unexpected fixture member mutation"); } },
    getSystemDb: options.getSystemDb ?? (async () => ({ query: (sql, params) => db.query(sql, params).collect() })),
    idpFindUser: fakeIdp.findUserByEmail.bind(fakeIdp),
    reaperDeps: async () => { throw new Error("fixture must not enter reaper"); },
    emailPattern: "kit[+][a-z0-9-]+@example[.]invalid", maxActive: 32, now: options.now,
  });
}
function subject(name: string) { return users.get(email(name))!.id; }
function key(name: string) { return `personal:${subject(name)}`; }
async function snapshot(name: string) {
  const actorSubject = subject(name), accountKey = key(name);
  const [accounts, members, eligibility, subjects] = await inspector.query<[Record<string, unknown>[], Record<string,unknown>[], Record<string,unknown>[], Record<string,unknown>[]]>(`
    SELECT id, account_key, status, kind FROM billing_account WHERE account_key = $accountKey;
    SELECT id, role, status FROM billing_account_member WHERE billing_account.account_key = $accountKey AND subject = $subject;
    SELECT id, enabled, consumed_at, consumed_workspace, regranted_at, reason, approved_by, updated_at
      FROM pro_trial_eligibility WHERE billing_account.account_key = $accountKey;
    SELECT origin, expires_at FROM test_subject WHERE subject = $subject;
  `, { accountKey, subject: actorSubject }).collect();
  return { accounts, members, eligibility, subjects };
}
async function initialize(name: string, service = kit()) {
  expect(await service.provision(actor, input(name))).toMatchObject({ status: "completed", workspace: null });
  const after = await snapshot(name);
  expect(after.accounts).toHaveLength(1);
  expect(after.members).toHaveLength(1);
  expect(after.eligibility).toHaveLength(1);
  expect(after.eligibility[0]).toMatchObject({ enabled: true, approved_by: "test-kit" });
  expect(after.subjects[0]).toMatchObject({ origin });
  return after;
}
async function pending(name: string) {
  await system.query(`DEFINE EVENT fixture_trial_ready_reject ON TABLE pro_trial_eligibility WHEN $event = "CREATE"
    THEN { THROW "synthetic eligibility write rejected"; };`).collect();
  try {
    const result = await kit().provision(actor, input(name)).then(v => ({ result: v as Record<string, unknown> }), () => ({ rejected: true }));
    expect("rejected" in result || ("result" in result && result.result.registered === false)).toBe(true);
    const after = await snapshot(name);
    expect(after.subjects).toHaveLength(1);
    expect(after.accounts).toEqual([]);
    expect(after.members).toEqual([]);
    expect(after.eligibility).toEqual([]);
  } finally { await system.query("REMOVE EVENT fixture_trial_ready_reject ON TABLE pro_trial_eligibility;").collect(); }
}

describe("试用就绪资格初始化与重放（真实公司 fork）", () => {
  test("正常首次初始化、状态与列表重放不改资格或成员事实", async () => {
    const name = "normal";
    const before = await initialize(name);
    const svc = kit();
    expect(await svc.status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await svc.provision(actor, input(name))).toMatchObject({ status: "completed" });
    await svc.list(actor);
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("资格后段拒绝回滚账户与成员，原状态请求恢复后只初始化一次", async () => {
    const name = "rejected";
    await pending(name);
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    const after = await snapshot(name);
    expect(after.accounts).toHaveLength(1); expect(after.members).toHaveLength(1);
    expect(after.eligibility).toHaveLength(1); expect(after.eligibility[0]?.enabled).toBe(true);
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await snapshot(name)).toEqual(after);
  }, 30_000);

  test("旧初始化仅有个人计费账户和本人owner时补首份资格，不替换账户", async () => {
    const name = "legacy-account";
    await pending(name);
    await system.query(`
      CREATE billing_account:legacy_ready CONTENT {account_key:$accountKey,name:"Synthetic existing",kind:"personal",status:"active"};
      CREATE billing_account_member CONTENT {billing_account:billing_account:legacy_ready,subject:$subject,role:"owner",status:"active"};
    `, { accountKey: key(name), subject: subject(name) }).collect();
    const before = await snapshot(name);
    expect(before.accounts).toHaveLength(1); expect(before.members).toHaveLength(1); expect(before.eligibility).toEqual([]);
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    const after = await snapshot(name);
    expect(after.accounts).toEqual(before.accounts);
    expect(after.members).toEqual(before.members);
    expect(after.eligibility).toHaveLength(1); expect(after.eligibility[0]?.enabled).toBe(true);
  }, 30_000);

  test("已有明确撤销的资格不会因查询状态、列表或重放再获授权", async () => {
    const name = "revoked";
    await initialize(name);
    await setTrialEligibility(system, { accountKey: key(name), enabled: false, reason: "Synthetic revocation", subject: "fixture-operator" });
    const before = await snapshot(name);
    expect(before.eligibility[0]).toMatchObject({ enabled: false, approved_by: "fixture-operator" });
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await kit().provision(actor, input(name))).toMatchObject({ status: "completed" });
    await kit().list(actor);
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("已有消费证据的历史形态在真实数据库重放保持原字段、时间和归属", async () => {
    const name = "consumed-fixture";
    await initialize(name);
    // 只构造已标记合成库的消费后状态（与正常试用激活写入字段相同）。
    await system.query(`
      CREATE workspace:synthetic_consumed CONTENT {
        slug:"kit-synthetic-consumed", name:"Synthetic consumed", db_name:"ws_synthetic_consumed",owner_subject:$subject,status:"active",
        test_origin:$origin,test_expires_at:$expiry
      };
      UPDATE pro_trial_eligibility SET enabled=false, consumed_at=time::now(), consumed_workspace=workspace:synthetic_consumed
        WHERE billing_account.account_key=$accountKey AND enabled=true;
    `, { subject: subject(name), origin, expiry: new DateTime(new Date(Date.now() + 48 * 3600000)), accountKey: key(name) }).collect();
    const before = await snapshot(name);
    expect(before.eligibility[0]).toMatchObject({ enabled: false, consumed_at: expect.anything(), consumed_workspace: expect.anything() });
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await kit().provision(actor, input(name))).toMatchObject({ status: "completed" });
    await kit().list(actor);
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("消费记录不完整的资格待人工核对，不自动修补或重新授权", async () => {
    const name = "ambiguous";
    await initialize(name);
    // 只预置本地合成的历史歧义形态，不能从单一时间字段猜测领取是否完成。
    await system.query(`
      UPDATE pro_trial_eligibility SET enabled=false, consumed_at=time::now()
        WHERE billing_account.account_key=$accountKey;
    `, { accountKey: key(name) }).collect();
    const before = await snapshot(name);
    await expect(kit().status(actor, { email: email(name) })).rejects.toMatchObject({ code: "trial_ready_review" });
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("资格缺失却留有既有领取记录时待核对，不假定是首次初始化", async () => {
    const name = "claim-history";
    await pending(name);
    // 本地合成的历史不完整形态：账户与领取历史存在，资格记录已无法证明。
    await system.query(`
      CREATE billing_account:prior_claim CONTENT {account_key:$accountKey,name:"Synthetic prior claim",kind:"personal",status:"active"};
      CREATE billing_account_member CONTENT {billing_account:billing_account:prior_claim,subject:$subject,role:"owner",status:"active"};
      LET $at = time::now();
      CREATE pro_trial_claim:synthetic_history CONTENT {billing_account:billing_account:prior_claim,subject:$subject,
        name:"Synthetic history",slug:"kit-history-fixture",request_key:"synthetic-prior-request",
        started_at:$at,ends_at:$at+7d,offer:{fixture:true},state:"provisioning"};
    `, { accountKey: key(name), subject: subject(name) }).collect();
    const before = await snapshot(name);
    expect(before.accounts).toHaveLength(1); expect(before.eligibility).toEqual([]);
    const outcome = await kit().status(actor, { email: email(name) }).then(
      value => ({ pending: "registered" in value && value.registered === false, warning: "warning" in value ? value.warning : null }),
      error => ({ code: error.code }),
    );
    if ("code" in outcome) expect(outcome.code).toBe("trial_ready_review");
    else { expect(outcome.pending).toBe(true); expect(outcome.warning).toContain("待核对"); }
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("两个独立会话并发补首次资格只保留一个账户、owner与资格", async () => {
    const name = "concurrent";
    await pending(name);
    const results = await Promise.all([
      kit(system).status(actor, { email: email(name) }).catch(() => null),
      kit(peer).status(actor, { email: email(name) }).catch(() => null),
    ]);
    expect(results.some(result => result?.status === "completed")).toBe(true);
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    const after = await snapshot(name);
    expect(after.accounts).toHaveLength(1); expect(after.members).toHaveLength(1);
    expect(after.eligibility).toHaveLength(1); expect(after.eligibility[0]?.enabled).toBe(true);
  }, 30_000);

  test("到期及清理中的待初始化主体不获得新资格", async () => {
    const expired = "expired", clearing = "clearing";
    await pending(expired);
    await expect(kit(system, { now: () => new Date(Date.now() + 3 * 86400000) }).status(actor, { email: email(expired) }))
      .rejects.toMatchObject({ code: "trial_ready_inactive" });
    expect((await snapshot(expired)).accounts).toEqual([]);
    await pending(clearing);
    await system.query("UPDATE test_subject SET purge_in_progress=true WHERE subject=$subject;", { subject: subject(clearing) }).collect();
    await expect(kit().status(actor, { email: email(clearing) })).rejects.toMatchObject({ code: "purge_in_progress" });
    expect((await snapshot(clearing)).accounts).toEqual([]);
  }, 30_000);

  test("提交响应未知时不再次授予，原状态请求核对已提交资格", async () => {
    const name = "unknown-response";
    await pending(name);
    let commits = 0;
    const lost = kit(system, { getSystemDb: async () => ({
      async query(sql, params) {
        const result = await system.query(sql, params).collect();
        if (sql.includes("INSERT IGNORE INTO pro_trial_eligibility")) {
          commits++;
          throw new Error("synthetic response lost after commit");
        }
        return result;
      },
    }) });
    await expect(lost.status(actor, { email: email(name) })).rejects.toThrow("synthetic response lost");
    expect(commits).toBe(1);
    const before = await snapshot(name); expect(before.eligibility).toHaveLength(1);
    expect(await kit(peer).status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await snapshot(name)).toEqual(before);
  }, 30_000);

  test("清理只处理已认领测试主体的个人试用记录，保留其他账户和非测试资格", async () => {
    const name = "purge-trial";
    const bid = (await initialize(name)).accounts[0]!.id;
    const other = (await initialize("keep-trial")).accounts[0]!.id;
    const params = { origin, trialSubject: subject(name), personal: key(name), bids: [bid, other], bid, other };
    await system.query(`
      LET $start = time::now(); CREATE pro_trial_claim:cleanup SET billing_account=$bid, subject=$trialSubject, name="Synthetic", slug="kit-cleanup",
        request_key="cleanup", started_at=$start, ends_at=$start+7d, offer={fixture:true}, state="active";
      CREATE pro_trial_slot:cleanup SET billing_account=$bid, current_claim=pro_trial_claim:cleanup;
      CREATE pro_trial_job:cleanup SET subject=$trialSubject,account_key=$personal,request_key="cleanup",
        offer_revision="fixture",name="Synthetic",slug="kit-cleanup",state="succeeded";
    `, params).collect();
    const clean = () => system.query(`BEGIN; ${purgeTestKitTrial} COMMIT;`, params).collect();
    const counts = async () => (await inspector.query<unknown[][]>(`
      SELECT id FROM pro_trial_claim:cleanup; SELECT id FROM pro_trial_slot:cleanup;
      SELECT id FROM pro_trial_job:cleanup; SELECT id FROM pro_trial_eligibility WHERE billing_account=$bid;
      SELECT id FROM pro_trial_eligibility WHERE billing_account=$other;
    `, params).collect()).map(rows => rows.length);
    await clean();
    expect(await counts()).toEqual([1,1,1,1,1]);
    await system.query(`UPDATE test_subject SET purge_in_progress=true WHERE subject=$trialSubject;
      UPDATE pro_trial_eligibility SET approved_by="operator" WHERE billing_account=$bid;`,params).collect();
    await clean();
    expect(await counts()).toEqual([1,1,1,1,1]);
    await system.query('UPDATE pro_trial_eligibility SET approved_by="test-kit" WHERE billing_account=$bid;',params).collect();
    await clean();
    await clean();
    expect(await counts()).toEqual([0,0,0,0,1]);
  });

  test("真实本地试用领取后，开通状态重放不改消费证据且原领取仍可恢复", async () => {
    const name = "full-claim";
    await initialize(name);
    await seedQuotaPlans({ getDbSession: async () => system, namespace });
    const [revisions] = await system.query<[unknown[]]>("SELECT VALUE active_revision FROM quota_plan WHERE plan_key = 'trial';").collect();
    const offer: TrialOffer = {
      revision: "pro_trial_revision:fixture", productRevision: "product_plan_revision:fixture", resourceRevision: String(revisions[0]),
      researchRate: 2, rateRevision: 2, resourcePlanKey: "trial", collections: [{ key: "synthetic", label: "合成测试" }],
      allowance: 10, capacity: [{ label: "表", limit: 2 }], reminderHours: [24], fixture: true,
    };
    await system.query(`
      CREATE pro_trial_revision:fixture CONTENT { product_revision: product_plan_revision:fixture, duration_days: 7,
        research_rate: 2, rate_revision: 2, reminder_hours: [24], fixture: true, approved_by: "fixture", approval_reason: "synthetic" };
      CREATE pro_trial_configuration:current CONTENT { revision: pro_trial_revision:fixture, enabled: true, updated_by: "fixture" };
    `).collect();
    // 与已有 pro-trial.integration.test.ts 相同的合法合成 offer、本地真 creator 和交付替身。
    const store = new class extends SurrealTrialStore {
      override async offer() { return offer; }
    }(async () => system);
    const workspaceSessions = new Map<string, Surreal>();
    const creator = createWorkspaceCreator({
      namespace,
      generateId: () => "trial_ready_fixture_claim",
      loadTemplatePackScripts: async () => [],
      loadTemplateScripts: async () => [{ version: 1, name: "synthetic trial fixture",
        sql: await readFile(new URL("../../../shared/sql/workspace-template/002-tables-core.surql", import.meta.url), "utf8") }],
      deliverTrial: async () => {},
      getDbSession: async database => {
        if (database === "_system") return system;
        let ws = workspaceSessions.get(database);
        if (!ws) { ws = await connect(database); workspaceSessions.set(database, ws); }
        return ws;
      },
    });
    const service = new ProTrialService(store, creator, undefined, 30_000);
    const claimInput = { subject: subject(name), email: email(name), accountKey: key(name), name: "Synthetic trial fixture",
      slug: "kit-trial-ready-claim", key: "initial-fixture-claim", offerRevision: offer.revision };
    expect(await service.start(claimInput)).toMatchObject({ state: "active", slug: claimInput.slug });
    const consumed = await snapshot(name);
    expect(consumed.eligibility[0]).toMatchObject({ enabled: false, consumed_at: expect.anything(), consumed_workspace: expect.anything() });
    const [workspace] = await system.query<[Record<string, unknown>[]]>(
      "SELECT status, test_origin, test_expires_at FROM workspace WHERE slug = $slug;", { slug: claimInput.slug },
    ).collect();
    expect(workspace[0]).toMatchObject({ status: "active", test_origin: origin, test_expires_at: expect.anything() });
    expect(await kit().status(actor, { email: email(name) })).toMatchObject({ status: "completed" });
    expect(await kit().provision(actor, input(name))).toMatchObject({ status: "completed" });
    await kit().list(actor);
    expect(await snapshot(name)).toEqual(consumed);
    const realStore = new SurrealTrialStore(async () => system);
    expect(await realStore.claim(claimInput)).toMatchObject({ claim: { state: "active" }, lease: null });
    await expect(realStore.claim({ ...claimInput, key: "another-fixture-claim", slug: "kit-other-claim" }))
      .rejects.toMatchObject({ code: "trial-already-started" });
  }, 90_000);
});
