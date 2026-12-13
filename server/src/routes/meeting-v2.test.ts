import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { EgressStatus, ParticipantInfo, Room, WebhookEvent } from "@livekit/protocol";
import { PrivateMeetingSfu } from "../meeting/sfu";
import { Hono } from "hono";
import { Surreal } from "surrealdb";
import { loadTemplateScripts } from "@surreal-ck/shared/workspace-template";
import type { AppBindings } from "../hono-types";
import { requireOidc } from "../middleware/oidc";
import { handleError } from "../middleware/error";
import { MeetingV2, type MeetingRoomState, type MeetingStore } from "./meeting-v2-state";
import { SurrealMeetingStore } from "./meeting-v2-store";
import { createMeetingV2Routes } from "./meeting-v2";

const database = "ws_0123456789ab";
const namespace = "main";
const origin = "https://meeting.test";
const key = "fixture-meeting-key";
const room = "8".repeat(64);
const endpoint = "/api/meeting/v2";

class MemoryMeetingStore implements MeetingStore {
  #rooms = new Map<string, { revision: number; state: MeetingRoomState }>();
  async read(db: string, id: string) { return structuredClone(this.#rooms.get(db + id) ?? null); }
  async write(db: string, id: string, revision: number | null, state: MeetingRoomState) {
    if ((this.#rooms.get(db + id)?.revision ?? null) !== revision) return false;
    this.#rooms.set(db + id, { revision: (revision ?? -1) + 1, state: structuredClone(state) });
    return true;
  }
}

function fixture(store: MeetingStore, clock = Date.now, media?: PrivateMeetingSfu, checkActivity: () => Promise<boolean> = async () => true) {
  const service = new MeetingV2(store, key, clock, media);
  const app = new Hono<AppBindings>().route("/", createMeetingV2Routes({
    service, origin, sourceIp: () => "192.0.2.1", checkActivity,
    workspaceScope: { resolveCollaborationScope: async () => ({ kind: "participant", scope: { db: database, ac: "participant" } }) },
    requireUser: () => async (c, next) => {
      const subject = c.req.header("authorization");
      if (!subject) return requireOidc()(c, next);
      c.set("user", { subject, rawToken: subject, email: "fixture@example.test", raw: { db: database, ac: "participant", exp: Math.floor(clock() / 1000) + 3600 } });
      await next();
    },
    inviteSubjects: async (_db, recipients) => recipients,
  })).onError(handleError);
  const request = (kind: "guest" | "member", op: string, data: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    app.request(endpoint + "/" + kind, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ op, ...data }),
    });
  const member = (op: string, data: Record<string, unknown> = {}, subject = "host") =>
    request("member", op, { room, join_id: room, ...data }, { authorization: subject });
  const host = (action: string, data: Record<string, unknown> = {}) => member("guest_host", { action, ...data });
  const guest = (op: string, data: Record<string, unknown> = {}, cookie = "") => request("guest", op, data, { cookie });
  return { service, app, member, host, guest, request };
}

type Fixture = ReturnType<typeof fixture>;
async function issue(f: Fixture, code = "012345") {
  const res = await f.host("rotate", { code });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}
async function open(f: Fixture, token: string, code = "012345") {
  const res = await f.guest("open", { name: "访客甲", token, code });
  expect(res.status).toBe(200);
  const set = res.headers.get("set-cookie") ?? "";
  expect(set).toContain("HttpOnly");
  expect(set).toContain("Secure");
  expect(set).toContain("SameSite=Lax");
  return set.split(";")[0] ?? "";
}

async function admitted(f: Fixture) {
  expect((await f.member("create", { nonce: room })).status).toBe(200);
  expect(await (await f.host("status")).json()).toEqual({ enabled: false, locked: false, expires: null, guests: [] });
  const token = await issue(f);
  const cookie = await open(f, token);
  expect(await (await f.guest("status", {}, cookie)).json()).toEqual({ status: "waiting" });
  for (const op of ["snapshot", "connect", "poll_offers", "poll_answers", "ice", "post_offer", "end"]) {
    const res = await f.guest(op, {}, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "meeting-denied", message: "会议请求被拒绝" } });
  }
  const list = await (await f.host("status")).json() as { guests: { id: string }[] };
  const id = list.guests[0]?.id ?? "";
  expect((await f.member("guest_host", { action: "admit", id }, "uninvited")).status).toBe(403);
  expect((await f.host("admit", { id })).status).toBe(200);
  const connectionResponse = await f.guest("connect", {}, cookie);
  expect(connectionResponse.status).toBe(200);
  const connected = await connectionResponse.json() as {
    connection: string; snapshot: { local_join: string; workspace: string; members: { member: string; join_id: string }[] };
  };
  expect(connected.snapshot.workspace).toBe("meeting");
  expect(connected.snapshot.members.some((member) => member.member.startsWith("guest:"))).toBe(true);
  return { ...connected, id, cookie, token };
}

