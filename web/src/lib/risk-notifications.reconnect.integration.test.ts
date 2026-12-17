import { afterEach, describe, expect, test } from "bun:test";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import { WRITE_MEMBER_RECHECK, WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";
import { materializeWorkspaceMigrationSql } from "@surreal-ck/server/acceptance-harness/workspace-migrations";
import { eq, RecordId, Surreal, Table } from "surrealdb";
import { homedir } from "node:os";
import {
  loadRiskNotifications,
  resolveOfficeRequest,
  resolveRiskNotification,
  watchNotificationInbox,
} from "./risk-notifications";
import { createBrowserConn, createSurrealClient, type LiveTableOptions, type SurrealConn } from "./surreal";
import { monitorMembership, type MembershipChange } from "./workspace-membership";
import { monitorWorkspaceWriteState } from "./workspace-write-state";

/**
 * VO03/AC8 收件箱断线重连（真实 SurrealDB fork + 真实 WebSocket 中断）：
 * 员工请求经同一 user_notification 收件箱到达 participant 会话；连接被强制
 * 切断后 Web 调度器重连并恢复会话。观测点：
 * - managed live 订阅在重连后自动重注册——重连后的新变更仍然推送；
 * - 但断开窗口内的变更不会补推——必须由 connected 后补快照收敛；
 * - 重连后 participant 身份恢复：请求终态 CAS 与债权提醒老路径都可用。
 */

const opened: Pick<SurrealConn, "close">[] = [];
const fixtureCleanup: Array<() => void> = [];

afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((db) => db.close()));
  for (const cleanup of fixtureCleanup.splice(0)) cleanup();
});

/** 断线原语：真实关闭底层 WebSocket（服务端仍在运行）。 */
class CuttableSocket extends WebSocket {
  static #open = new Set<CuttableSocket>();

  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    CuttableSocket.#open.add(this);
    this.addEventListener("close", () => CuttableSocket.#open.delete(this));
  }

  static severAll(): void {
    for (const socket of [...CuttableSocket.#open]) socket.close();
  }
}

type Fixture = {
  url: string;
  namespace: string;
  database: string;
  issuer: string;
  privateKey: CryptoKey;
  root: Surreal;
};

function base64url(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** 与 server fixture 等价的 ES256 JWT，零依赖版（WebCrypto 签名）。 */
async function jwt(fixture: Fixture, sub: string, ac: "admin" | "participant"): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: "fixture", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    iss: fixture.issuer,
    sub,
    ns: fixture.namespace,
    db: fixture.database,
    ac,
    email: `${sub}@example.test`,
    iat: now,
    exp: now + 120,
  };
  if (ac === "admin") claims.RL = ["Owner"];
  const payload = base64url(JSON.stringify(claims));
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    fixture.privateKey,
    new TextEncoder().encode(`${header}.${payload}`),
  ));
  return `${header}.${payload}.${base64url(signature)}`;
}