function mediaFixture(store = new MemoryMeetingStore()) {
  // SDK 用墙钟签 nbf；验证时使用同一墙钟（加可控偏移），不能冻结在夹具创建的上一秒。
  let offset = 0;
  const clock = () => Date.now() + offset;
  const capturedBy: string[] = [];
  const service = new PrivateMeetingSfu({ privateUrl: "http://127.0.0.1:1", signalUrl: "https://media.test", key, secret: key, maxSeats: 4 }, {
    createRoom: async ({ name }) => new Room({ name }), listRooms: async () => [], deleteRoom: async () => {},
    listParticipants: async () => [], removeParticipant: async () => {}, updateParticipant: async () => new ParticipantInfo(),
    updateRoomMetadata: async (name, metadata) => new Room({ name, metadata }),
  }, clock, async () => {}, async (_db, _id, actor) => {
    capturedBy.push(actor);
    return { ready: async () => {}, append: async () => {}, close: async () => {}, stop: async () => {}, canStop: async () => true, resume() {} };
  });
  return { ...fixture(store, clock, service), sfu: service, store, capturedBy, advance: (ms: number) => { offset += ms; } };
}
test("Mesh 旧端逐一关轨；仅主持人启动，迟到访客确认后取得限房 SFU 媒体并可立即撤销", async () => {
  const f = mediaFixture();
  try {
    const { connection, cookie, token } = await admitted(f);
    const g = (op: string, fields: Record<string, unknown> = {}) => f.guest(op, { connection, ...fields }, cookie);
    expect((await g("promote_recording")).status).toBe(403);
    const p = await f.member("promote_recording");
    expect(p.status).toBe(200);
    const { generation } = await p.json() as { generation: number };
    expect((await f.member("media_ack", { generation })).status).toBe(200);
    expect(f.capturedBy).toEqual([]);
    for (const op of ["ice", "poll_offers", "post_offer"]) expect((await g(op)).status).toBe(409);
    expect((await g("media_credentials", { generation, consent: true })).status).toBe(409);
    expect((await g("media_ack", { generation })).status).toBe(200);
    expect(f.capturedBy).toEqual([]);
    expect(await (await f.member("media_ack", { generation })).json()).toMatchObject({ topology: "sfu", recording: true });
    expect(f.capturedBy).toEqual(["host"]);
    const lateCookie = await open(f, token);
    expect((await f.guest("media_credentials", { generation, consent: true }, lateCookie)).status).not.toBe(200);
    const { guests } = await (await f.host("status")).json() as { guests: { id: string; status: string }[] };
    const lateId = guests.find(({ status }) => status === "waiting")!.id;
    await f.host("admit", { id: lateId });
    const joined = await (await f.guest("connect", {}, lateCookie)).json() as { connection: string; snapshot: { media: { recording: boolean } } };
    expect(joined.snapshot.media.recording).toBe(true);
    const late = (op: string, consent = false) => f.guest(op, { connection: joined.connection, generation, consent }, lateCookie);
    expect((await late("media_credentials")).status).toBe(403);
    const grant = await (await late("media_credentials", true)).json() as { token: string; role: string };
    expect(grant.role).toBe("speaker");
    expect(await f.sfu.authorizeSignal(grant.token)).toBeDefined();
    expect((await late("stop_recording")).status).toBe(403);
    expect((await f.host("remove", { id: lateId })).status).toBe(200);
    expect(await f.sfu.authorizeSignal(grant.token)).toBeUndefined();
    expect((await late("media_credentials", true)).status).not.toBe(200);
    const privateId = (await f.store.read(database, room))!.state.media!.room!;
    await f.sfu.observeRecording(new WebhookEvent({ event: "egress_ended", egressInfo: {
      egressId: "EG_fixture", roomName: "ck-meeting-" + privateId, status: EgressStatus.EGRESS_FAILED,
    } }));
    const heart = await (await g("snapshot")).json();
    expect(heart).toMatchObject({ media: { topology: "sfu", interrupted: true } });
    expect(await (await f.member("stop_recording", { generation })).json()).toMatchObject({ topology: "sfu", stopped: true, recording: false });
  } finally { f.sfu.close(); }
});
test("取消切换 CAS 冲突时不销毁原私有房；可重试取消而不落盘", async () => {
  class Store extends MemoryMeetingStore {
    conflict = false;
    override async write(db: string, id: string, rev: number | null, state: MeetingRoomState) {
      if (this.conflict) { this.conflict = false; return false; }
      return super.write(db, id, rev, state);
    }
  }
  const store = new Store(), f = mediaFixture(store);
  try {
    await admitted(f);
    const { generation } = await (await f.member("promote_recording")).json() as { generation: number };
    store.conflict = true;
    expect((await f.member("cancel_promotion", { generation })).status).toBe(409);
    expect(await (await f.member("media_topology")).json()).toMatchObject({ topology: "switching", generation });
    expect(await (await f.member("cancel_promotion", { generation })).json()).toMatchObject({ topology: "mesh" });
    expect(f.capturedBy).toEqual([]);
  } finally { f.sfu.close(); }
});
test("不把过期 Mesh 租约当作已断流；取消未启录切换后禁止重用旧代信令", async () => {
  const f = mediaFixture();
  try {
    const { cookie, connection } = await admitted(f);
    const { generation } = await (await f.member("promote_recording")).json() as { generation: number };
    const fresh = await (await f.member("cancel_promotion", { generation })).json() as { generation: number; topology: string };
    expect(fresh.topology).toBe("mesh");
    expect(fresh.generation).toBeGreaterThan(generation);
    expect((await f.guest("poll_offers", { connection, generation }, cookie)).status).toBe(409);
    expect((await f.guest("poll_offers", { connection, generation: fresh.generation }, cookie)).status).toBe(200);
    f.advance(46000);
    expect((await f.member("join", { code: "V2" + room.toUpperCase() })).status).toBe(200);
    expect((await f.member("promote_recording")).status).toBe(409);
  } finally { f.sfu.close(); }
});

test("真实 fork：V2 持久化、仅获准信令、代际替换、移出及关闭后的重放", async () => {
  const port = 26_000 + Math.floor(Math.random() * 15_000);
  const password = crypto.randomUUID();
  const binary = process.env.SURREAL_BINARY ?? `${homedir()}/.surrealdb/surreal`;
  const proc = Bun.spawn([binary, "start", "--allow-all", "--bind", `127.0.0.1:${port}`, "--user", "t", "--pass", password, "memory"], { stdout: "ignore", stderr: "ignore" });
  const root = new Surreal();
  const anon = new Surreal();
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* startup */ }
      await Bun.sleep(70);
    }
    const url = `ws://127.0.0.1:${port}/rpc`;
    await root.connect(url);
    await root.signin({ username: "t", password });
    await root.query(`DEFINE NAMESPACE IF NOT EXISTS ${namespace}; USE NS ${namespace}; DEFINE DATABASE IF NOT EXISTS ${database}`).collect();
    await root.use({ namespace, database });
    const scripts = await loadTemplateScripts({ oidcJwksUrl: "https://fixture.invalid/jwks" });
    for (const script of scripts) await root.query(script.sql).collect();
    const f = fixture(new SurrealMeetingStore(key, { url, namespace, credentialSession: async () => root }));
    const { snapshot, cookie, token, connection, id } = await admitted(f);
    expect((await f.member("invite_members", { recipients: ["recipient"] })).status).toBe(200);
    const code = `V2${room.toUpperCase()}`;
    expect((await f.member("join", { code }, "recipient")).status).toBe(409);
    expect((await f.member("join", { code, join_id: snapshot.local_join }, "recipient")).status).toBe(409);
    const memberJoin = "3".repeat(64);
    expect((await f.member("join", { code, join_id: memberJoin }, "recipient")).status).toBe(200);
    expect((await f.member("leave", { join_id: memberJoin }, "recipient")).status).toBe(200);
    const lowIsGuest = snapshot.local_join < room;
    const who = (guestSide: boolean, op: string, extra: Record<string, unknown> = {}) =>
      guestSide ? f.guest(op, { connection, ...extra }, cookie) : f.member(op, extra);
    const offer = JSON.stringify({ type: "offer", sdp: "v=0\r\nm=audio 9 X 0\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\n" });
    const offered = await who(lowIsGuest, "post_offer", {
      peer_join_id: lowIsGuest ? room : snapshot.local_join, attempt: 1, nonce: "a".repeat(64),
      route: "direct", offer, offer_hash: createHash("sha256").update(offer).digest("hex"),
    });
    expect(offered.status).toBe(200);
    const rows = await (await who(!lowIsGuest, "poll_offers")).json() as { id: string; offer_hash: string }[];
    expect(rows).toHaveLength(1);
    const answer = offer.replace('"offer"', '"answer"');
    expect((await who(!lowIsGuest, "post_answer", {
      id: rows[0]?.id, peer_join_id: lowIsGuest ? snapshot.local_join : room, attempt: 1, nonce: "a".repeat(64),
      route: "direct", offer_hash: rows[0]?.offer_hash, answer, answer_hash: createHash("sha256").update(answer).digest("hex"),
    })).status).toBe(200);
    expect(await (await who(lowIsGuest, "poll_answers")).json()).toMatchObject([{ answer }]);
    await anon.connect(url);
    await anon.use({ namespace, database });
    await expect(anon.authenticate(cookie.split("=")[1] ?? "")).rejects.toThrow();
    expect((await f.request("member", "snapshot", { room, join_id: room }, { cookie })).status).toBe(401);
    const [users] = await root.query<[unknown[]]>("SELECT id FROM user").collect();
    expect(users).toEqual([]);
    const replaced = await f.guest("connect", {}, cookie);
    expect(replaced.status).toBe(200);
    expect((await f.guest("snapshot", { connection }, cookie)).status).toBe(401);
    expect((await f.host("remove", { id })).status).toBe(200);
    expect((await f.guest("status", {}, cookie)).status).toBe(401);
    expect((await f.guest("open", { token, code: "012345", name: "访客甲" }, cookie)).status).toBe(403);
    const second = await open(f, token);
    expect((await f.host("close")).status).toBe(200);
    expect((await f.guest("status", {}, second)).status).toBe(401);
    expect((await f.guest("open", { token, code: "012345", name: "访客甲" })).status).toBe(403);
    const newToken = await issue(f);
    const third = await open(f, newToken);
    expect((await f.member("end")).status).toBe(200);
    expect((await f.guest("status", {}, third)).status).toBe(401);
    expect((await f.guest("open", { token, code: "012345", name: "访客甲" })).status).toBe(403);
  } finally {
    await Promise.allSettled([root.close(), anon.close()]);
    proc.kill();
    await proc.exited;
  }
}, 30_000);