async function setupFixture(database: string, runtimeMigrations = false): Promise<Fixture> {
  const port = 23000 + Math.floor(Math.random() * 10000);
  const password = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey))
    .toString("base64");
  const publicKey =
    `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----`;
  const issuer = "https://vo03-web-fixture.example.test";
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn(
    [binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "test", "--pass", password, "memory"],
    { stdout: "ignore", stderr: "ignore" },
  );
  const namespace = "main";
  const root = new Surreal();
  opened.push(root);
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
      await Bun.sleep(50);
    }
    const url = `ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username: "test", password });
    await root.query(
      `DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}; USE DB ${database};`,
    ).collect();
    await root.use({ namespace, database });
    for (const script of await loadTemplateScripts({ oidcJwksUrl: `${issuer}/jwks` })) {
      // 本地 fork 可能未启用 jwks feature；只替换签名验证来源，保留生产 access 定义。
      const prepared = runtimeMigrations
        ? await materializeWorkspaceMigrationSql({ query: (text, params) => root.query(text, params).collect() }, script)
        : script.sql;
      const sql = prepared.replaceAll(
        `JWT URL "${issuer}/jwks"`,
        `JWT ALGORITHM ES256 KEY ${JSON.stringify(publicKey)}`,
      );
      await root.query(sql).collect();
    }
    await root.query(`
      CREATE user:owner CONTENT {
        subject: "owner-sub", email: "owner@example.test", display_name: "Owner",
        kind: "human", is_admin: true
      };
      CREATE user:member CONTENT {
        subject: "member-sub", email: "member@example.test", display_name: "Member",
        kind: "human", is_admin: false
      };
      CREATE user:ve_pm CONTENT {
        subject: "ve-pm", email: "pm@virtual.test", display_name: "项目经理",
        kind: "virtual", virtual_profile: { status: "active" }
      };
    `).collect();
    fixtureCleanup.push(() => { proc.kill(); });
    return { url, namespace, database, issuer, privateKey: keys.privateKey, root };
  } catch (cause) {
    proc.kill();
    throw cause;
  }
}

/** 经可断开的真实 WebSocket 建立的 participant 浏览器连接。 */
async function memberConn(fixture: Fixture, page?: { visibilityState: DocumentVisibilityState } & EventTarget): Promise<SurrealConn> {
  const client = createSurrealClient({
    factory: () => createBrowserConn(new Surreal({ websocketImpl: CuttableSocket }) as never),
    environment: page ? {
      page, now: Date.now, random: () => 0,
      schedule(fn, ms) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
    } : undefined,
  });
  const conn = await client.connectSurreal({
    url: fixture.url,
    namespace: fixture.namespace,
    dbName: fixture.database,
    rawToken: await jwt(fixture, "member-sub", "participant"),
  });
  opened.push(conn);
  return conn;
}

/** admin JWT 会话：office_task 的 assigner 依赖 fn::current_user()，root 为 NONE。 */
async function adminConn(fixture: Fixture): Promise<Surreal> {
  const db = new Surreal();
  opened.push(db);
  await db.connect(fixture.url);
  await db.authenticate(await jwt(fixture, "owner-sub", "admin"));
  return db;
}

/** 等 SDK 完成一次断线重连；必须在切断前调用，拿到下一次 connected 的 promise。 */
function waitForReconnect(conn: SurrealConn): () => Promise<void> {
  let resolveNext!: () => void;
  const next = new Promise<void>((resolve) => {
    resolveNext = resolve;
  });
  const off = conn.subscribe("connected", () => {
    off();
    resolveNext();
  });
  return () => next;
}

async function waitFor<T>(
  fn: () => Promise<T | null | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | false = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last != null && last !== false) return last;
    await Bun.sleep(60);
  }
  throw new Error("waitFor 超时：" + JSON.stringify(last));
}

describe("VO03 收件箱断线重连（真实 fork + 真实 WS 中断）", () => {
  test("断线窗口变更不补推、connected 补快照收敛；重连后 LIVE 恢复且 participant 可解决请求与债权提醒", async () => {
    const fixture = await setupFixture("ws_vo03_web_reconnect");
    const member = await memberConn(fixture);
    const writeState = monitorWorkspaceWriteState(member, () => {});
    await writeState.ready;
    const admin = await adminConn(fixture);

    // 员工发问 + 既有债权提醒：同一收件箱视图。office_task.assigner 依赖
    // fn::current_user()，必须经 admin 会话创建；通知由 root 写入（等价虚拟
    // 员工会话的落库结果，本测试不覆盖员工写入路径——server 纵切已覆盖）。
    await admin.query(`
      CREATE office_task:web_ask CONTENT { goal: "断线期间的请求", assignee: user:ve_pm };
    `).collect();
    await fixture.root.query(`
      CREATE user_notification:req_ask CONTENT {
        dedupe_key: "web-req-ask", to_user: user:member, from_employee: user:ve_pm,
        purpose: "office-request", title: "按哪笔债权为准？", body: "金额一致日期不同",
        severity: "warning", task: office_task:web_ask,
        payload: { prompt: "按哪笔为准？", question_type: "free-text" }
      };
      CREATE user_notification:risk_keep CONTENT {
        dedupe_key: "web-risk-keep", to_user: user:member, from_employee: user:ve_pm,
        purpose: "claims-risk", title: "材料缺失", body: "缺少签收单", severity: "warning"
      };
    `).collect();

    // 收件箱快照 + 与组件一致的数据通道（LIVE + connected 补快照）。
    let latest = await loadRiskNotifications(member);
    expect(latest.map((n) => n.id)).toContain("user_notification:req_ask");
    expect(latest.map((n) => n.id)).toContain("user_notification:risk_keep");
    let refreshCount = 0;
    const unwatch = watchNotificationInbox(member, () => {
      refreshCount += 1;
      // fire-and-forget：断线/关闭窗口内被 terminate 的刷新是预期内的失败，
      // connected 补快照会再次收敛；缺 catch 会被 bun 计为 unhandled error。
      void loadRiskNotifications(member).then((rows) => {
        latest = rows;
      }).catch(() => undefined);
    });
    // 独立观测原始 LIVE 流：区分"断线窗口是否被重放"与"重连后是否恢复"。
    const liveIds: string[] = [];
    const liveResumed = Promise.withResolvers<void>();
    await member.liveTable("user_notification", (msg) => {
      liveIds.push(`${msg.action}:${String(msg.value?.id ?? "")}`);
    }, {
      onSubscribed(resumed) { if (resumed) liveResumed.resolve(); },
    });

    // 基线：断线前的变更经 LIVE 推送并触发刷新。
    await fixture.root.query(`CREATE user_notification:req_baseline CONTENT {
      dedupe_key: "web-req-baseline", to_user: user:member, from_employee: user:ve_pm,
      purpose: "office-request", title: "基线请求", body: "断线前",
      severity: "warning", task: office_task:web_ask,
      payload: { prompt: "基线", question_type: "free-text" }
    };`).collect();
    await waitFor(async () =>
      liveIds.includes("CREATE:user_notification:req_baseline") ? true : null);
    await waitFor(async () =>
      latest.some((n) => n.id === "user_notification:req_baseline") ? true : null);

    // 断线：切断底层 WS；断开窗口内由其他会话写入新请求——该变更不会补推。
    const reconnected = waitForReconnect(member);
    CuttableSocket.severAll();
    await fixture.root.query(`CREATE user_notification:req_gap CONTENT {
      dedupe_key: "web-req-gap", to_user: user:member, from_employee: user:ve_pm,
      purpose: "office-request", title: "断线窗口请求", body: "断线期间创建",
      severity: "warning", task: office_task:web_ask,
      payload: { prompt: "窗口内", question_type: "free-text" }
    };`).collect();
    await reconnected();

    // 观测 1：LIVE 不重放断线窗口的 req_gap（给一小段窗口确认没有推送到达）。
    await Bun.sleep(400);
    expect(liveIds.includes("CREATE:user_notification:req_gap")).toBe(false);
    // 观测 2：connected 触发的补快照让收件箱收敛到数据库真相。
    await waitFor(async () =>
      latest.some((n) => n.id === "user_notification:req_gap") ? true : null);
    const refreshesAfterReconnect = refreshCount;

    // 观测 3：重连后 LIVE 已重注册——新变更照常推送。
    await liveResumed.promise;
    await fixture.root.query(`CREATE user_notification:req_after CONTENT {
      dedupe_key: "web-req-after", to_user: user:member, from_employee: user:ve_pm,
      purpose: "office-request", title: "重连后请求", body: "重连后创建",
      severity: "warning", task: office_task:web_ask,
      payload: { prompt: "重连后", question_type: "free-text" }
    };`).collect();
    await waitFor(async () =>
      liveIds.includes("CREATE:user_notification:req_after") ? true : null);
    await waitFor(async () => refreshCount > refreshesAfterReconnect ? true : null);

    // 观测 4：重连后 participant 身份恢复——请求 CAS 终态与债权提醒老路径可用。
    const resolved = await resolveOfficeRequest(member, "user_notification:req_ask", {
      action: "answered",
      text: "以先到期的为准",
    });
    expect(resolved.status).toBe("resolved");
    const again = await resolveOfficeRequest(member, "user_notification:req_ask", {
      action: "rejected",
      text: "改口",
    });
    expect(again).toMatchObject({ status: "already-resolved", answerAction: "answered" });
    await resolveRiskNotification(member, "user_notification:risk_keep", "已补齐材料");
    latest = await loadRiskNotifications(member);
    const askRow = latest.find((n) => n.id === "user_notification:req_ask");
    expect(askRow?.answerAction).toBe("answered");
    expect(askRow?.answerText).toBe("以先到期的为准");
    // claims-risk 终态行不再出现在收件箱快照。
    expect(latest.some((n) => n.id === "user_notification:risk_keep")).toBe(false);

    unwatch();
    writeState.stop();
  }, 60_000);
});

test("同库真实 LIVE：只看本人的身份变更；正常降级或停用后提示重建工作区", async () => {
  const fixture = await setupFixture("ws_member_change");
  const member = await memberConn(fixture);
  const admin = createBrowserConn(await adminConn(fixture) as never);
  const changes: string[] = [];
  const onChange = (reason: MembershipChange) => { changes.push(reason); };
  const watches = [
    monitorMembership(member, "member-sub", "participant", onChange),
    monitorMembership(admin, "owner-sub", "admin", onChange),
  ];
  try {
    // 同一连接的后续 LIVE 已注册，说明本人监听也已提交。
    await Promise.all([member, admin].map(async (conn) => {
      const stop = await conn.liveTable("user", () => {}, { memberSubject: "probe-sub" });
      await stop();
    }));
    expect(changes).toEqual([]);
    await fixture.root.query("UPDATE user:owner SET is_admin = false").collect();
    await waitFor(async () => changes.length === 1);
    expect(changes).toEqual(["demoted"]);
    await fixture.root.query("UPDATE user:member SET disabled_at = time::now()").collect();
    await waitFor(async () => changes.length === 2);
    expect(changes).toEqual(["demoted", "removed"]);
  } finally {
    for (const watch of watches) watch.stop();
  }
}, 30_000);

/** Diagnostic fixture artifacts only: neither application nor engine logging is changed. */
async function membershipNotificationTrace(scenario: "visible" | "filter" | "background") {
  const fixture = await setupFixture("ws_membership_trace", scenario === "filter");
  if (scenario === "filter") {
    // The written 104 file alone declares the function; the actual migration
    // executor adds the SELECT predicate to user (and the other business tables).
    const [info] = await fixture.root.query<[{ tables: { user: string } }]>("INFO FOR DB;").collect();
    expect(info.tables.user).toContain("fn::record_member_active()");
  }
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const member = await memberConn(fixture, page);
  const source = createBrowserConn(fixture.root as never);
  const event = crypto.randomUUID();
  const marks: Array<{ stage: string; ms: number; eventId?: string }> = [];
  const now = performance.now();
  const mark = (stage: string, eventId?: string) => marks.push({
    stage, ms: Math.round((performance.now() - now) * 10) / 10, ...(eventId ? { eventId } : {}),
  });
  const seen = (stage: string) => marks.some((mark) => mark.stage === stage);
  const controlStop = await source.liveTable("user", ({ eventId }) => mark("source_frame", eventId), {
    memberSubject: "member-sub",
  });
  const observed: SurrealConn = {
    ...member,
    get status() { return member.status; },
    liveTable(table, receive, options?: LiveTableOptions) {
      return member.liveTable(table, (message) => {
        mark("member_frame", message.eventId);
        receive(message);
      }, {
        ...options,
        onSubscribed(resumed) {
          mark("member_registered");
          options?.onSubscribed?.(resumed);
        },
        onPaused() {
          mark("member_paused");
          options?.onPaused?.();
        },
      });
    },
  };
  const watch = monitorMembership(observed, "member-sub", "participant", (reason) => mark(reason));
  try {
    await waitFor(async () => seen("member_registered"));
    const ownMembership = "SELECT id FROM user WHERE id = fn::current_user() LIMIT 1;";
    expect(await member.query(ownMembership)).toHaveLength(1);
    if (scenario === "background") {
      page.visibilityState = "hidden";
      page.dispatchEvent(new Event("visibilitychange"));
    }
    const update = (userId: string, action: "control" | "revoke") => source.query(
      action === "control" ? "UPDATE $userRecord SET display_name = 'unrelated' RETURN NONE;"
        : "UPDATE $userRecord SET disabled_at = time::now() RETURN NONE;",
      { userRecord: new RecordId("user", userId) },
    );
    await update("ve_pm", "control");
    await Bun.sleep(200);
    expect(seen("source_frame")).toBe(false);
    expect(seen("member_frame")).toBe(false);
    // Same parameterized soft removal used by MemberManager; database response
    // and a separately observed outgoing root-control LIVE frame are distinct.
    mark("remove_start");
    await update("member", "revoke");
    mark("remove_ack");
    await waitFor(async () => seen("source_frame"));
    if (scenario === "visible") await waitFor(async () => seen("removed"));
    if (scenario === "filter" || scenario === "background") await Bun.sleep(550);
    if (scenario === "filter") {
      expect(await member.query(ownMembership)).toEqual([]);
      mark("member_query_empty");
    }
    const sourceEvent = marks.find(({ stage }) => stage === "source_frame")?.eventId;
    const clientEvent = marks.find(({ stage }) => stage === "member_frame")?.eventId;
    if (scenario === "visible" && sourceEvent && clientEvent) expect(clientEvent).toBe(sourceEvent);
    console.log("MEMBERSHIP_LIVE_TRACE", JSON.stringify({ scenario, event, marks }));
    return marks.map(({ stage }) => stage);
  } finally {
    watch.stop();
    await controlStop();
  }
}

test("成员 LIVE 实际登记，源端发帧，目标回读；无关行不触发", async () => {
  expect(await membershipNotificationTrace("visible")).toEqual(expect.arrayContaining([
    "member_registered", "remove_start", "remove_ack", "source_frame", "member_frame", "removed",
  ]));
}, 20_000);

test("真实 104 动态迁移：本人 LIVE 已登记、源端有帧，但被撤者权限过滤", async () => {
  const stages = await membershipNotificationTrace("filter");
  expect(stages).toEqual(expect.arrayContaining(["member_registered", "remove_ack", "source_frame", "member_query_empty"]));
  expect(stages).not.toContain("member_frame");
  expect(stages).not.toContain("removed");
}, 20_000);

test("诊断：旧代码隐藏标签页会主动暂停本人 LIVE，源端有帧也不能收到", async () => {
  const stages = await membershipNotificationTrace("background");
  expect(stages).toEqual(expect.arrayContaining(["member_registered", "member_paused", "remove_ack", "source_frame"]));
  expect(stages).not.toContain("member_frame");
  expect(stages).not.toContain("removed");
}, 20_000);

test("本人专用的无内容唤醒、异主体隔离、事务取消及非控制面拒写", async () => {
  const fixture = await setupFixture("ws_membership_signal_prototype", true);
  await fixture.root.query(`
    CREATE user:other SET subject = 'other-sub', email = 'other@example.test',
      kind = 'human', is_admin = false;
  `).collect();
  const clientFor = async (subject: string) => {
    const conn = new Surreal();
    opened.push(conn);
    await conn.connect(fixture.url);
    await conn.authenticate(await jwt(fixture, subject, "participant"));
    return conn;
  };
  const [member, other, admin] = await Promise.all([
    clientFor("member-sub"), clientFor("other-sub"), adminConn(fixture),
  ]);
  const target = new RecordId(WORKSPACE_MEMBER_RECHECK, "member-sub");
  const table = new Table(WORKSPACE_MEMBER_RECHECK);
  const [definition] = await fixture.root.query<[{ accesses: Record<string, string> }]>("INFO FOR DB;").collect();
  const otherWorkspace = "ws_membership_elsewhere";
  await fixture.root.query(`DEFINE DATABASE ${otherWorkspace};`).collect();
  const alt = await fixture.root.forkSession();
  try {
    await alt.use({ namespace: fixture.namespace, database: otherWorkspace });
    const files = await loadTemplateScripts();
    for (const file of files.filter(({ version }) => version === 2 || version === 105)) await alt.query(file.sql).collect();
    await alt.query(definition.accesses.participant!).collect();
    await alt.query(`CREATE user:member SET subject = 'member-sub', email = 'member@example.test',
      kind = 'human', is_admin = false;`).collect();
  } finally { await alt.closeSession(); }
  const elsewhere = new Surreal();
  opened.push(elsewhere);
  await elsewhere.connect(fixture.url);
  await elsewhere.authenticate(await jwt({ ...fixture, database: otherWorkspace }, "member-sub", "participant"));

  const [sourceLive, ownLive, otherLive, elsewhereLive] = await Promise.all([
    fixture.root.live(table).fields("revision").where(eq("id", target)),
    member.live(table).fields("revision").where(eq("id", target)),
    other.live(table).fields("revision").where(eq("id", target)),
    elsewhere.live(table).fields("revision").where(eq("id", target)),
  ]);
  const marks: { stage: string; at: number }[] = [];
  const mark = (stage: string) => marks.push({ stage, at: performance.now() });
  const seen = (stage: string) => marks.some(x => x.stage === stage);
  const revisions: string[] = [];
  const off = [sourceLive.subscribe(({ value }) => { mark("source_frame"); revisions.push(String(value.revision)); }),
    ownLive.subscribe(({ value }) => { mark("own_frame"); revisions.push(String(value.revision)); }),
    otherLive.subscribe(() => mark("other_frame")), elsewhereLive.subscribe(() => mark("other_workspace_frame"))];
  try {
    mark("all_registered");
    const updateHint = "UPSERT $target SET revision = rand::uuid(), expires_at = time::now() + 2h RETURN NONE;";
    for (const wrong of [member, other, admin]) {
      await wrong.query(updateHint, { target }).collect().catch(() => undefined);
    }
    expect(await fixture.root.query("SELECT id FROM $target;", { target }).collect()).toEqual([[]]);
    const event = crypto.randomUUID();
    const params = { targetSubject: "member-sub", revision: event };
    await fixture.root.query(`BEGIN TRANSACTION; ${WRITE_MEMBER_RECHECK} CANCEL TRANSACTION;`, params)
      .collect().catch(() => undefined);
    await Bun.sleep(330);
    expect(marks.map(x => x.stage)).toEqual(["all_registered"]);
    expect(await fixture.root.query("SELECT id FROM $target;", { target }).collect()).toEqual([[]]);
    mark("remove_start");
    await fixture.root.query(`BEGIN TRANSACTION; UPDATE user:member SET disabled_at = time::now();
      ${WRITE_MEMBER_RECHECK} COMMIT TRANSACTION;`, params).collect();
    mark("remove_ack");
    await waitFor(async () => seen("source_frame") && seen("own_frame"));
    expect(revisions).toEqual([event, event]);
    expect(seen("other_frame")).toBe(false);
    expect(seen("other_workspace_frame")).toBe(false);
    const data = "SELECT id FROM $target;";
    expect((await member.query(data, { target }).collect())[0]).toHaveLength(1);
    expect(await other.query(data, { target }).collect()).toEqual([[]]);
    // An actual database Owner can read reserved metadata under native
    // system RBAC. Do not confuse client application isolation with this role.
    expect((await admin.query(data, { target }).collect())[0]).toHaveLength(1);
    expect(await elsewhere.query(data, { target }).collect()).toEqual([[]]);
    expect(await other.query("SELECT id FROM workspace_member_recheck;").collect()).toEqual([[]]);
    expect(await member.query("SELECT id FROM user WHERE id = fn::current_user();").collect()).toEqual([[]]);
    console.log("P2_SIGNAL_PROTOTYPE", JSON.stringify({ event, stages: marks.map(({ stage, at }) => ({ stage, ms: Math.round((at-marks[0]!.at)*10)/10 })) }));
  } finally {
    off.forEach(stop => stop());
    await Promise.allSettled([sourceLive.kill(), ownLive.kill(), otherLive.kill(), elsewhereLive.kill()]);
  }
}, 30_000);

test("管理员页面只收本人提醒，真实 JWT Owner 降级或移除均可收起", async () => {
  const fixture = await setupFixture("ws_membership_admin_signal", true);
  await fixture.root.query(`
    CREATE user:removed_admin SET email = 'remove-owner@example.test', subject = 'remove-owner',
      kind = 'human', is_admin = true;
  `).collect();
  const subjects = ["owner-sub", "remove-owner"] as const;
  const changes: { subject: typeof subjects[number]; reason: MembershipChange; at: number }[] = [];
  const checks: typeof subjects[number][] = [];
  const ready = new Set<typeof subjects[number]>();
  const watches = await Promise.all(subjects.map(async (subject) => {
    const proxy = createSurrealClient({ factory: () => createBrowserConn(new Surreal() as never) });
    const direct = await proxy.connectSurreal({
      url: fixture.url, namespace: fixture.namespace, dbName: fixture.database,
      rawToken: await jwt(fixture, subject, "admin"),
    });
    opened.push(direct);
    const conn: SurrealConn = {
      ...direct,
      get status() { return direct.status; },
      liveTable(table, receive, options) {
        return direct.liveTable(table, receive, { ...options, onSubscribed(resumed) {
          ready.add(subject);
          options?.onSubscribed?.(resumed);
        }});
      },
    };
    return monitorMembership(conn, subject, "admin", (reason) => changes.push({ subject, reason, at: performance.now() }),
      async () => {
        checks.push(subject);
        const [[member]] = await fixture.root.query<[{ disabled_at?: unknown; is_admin: boolean }[]]>(
          "SELECT disabled_at, is_admin FROM user WHERE subject = $subject LIMIT 1;", { subject },
        ).collect();
        return !member || member.disabled_at != null ? "removed" : member.is_admin ? "admin" : "participant";
      });
  }));

  try {
    await waitFor(async () => ready.size === 2);
    const write = (targetSubject: string, action: string) => fixture.root.query(
      `BEGIN TRANSACTION; ${action} ${WRITE_MEMBER_RECHECK} COMMIT TRANSACTION;`,
      { targetSubject, revision: crypto.randomUUID() },
    ).collect();
    await write("member-sub", "");
    await Bun.sleep(300);
    expect(checks).toEqual([]);
    expect(changes).toEqual([]);
    const demoteStart = performance.now();
    await write("owner-sub", "UPDATE user:owner SET is_admin = false;");
    await waitFor(async () => changes.length === 1);
    expect(changes[0]).toMatchObject({ subject: "owner-sub", reason: "demoted" });
    expect(changes[0]!.at - demoteStart).toBeLessThan(10_000);
    expect(checks).toEqual(["owner-sub"]);

    const removeStart = performance.now();
    await write("remove-owner", "UPDATE user:removed_admin SET disabled_at = time::now();");
    await waitFor(async () => changes.length === 2);
    expect(changes[1]).toMatchObject({ subject: "remove-owner", reason: "removed" });
    expect(changes[1]!.at - removeStart).toBeLessThan(10_000);
    expect(checks).toEqual(["owner-sub", "remove-owner"]);
    console.log("P2_ADMIN_ISOLATED", {
      unrelatedAdminChecks: 0, demotedMs: Math.round(changes[0]!.at - demoteStart), removedMs: Math.round(changes[1]!.at - removeStart),
    });
  } finally {
    for (const watch of watches) watch.stop();
  }
}, 35_000);