test("访客 mesh 租约容忍慢网：心跳空窗 30 秒不清扫，越过 45 秒租约才清扫", async () => {
  let offset = 0;
  const f = fixture(new MemoryMeetingStore(), () => Date.now() + offset);
  const { cookie, connection } = await admitted(f);
  const membersOf = async () => {
    const res = await f.member("snapshot", {});
    expect(res.status).toBe(200);
    return ((await res.json()) as { members: { member: string }[] }).members.map((m) => m.member);
  };
  // 连接后心跳空窗 30 秒（慢网连续多次 RPC 停顿的最坏形态）：访客不被清扫，
  // 迟到的心跳仍然有效并续租。旧租约（2.5s/10s）下此形态必死。
  offset += 30_000;
  expect((await membersOf()).some((m) => m.startsWith("guest:"))).toBe(true);
  expect((await f.guest("snapshot", { connection }, cookie)).status).toBe(200);
  // 方才心跳把租约续到 +75s；再空窗 44 秒仍活，越过 45 秒才清扫。
  offset += 44_000;
  expect((await membersOf()).some((m) => m.startsWith("guest:"))).toBe(true);
  offset += 2_000;
  expect((await membersOf()).some((m) => m.startsWith("guest:"))).toBe(false);
  // 被清扫后：心跳带原 join_id 则自愈复苏（见下条测试），不带 join_id 无法安全复苏——401。
  expect((await f.guest("snapshot", { connection }, cookie)).status).toBe(401);
});

test("成员与访客在租约清扫后由心跳自愈复苏，撤销与满房不复原", async () => {
  let offset = 0;
  const f = fixture(new MemoryMeetingStore(), () => Date.now() + offset);
  const { cookie, connection, snapshot } = await admitted(f);
  const guestJoin = snapshot.local_join;
  const membersOf = async () => {
    const res = await f.member("snapshot", {});
    return ((await res.json()) as { members: { member: string; join_id: string }[] }).members;
  };
  // 成员受邀第二位：recipient join 后停止心跳，越过 45 秒租约被清扫，下一次心跳自愈复苏。
  const recipientJoin = "3".repeat(64);
  expect((await f.member("invite_members", { recipients: ["recipient"] })).status).toBe(200);
  expect((await f.member("join", { code: "V2" + room.toUpperCase(), join_id: recipientJoin }, "recipient")).status).toBe(200);
  offset += 46_000;
  // 主持人自己的心跳刷新租约并触发清扫：recipient 已不在名册。
  expect((await membersOf()).some((m) => m.join_id === recipientJoin)).toBe(false);
  // recipient 的迟到心跳：200 且复苏回名册（join_id 原样保留）。
  const revived = await f.member("snapshot", { join_id: recipientJoin }, "recipient");
  expect(revived.status).toBe(200);
  expect((await membersOf()).some((m) => m.join_id === recipientJoin)).toBe(true);
  // 显式 leave 进墓碑：离开后的心跳不再复苏（403），重新 join 可以清墓碑回来。
  expect((await f.member("leave", { join_id: recipientJoin }, "recipient")).status).toBe(200);
  expect((await f.member("snapshot", { join_id: recipientJoin }, "recipient")).status).toBe(403);
  expect((await f.member("join", { code: "V2" + room.toUpperCase(), join_id: recipientJoin }, "recipient")).status).toBe(200);
  // 访客同样：越过 45 秒无心跳被清扫后，带原 join_id 的心跳复苏。
  offset += 46_000;
  expect((await membersOf()).some((m) => m.member.startsWith("guest:"))).toBe(false);
  const flat = await f.guest("snapshot", { connection }, cookie);
  expect(flat.status).toBe(401);
  const healed = await f.guest("snapshot", { connection, join_id: guestJoin }, cookie);
  expect(healed.status).toBe(200);
  expect((await membersOf()).some((m) => m.member.startsWith("guest:") && m.join_id === guestJoin)).toBe(true);
  // 撤销后不复原：host 撤销访客，心跳仍然 401。
  const list = await (await f.host("status")).json() as { guests: { id: string }[] };
  expect((await f.host("remove", { id: list.guests[0].id })).status).toBe(200);
  expect((await f.guest("snapshot", { connection, join_id: guestJoin }, cookie)).status).toBe(401);
});

test("错误响应一致、锁房阻止新访客、同链接 5 次失败后限流", async () => {
  let now = Date.now();
  const f = fixture(new MemoryMeetingStore(), () => now);
  expect((await f.member("create", { nonce: room })).status).toBe(200);
  const token = await issue(f);
  const check = async (link: string, code: string) => {
    const res = await f.guest("open", { token: link, name: "访客", code });
    return [res.status, await res.json()];
  };
  const wrong = await check(token, "999999");
  expect(wrong[0]).toBe(403);
  expect(await check("invalid", "012345")).toEqual(wrong);
  expect((await f.host("lock")).status).toBe(200);
  expect(await check(token, "012345")).toEqual(wrong);
  expect((await f.host("unlock")).status).toBe(200);
  expect(await check(token, "999999")).toEqual(wrong);
  expect(await check(token, "999999")).toEqual(wrong);
  expect(await check(token, "999999")).toEqual(wrong);
  expect((await check(token, "012345"))[0]).toBe(429);
  const other = await issue(f);
  now += 2 * 60 * 60_000;
  expect(await check(other, "012345")).toEqual(wrong);
  expect((await f.request("guest", "open", { token, code: "012345", name: "访客" }, { Origin: "https://other.test" })).status).toBe(403);
});

test("member capability 附带 guestEnabled：访客站点是否配置由已认证端点给出", async () => {
  const f = fixture(new MemoryMeetingStore());
  const res = await f.request("member", "capability", {}, { authorization: "host" });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ version: "meeting_v2", guestEnabled: true });

  const bare = new Hono<AppBindings>().route("/", createMeetingV2Routes({
    service: new MeetingV2(new MemoryMeetingStore(), key), origin: "", checkActivity: async () => true,
    workspaceScope: { resolveCollaborationScope: async () => ({ kind: "participant", scope: { db: database, ac: "participant" } }) },
    requireUser: () => async (c, next) => {
      c.set("user", { subject: "host", rawToken: "host", email: "fixture@example.test", raw: { db: database, ac: "participant" } });
      await next();
    },
  })).onError(handleError);
  const off = await bare.request(endpoint + "/member", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "capability" }),
  });
  expect(await off.json()).toMatchObject({ version: "meeting_v2", guestEnabled: false });
});

test("心跳快照捎带信令与主持等候室：offers/answers 按 join_id 过滤，host_guests 仅主持人可见", async () => {
  const f = fixture(new MemoryMeetingStore());
  const created = await (await f.member("create", { nonce: room })).json() as { local_join: string; host_guests?: unknown; offers: unknown[]; answers: unknown[] };
  expect(created.offers).toEqual([]);
  expect(created.answers).toEqual([]);
  expect(created.host_guests).toMatchObject({ enabled: false, guests: [] });
  expect((await f.member("invite_members", { recipients: ["recipient"] })).status).toBe(200);
  const code = `V2${room.toUpperCase()}`;
  const memberJoin = "3".repeat(64);
  const joined = await (await f.member("join", { code, join_id: memberJoin }, "recipient")).json() as { host_guests?: unknown };
  expect(joined.host_guests).toBeUndefined();
  // 较小 join_id 为发起方：host 的 join_id 是 room（8…），memberJoin 是 3…——3 < 8，recipient 发起。
  const offer = JSON.stringify({ type: "offer", sdp: "v=0\r\nm=audio 9 X 0\r\na=fingerprint:sha-256 AA\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\n" });
  const offerHash = createHash("sha256").update(offer).digest("hex");
  expect((await f.member("post_offer", {
    join_id: memberJoin, peer_join_id: room, attempt: 1, nonce: "a".repeat(64),
    route: "direct", offer, offer_hash: offerHash,
  }, "recipient")).status).toBe(200);
  // host 心跳快照捎带到该 offer——不再需要 poll_offers。
  const hostSnap = await (await f.member("snapshot")).json() as { offers: { offer_hash: string; sender_join: string }[]; answers: unknown[] };
  expect(hostSnap.offers).toHaveLength(1);
  expect(hostSnap.offers[0]).toMatchObject({ offer_hash: offerHash, sender_join: memberJoin });
  expect(hostSnap.answers).toEqual([]);
  // 应答后发起方快照捎带 answer。
  const rows = await (await f.member("poll_offers")).json() as { id: string }[];
  const answer = offer.replace('"offer"', '"answer"');
  expect((await f.member("post_answer", {
    id: rows[0]?.id, peer_join_id: memberJoin, attempt: 1, nonce: "a".repeat(64),
    route: "direct", offer_hash: offerHash, answer, answer_hash: createHash("sha256").update(answer).digest("hex"),
  })).status).toBe(200);
  const recipientSnap = await (await f.member("snapshot", { join_id: memberJoin }, "recipient")).json() as { answers: { answer: string | null }[]; offers: unknown[] };
  expect(recipientSnap.answers).toHaveLength(1);
  expect(recipientSnap.answers[0]?.answer).toBe(answer);
  expect(recipientSnap.offers).toEqual([]);
});

test("IdP 撤销检查按 token 缓存且 status 轮询不触达：重复控制操作只 introspect 一次", async () => {
  let introspections = 0;
  const f = fixture(new MemoryMeetingStore(), Date.now, undefined, async () => { introspections++; return true; });
  expect((await f.member("create", { nonce: room })).status).toBe(200);
  const afterCreate = introspections;
  expect(afterCreate).toBe(1);
  // 同一 token 的连续控制写命中缓存——120s TTL 内不再触达 IdP。
  expect((await f.host("rotate", { code: "012345" })).status).toBe(200);
  expect((await f.host("lock")).status).toBe(200);
  expect((await f.host("unlock")).status).toBe(200);
  expect(introspections).toBe(afterCreate);
  // status 纯读轮询无论缓存冷热都不触达 IdP。
  const before = introspections;
  for (let i = 0; i < 5; i++) expect((await f.host("status")).status).toBe(200);
  expect(introspections).toBe(before);
});
