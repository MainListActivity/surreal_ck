import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParticipantInfo, Room, SignalRequest, SignalResponse, TrackSource, TrackType } from "@livekit/protocol";
import type { MeetingSfuCredentials, MeetingSfuParticipant, MeetingSfuRoom } from "@surreal-ck/shared";
import { Hono } from "hono";
import { ParticipantInfo as SdkParticipantInfo, ParticipantPermission as SdkParticipantPermission, RoomServiceClient, TwirpError } from "livekit-server-sdk";
import type { SurrealSession } from "surrealdb";
import { websocketProbe } from "../../test/websocket-probe";
import { websocket } from "../websocket";
import { decodeJwt, SignJWT } from "jose";
import { handleError } from "../middleware/error";
import { HostedTranscriptionQuota } from "../meeting/hosted-transcription-quota";
import { PrivateMeetingSfu, type RosterSfuEvent } from "../meeting/sfu";
import { SfuStateStore } from "../meeting/sfu-persistence";
import { createMeetingSfuRoutes } from "./meeting-sfu";
import { ProviderHealth } from "../meeting/transcribe-stream";
import type { TranscribeEvents } from "../meeting/transcribe-providers";

const key = randomBytes(24).toString("hex");
const secret = randomBytes(32).toString("hex");
const binary = process.env.LIVEKIT_SERVER_BIN;

// Standard CI always selects one real lifecycle; only the explicitly
// requested manual comparison selects twenty. Unknown values never skip it.
function lifecycleTrialCount(value: string | undefined): 1 | 20 {
  if (value === undefined || value === "1") return 1;
  if (value === "20") return 20;
  throw new Error("LIVEKIT_LIFECYCLE_TRIALS must be 1 or 20");
}
const lifecycleTrials = lifecycleTrialCount(process.env.LIVEKIT_LIFECYCLE_TRIALS);
if (lifecycleTrials === 20 && !binary) throw new Error("The manual 20-room comparison requires LIVEKIT_SERVER_BIN");

test("LiveKit lifecycle count requires an explicit supported mode", () => {
  expect(lifecycleTrialCount(undefined)).toBe(1);
  expect(lifecycleTrialCount("1")).toBe(1);
  expect(lifecycleTrialCount("20")).toBe(20);
  for (const invalid of ["", "0", "2", "true", "21"]) {
    expect(() => lifecycleTrialCount(invalid)).toThrow("LIVEKIT_LIFECYCLE_TRIALS must be 1 or 20");
  }
});

test("locked Twirp SDK preserves the value while normalizing nested participant attribute keys", async () => {
  // Synthetic codec regression only; the real lifecycle below still checks
  // both actual ListParticipants wire bodies and live signal events.
  const client = new RoomServiceClient(privateAddress, key, secret, { requestTimeout: 3 });
  const raw = { sid: "fixture-session", identity: "fixture-seat", version: 3,
    attributes: { "ck.publicationAllowed": "2" }, permission: { canPublish: false }, tracks: [] };
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const method = url.pathname.split("/").at(-1);
    if (url.origin !== privateAddress || (method !== "ListParticipants" && method !== "UpdateParticipant")) {
      throw new Error("unexpected-synthetic-sdk-request");
    }
    requests.push(method);
    return new Response(JSON.stringify(method === "ListParticipants" ? { participants: [raw] } : raw),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const listed = (await client.listParticipants("synthetic-room"))[0]!;
    const updated = await client.updateParticipant("synthetic-room", raw.identity, { attributes: raw.attributes });
    expect(requests).toEqual(["ListParticipants", "UpdateParticipant"]);
    expect(raw.attributes["ck.publicationAllowed"]).toBe("2");
    for (const result of [listed, updated]) {
      expect(result.attributes["ck.publicationAllowed"]).toBeUndefined();
      expect(result.attributes.ckPublicationAllowed).toBe("2");
      expect(result.sid).toBe(raw.sid);
      expect(result.version).toBe(raw.version);
      expect(result.permission?.canPublish).toBe(false);
      expect(result.tracks).toHaveLength(0);
    }
  } finally { globalThis.fetch = originalFetch; }
});

const appOrigin = "https://test.example";
const privateAddress = "http://127.0.0.1:18780";
const signalAddress = "http://127.0.0.1:18783";
const config = {
  NODE_ENV: "test" as const,
  MEETING_SFU_PRIVATE_URL: privateAddress,
  MEETING_SFU_SIGNAL_URL: signalAddress,
  MEETING_SFU_APP_ORIGIN: appOrigin,
  MEETING_SFU_KEY: key,
  MEETING_SFU_SECRET: secret,
  MEETING_SFU_MAX_SEATS: 4,
};
const configBody = [
  "port: 18780", "bind_addresses: [127.0.0.1]", "rtc:", "  udp_port: 18782", "  tcp_port: 18781",
  "  use_external_ip: false", "  node_ip: 127.0.0.1", "  stun_servers: [127.0.0.1:3478]",
  "room:", "  auto_create: false", "logging:", "  level: error",
].join("\n");
const topologyFixture = (service?: PrivateMeetingSfu, routeConfig = config,
  transcriptionQuota?: Parameters<typeof createMeetingSfuRoutes>[0]["transcriptionQuota"]) => createMeetingSfuRoutes({
  config: routeConfig,
  service,
  transcriptionQuota,
  workspaceScope: {
    async hasCurrentAdminScope({ subject }) {
      return subject === "roster-host" || subject === "roster-admin2";
    },
    async resolveCollaborationScope({ subject, dbName, includeDisplayName }) {
      if (subject === "disabled") return { kind: "member-missing" };
      return { kind: "participant", scope: { ac: "participant", db: dbName! },
        ...(includeDisplayName && subject.startsWith("named-") ? { displayName: "工作区" + subject } : {}) };
    },
  },
  requireUser: () => async (c, next) => {
    const rawToken = c.req.header("authorization") ?? "";
    const [subject = "host", db = "workspace1"] = rawToken.split("|");
    c.set("user", {
      subject, rawToken,
      raw: { db, ac: subject.startsWith("roster-") ? "admin" : "participant", exp: Math.floor(Date.now() / 1000) + 600, name: subject },
    });
    await next();
  },
  checkTokenActivity: async (rawToken) => rawToken !== "expired|workspace1",
});

test("大会主持人和来宾使用工作区姓名，取票后不会退回令牌名", async () => {
  const { app, service } = rosterTelemetryFixture();
  const base = "/api/meeting/sfu/rooms";
  const post = (path: string, data: object, subject = "named-host") => app.request(path, {
    method: "POST", headers: { authorization: subject + "|workspace1", "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  try {
    const { id } = await (await post(base, { seats: 2, large: true })).json() as { id: string };
    const list = base + "/" + id + "/participants";
    expect(await (await post(list, { subject: "named-guest", role: "speaker" })).json()).toMatchObject({ name: "工作区named-guest" });
    for (const subject of ["named-host", "named-guest"]) {
      expect((await post(base + "/" + id + "/credentials", {}, subject)).status).toBe(200);
    }
    const response = await app.request(list, { headers: { authorization: "named-host|workspace1" } });
    expect(await response.json()).toMatchObject([{ name: "工作区named-host" }, { name: "工作区named-guest" }]);
  } finally { service.close(); }
});

test("移除听众先暂停信令，上游完成或失败均关闭，失败保持拒绝", async () => {
  for (const fail of [false, true]) {
    const events: string[] = [];
    const service = new PrivateMeetingSfu({ privateUrl: privateAddress, signalUrl: signalAddress, key, secret, maxSeats: 4 }, {
      createRoom: async ({ name }) => new Room({ name }), listRooms: async () => [],
      deleteRoom: async () => {}, updateParticipant: async () => new ParticipantInfo(),
      removeParticipant: async () => {
        events.push("remove");
        if (fail) throw new Error("unavailable");
      },
    });
    try {
      const host = { workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 60_000 };
      const room = await service.create(host, 2);
      const member = await service.invite(host, room.id, "reader", "listener");
      const grant = await service.credentials({ ...host, subject: "reader" }, room.id);
      const lease = await service.authorizeSignal(grant.token);
      if (!lease || lease === "unavailable") throw new Error("expected listener lease");
      service.attachSignal(lease, () => events.push("close"), () => events.push("pause"));
      const kick = service.kick(host, room.id, member.id);
      if (fail) await expect(kick).rejects.toThrow();
      else await kick;
      expect(events).toEqual(["pause", "remove", "close"]);
      expect(await service.authorizeSignal(grant.token)).toBeUndefined();
    } finally { service.close(); }
  }
});

test("共享 Bun handler 可升级 LiveKit 信令并双向转发帧", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === "/rtc" && server.upgrade(request)) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      open(socket) { socket.send(JSON.stringify({ signal: "connected" })); },
      message(socket, data) { socket.send(data); },
    },
  });
  const privateUrl = upstream.url.origin;
  const service = new PrivateMeetingSfu({ privateUrl, signalUrl: signalAddress, key, secret, maxSeats: 4 }, {
    createRoom: async ({ name }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  });
  const app = topologyFixture(service, { ...config, MEETING_SFU_PRIVATE_URL: privateUrl });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  try {
    const host = { workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 60_000 };
    const room = await service.create(host, 4);
    const grant = await service.credentials(host, room.id);
    const client = websocketProbe(server.url, `/api/meeting/sfu/signal/rtc?access_token=${grant.token}`, { origin: appOrigin });
    expect(await client.next(0)).toEqual({ signal: "connected" });
    client.socket.send(JSON.stringify({ signal: "offer" }));
    expect(await client.next(1)).toEqual({ signal: "offer" });
    await service.end(host, room.id);
    await client.closed();
  } finally {
    server.stop(true);
    service.close();
    upstream.stop(true);
  }
});

test("does not expose a management API or signal entry when SFU is not configured", async () => {
  const app = createMeetingSfuRoutes({
    config: { ...config, NODE_ENV: "production", MEETING_SFU_PRIVATE_URL: "http://203.0.113.10:7880", MEETING_SFU_SIGNAL_URL: "https://signal.example" },
    workspaceScope: { async resolveCollaborationScope() { return { kind: "forbidden" }; }, async hasCurrentAdminScope() { return false; } },
    requireUser: () => (_c, next) => next(),
  }).onError(handleError);
  const signal = await app.request("/api/meeting/sfu/signal/rtc/validate");
  expect(signal.status).toBe(503);
  expect((await (await app.request("/api/meeting/sfu/availability")).json()).enabled).toBe(false);
});

test("checks the live lease again when a preauthorized upgrade races a demotion or kick", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sfu-lease-demotion-"));
  const service = new PrivateMeetingSfu(
    { privateUrl: privateAddress, signalUrl: signalAddress, key, secret, maxSeats: 4 },
    {
      createRoom: async ({ name }) => new Room({ name }),
      listRooms: async () => [],
      deleteRoom: async () => {},
      removeParticipant: async () => {},
      updateParticipant: async (_room, identity) => new SdkParticipantInfo({
        identity, permission: new SdkParticipantPermission({ canPublish: false }),
      }),
    }, Date.now, undefined, undefined, undefined, new SfuStateStore(directory),
  );
  try {
    const host = { workspace: "workspace1", subject: "host", name: "host", expiresAt: Date.now() + 300_000 };
    const guest = { ...host, subject: "speaker" };
    const room = await service.create(host, 4);
    const admitted = await service.invite(host, room.id, guest.subject, "speaker");
    const credentials = await service.credentials(guest, room.id);
    const lease = await service.authorizeSignal(credentials.token);
    expect(lease).toBeDefined();
    let disconnected = 0;
    expect(service.attachSignal(lease!, () => { disconnected++; })).toBeDefined();
    await service.stopPublishing(host, room.id, admitted.id);
    expect(disconnected).toBe(1);
    expect(service.attachSignal(lease!, () => {})).toBeUndefined();
    const listener = await service.credentials(guest, room.id);
    const listenerLease = await service.authorizeSignal(listener.token);
    expect(listenerLease).toBeDefined();
    await service.kick(host, room.id, admitted.id);
    expect(service.attachSignal(listenerLease!, () => {})).toBeUndefined();
    await expect(service.credentials(guest, room.id)).rejects.toMatchObject({ status: 403 });
  } finally {
    service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function rosterTelemetryFixture(recordTrack?: ConstructorParameters<typeof PrivateMeetingSfu>[3],
  startDaily?: ConstructorParameters<typeof PrivateMeetingSfu>[4], wallClock?: () => number) {
  let logicalNow = Date.now();
  const now = wallClock ?? (() => logicalNow);
  const notices: string[] = [];
  const participants: ParticipantInfo[] = [];
  const service = new PrivateMeetingSfu(
    { privateUrl: privateAddress, signalUrl: signalAddress, key, secret, maxSeats: 4 },
    {
      createRoom: async ({ name }) => new Room({ name }),
      listRooms: async () => [],
      updateRoomMetadata: async (name, metadata) => { notices.push(metadata); return new Room({ name, metadata }); },
      listParticipants: async () => participants,
      deleteRoom: async () => {},
      removeParticipant: async () => {},
      updateParticipant: async () => new ParticipantInfo(),
    },
    now,
    recordTrack,
    startDaily,
  );
  const host = { workspace: "workspace1", subject: "roster-host", name: "主持人", workspaceAdmin: true, expiresAt: now() + 300_000 };
  const pass = "roster_meeting_pass:fixture";
  const guest = { ...host, subject: `roster:${pass}`, name: "名册成员", workspaceAdmin: false };
  const app = topologyFixture(service).onError(handleError);
  const webhook = "/internal/meeting/sfu/livekit-webhook";
  const post = async (body: string, signedBody = body) => {
    const signature = await new SignJWT({ sha256: createHash("sha256").update(signedBody).digest("base64") })
      .setProtectedHeader({ alg: "HS256" }).setIssuer(key).setExpirationTime("1m")
      .sign(new TextEncoder().encode(secret));
    return app.request(webhook, {
      method: "POST", body, headers: { Authorization: signature, "Content-Type": "application/webhook+json" },
    });
  };
  const body = (event: string, roomId: string, identity: string, sid: string, at = Math.floor(now() / 1000) * 1000) =>
    JSON.stringify({ event, room: { name: `ck-meeting-${roomId}` }, participant: { identity, sid }, createdAt: String(at / 1000) });
  return { service, host, pass, guest, app, webhook, body, post, participants, notices, now, advance: () => {
    if (wallClock) throw new Error("manual advance requires a logical fixture clock");
    logicalNow += 1000;
  } };
}

test("普通大会只允许创建者主持，名册大会允许同工作区的现任管理员进入主持席", async () => {
  const { service, host, app } = rosterTelemetryFixture();
  const coadmin = { ...host, subject: "roster-admin2" };
  const request = (room: string, member: string, operation: "recording" | "credentials") => app.request(
    `/api/meeting/sfu/rooms/${room}/${operation}`,
    { method: operation === "recording" ? "GET" : "POST", headers: { Authorization: member } },
  );
  try {
    const daily = await service.create(host, 2);
    await expect(service.credentials(coadmin, daily.id)).rejects.toMatchObject({ status: 403 });
    await expect(service.end(coadmin, daily.id)).rejects.toMatchObject({ status: 403 });
    await service.end(host, daily.id);

    const managed = await service.startRoster(host, 2);
    await service.invite(host, managed.id, "assistant", "cohost");
    expect((await request(managed.id, `${coadmin.subject}|${host.workspace}`, "recording")).status).toBe(200);
    expect(await (await request(managed.id, `${coadmin.subject}|${host.workspace}`, "credentials")).json())
      .toMatchObject({ role: "host" });
    for (const member of [`${coadmin.subject}|other-workspace`, "roster-former-admin|workspace1", "member|workspace1"]) {
      expect((await request(managed.id, member, "credentials")).status).toBe(403);
    }
    expect((await service.credentials({ ...coadmin, subject: "assistant", workspaceAdmin: false }, managed.id)).role).toBe("cohost");
    expect(await service.moderateRoster(coadmin, managed.id, { action: "lock", locked: true })).toMatchObject({ locked: true });
  } finally {
    service.close();
  }
});

test("转写音频流：票据一次性，WebSocket 按槽位把 PCM 送进提供方，定稿写入房间文字", async () => {
  const { service, host, app } = rosterTelemetryFixture();
  const heard: number[] = [];
  let events: TranscribeEvents | undefined;
  service.setTranscribeRouter({
    health: new ProviderHealth(),
    providers: [{ name: "fake", open(handlers) {
      events = handlers;
      return { append: (pcm) => heard.push(pcm.length), end: () => handlers.final("现在开始表决"), close: () => {} };
    } }],
  });
  const daily = await service.create({ ...host, subject: "host", workspaceAdmin: false }, 2);
  const auth = { Authorization: "host|workspace1" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  try {
    expect((await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcription/ticket`, { method: "POST", headers: auth })).status).toBe(409);
    expect((await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcription`, { method: "POST", headers: auth })).status).toBe(200);
    const { ticket } = await (await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcription/ticket`,
      { method: "POST", headers: auth })).json() as { ticket: string };
    const speaker = (await (await app.request(`/api/meeting/sfu/rooms/${daily.id}/participants`, { headers: auth })).json() as
      MeetingSfuParticipant[]).find((person) => person.role === "host")!.id;

    const client = websocketProbe<{ t: string }>(server.url, `/api/meeting/sfu/transcription/stream?ticket=${ticket}`);
    await new Promise((resolve) => client.socket.addEventListener("open", resolve, { once: true }));
    client.socket.send(JSON.stringify({ t: "speaker", i: 3, id: speaker }));
    client.socket.send(JSON.stringify({ t: "start", i: 3 }));
    const frame = new Uint8Array(1 + 3_200);
    frame[0] = 3;
    client.socket.send(frame);
    await client.next(0);
    expect(client.frames[0]).toMatchObject({ t: "provider", p: "fake" });
    events!.partial("现在开始");
    const live = await (await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcript`, { headers: auth })).json();
    expect(live).toMatchObject({ transcribing: true, live: [{ text: "现在开始" }] });
    client.socket.send(JSON.stringify({ t: "end", i: 3 }));
    const deadline = Date.now() + 2_000;
    let state: { latest: number; segments: { text: string }[]; live: unknown[] } | undefined;
    while (Date.now() < deadline) {
      state = await (await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcript`, { headers: auth })).json() as typeof state;
      if (state!.latest) break;
      await Bun.sleep(10);
    }
    expect(heard).toEqual([1_600]);
    expect(state).toMatchObject({ latest: 1, live: [], segments: [{ text: "现在开始表决" }] });

    // 奇数字节帧违反协议，直接断开。
    client.socket.send(new Uint8Array([3, 1]));
    expect(await client.closed()).toBe(1008);
    // 票据已用过，不能再连。
    const reuse = websocketProbe(server.url, `/api/meeting/sfu/transcription/stream?ticket=${ticket}`);
    expect(await reuse.closed()).not.toBe(1000);
  } finally {
    server.stop(true);
    service.close();
  }
});

test.each([
  { label: "旧历史查询本可返回从未托管", historyAvailable: true },
  { label: "旧历史查询也失败", historyAvailable: false },
])("新连接首帧额度查询失败：$label", async ({ historyAvailable }) => {
  const { service, host } = rosterTelemetryFixture();
  let lookups = 0;
  const query = (() => ({ collect: async () => {
    lookups += 1;
    if (historyAvailable && lookups === 2) return [undefined, false];
    throw new TypeError("额度数据库暂不可用");
  } })) as SurrealSession["query"];
  const app = topologyFixture(service, config, (workspace) => new HostedTranscriptionQuota(workspace, async () => ({ query })))
    .onError(handleError);
  const heard: number[] = [];
  service.setTranscribeRouter({
    health: new ProviderHealth(),
    providers: [{ name: "fake", open() {
      return { append(pcm) {
        heard.push(pcm.length);
      }, end() {}, close() {} };
    } }],
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const actor = { ...host, subject: "host", workspaceAdmin: false };
    const room = await service.create(actor, 2);
    service.setTranscribing(actor, room.id, true);
    const { ticket } = service.issueTranscriptTicket(actor, room.id);
    const speaker = (await service.participants(actor, room.id)).find((person) => person.role === "host")!;
    const client = websocketProbe(server.url, `/api/meeting/sfu/transcription/stream?ticket=${ticket}`);
    await new Promise((resolve) => client.socket.addEventListener("open", resolve, { once: true }));
    client.socket.send(JSON.stringify({ t: "speaker", i: 3, id: speaker.id }));
    client.socket.send(new Uint8Array([3, 1, 0]));
    expect(await client.closeFrame()).toEqual({ code: 4409, reason: "meeting-transcript-service-error" });
    expect(heard).toEqual([]);
    expect(lookups).toBe(1);
    // Other asynchronous services share console.warn. Count every quota warning, including duplicates.
    const message = "[meeting-transcript] 检查转录额度失败";
    expect(warn.mock.calls.filter(([tag]) => tag === message)).toEqual([
      [message, { workspace: actor.workspace, errorName: "TypeError" }],
    ]);
  } finally {
    warn.mockRestore();
    server.stop(true);
    service.close();
  }
});

test("到达转录出口时过期的帧重新查验，停权后队列中的帧一并丢弃", async () => {
  const { service, host } = rosterTelemetryFixture();
  const heard: number[] = [];
  let checks = 0;
  const app = topologyFixture(service, config, () => ({
    async prepareFrame() {
      checks += 1;
      if (checks === 1) return { ok: true, consume: () => false };
      if (checks === 2) return { ok: true, consume: () => true };
      return { ok: false, reason: "monthly-limit" };
    },
    async close() {},
  }));
  service.setTranscribeRouter({
    health: new ProviderHealth(),
    providers: [{ name: "fake", open() {
      return { append: pcm => heard.push(pcm[0]!), end() {}, close() {} };
    } }],
  });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  try {
    const actor = { ...host, subject: "host", workspaceAdmin: false };
    const room = await service.create(actor, 2);
    service.setTranscribing(actor, room.id, true);
    const { ticket } = service.issueTranscriptTicket(actor, room.id);
    const speaker = (await service.participants(actor, room.id)).find(person => person.role === "host")!;
    const client = websocketProbe(server.url, `/api/meeting/sfu/transcription/stream?ticket=${ticket}`);
    await new Promise(resolve => client.socket.addEventListener("open", resolve, { once: true }));
    client.socket.send(JSON.stringify({ t: "speaker", i: 3, id: speaker.id }));
    for (const value of [1, 2, 3]) client.socket.send(new Uint8Array([3, value, 0]));
    expect(await client.closeFrame()).toEqual({ code: 4409, reason: "meeting-transcript-monthly-limit" });
    expect(checks).toBe(3);
    expect(heard).toEqual([1]);
  } finally {
    server.stop(true);
    service.close();
  }
});

test.each(["monthly-limit", "trial-ended", "occupied", "service-error", "not-entitled"] as const)(
  "转录拒帧保留 4409，使用固定类别 %s；不转发 PCM、不结束会议",
  async (reason) => {
    const { service, host } = rosterTelemetryFixture();
    const heard: number[] = [];
    let reserves = 0;
    const app = topologyFixture(service, config, () => ({
      async prepareFrame() { reserves++; return { ok: false, reason }; },
      async close() {},
    }));
    service.setTranscribeRouter({
      health: new ProviderHealth(),
      providers: [{ name: "fake", open() {
        return { append: pcm => heard.push(pcm[0]!), end() {}, close() {} };
      } }],
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
    try {
      const actor = { ...host, subject: "host", workspaceAdmin: false };
      const room = await service.create(actor, 2);
      service.setTranscribing(actor, room.id, true);
      const { ticket } = service.issueTranscriptTicket(actor, room.id);
      const speaker = (await service.participants(actor, room.id)).find(person => person.role === "host")!;
      const client = websocketProbe(server.url, "/api/meeting/sfu/transcription/stream?ticket=" + ticket);
      await new Promise(resolve => client.socket.addEventListener("open", resolve, { once: true }));
      client.socket.send(JSON.stringify({ t: "speaker", i: 1, id: speaker.id }));
      client.socket.send(new Uint8Array([1, 1, 0]));
      client.socket.send(new Uint8Array([1, 2, 0]));
      expect(await client.closeFrame()).toEqual({ code: 4409, reason: "meeting-transcript-" + reason });
      expect(reserves).toBe(1);
      expect(heard).toEqual([]);
      expect((await service.participants(actor, room.id)).length).toBeGreaterThan(0);
      expect(service.transcript(actor, room.id, 0).segments).toEqual([]);
    } finally {
      server.stop(true);
      service.close();
    }
  },
);

test("受控房间要求主持人与访客确认，只有受控房间派发已签名轨道录制事件", async () => {
  const tracks: string[] = [];
  const { service, host, guest, now, post, app, body } = rosterTelemetryFixture(async (_room, track) => { tracks.push(track); });
  const events: { id: string; kind: string; at: number; subject?: string }[] = [];
  try {
    const managed = await service.startRoster(host, 2, undefined, {
      append: async (id, kind, at, payload) => { events.push({ id, kind, at, subject: "subject" in payload ? payload.subject : undefined }); },
    });
    const endpoint = `/api/meeting/sfu/rooms/${managed.id}`;
    const headers = { Authorization: "roster-host|workspace1", "Content-Type": "application/json" };
    expect(await (await app.request(endpoint + "/recording", { headers })).json()).toEqual({ recording: true, consentRequired: true });
    expect((await app.request(endpoint + "/recording", { method: "DELETE", headers })).status).toBe(403);
    expect((await app.request(endpoint + "/credentials", { method: "POST", headers })).status).toBe(403);
    await expect(service.rosterCredentials(guest, managed.id, "guest")).rejects.toMatchObject({ status: 403 });
    expect(events).toEqual([]);
    const verified = await app.request(endpoint + "/credentials", { method: "POST", headers, body: '{"consent":true}' });
    expect(verified.status).toBe(200);
    const hostGrant = await verified.json() as MeetingSfuCredentials;
    await service.rosterCredentials(guest, managed.id, "guest", true);
    await service.rosterCredentials(guest, managed.id, "guest", true);
    expect(events.map(({ kind, subject, at }) => ({ kind, subject, at }))).toEqual([
      { kind: "consent", subject: host.subject, at: now() },
      { kind: "consent", subject: guest.subject, at: now() },
    ]);
    const publish = (room: string, identity: string) => JSON.stringify({
      ...JSON.parse(body("track_published", room, identity, "PA_test")), track: { sid: "TR_test", type: "VIDEO", source: "SCREEN_SHARE" },
    });
    expect((await post(publish(managed.id, decodeJwt(hostGrant.token).sub!))).status).toBe(204);
    expect(tracks).toEqual(["TR_test"]);
    await service.endRoster(host.workspace, managed.id);
    const daily = await service.create(host, 2);
    expect(await service.recording(host, daily.id)).toBe(false);
    const dailyGrant = await service.credentials(host, daily.id);
    expect((await post(publish(daily.id, decodeJwt(dailyGrant.token).sub!))).status).toBe(204);
    expect(tracks).toEqual(["TR_test"]);
  } finally {
    service.close();
  }
});

test("仅主持人可开启及停止日常录制；停止后排队封存且不允许重新开启", async () => {
  const started: string[] = [];
  const events: string[] = [];
  const closed: number[] = [];
  let woken = 0;
  let stopped = 0;
  let readyToStop = false;
  const { service, app, host, post, body, participants, now, advance } = rosterTelemetryFixture(
    async (_room, track) => { started.push(track); },
    async () => ({
      append: async (id) => { events.push(id); },
      close: async (at) => { closed.push(at); },
      canStop: async () => readyToStop,
      stop: async () => { stopped++; expect(closed).toEqual([now()]); },
      resume: () => { woken++; },
    }),
  );
  try {
    const room = await service.create(host, 2);
    const guest = { ...host, subject: "invitee" };
    await service.invite(host, room.id, guest.subject, "speaker");
    const unused = await service.credentials(guest, room.id);
    const grant = await service.credentials(host, room.id);
    const identity = decodeJwt(grant.token).sub!;
    participants.push(new ParticipantInfo({ identity, tracks: [{ sid: "TR_existing", type: TrackType.AUDIO }] }));
    const endpoint = `/api/meeting/sfu/rooms/${room.id}/recording`;
    const request = (method: string, subject: string) => app.request(endpoint,
      { method, headers: { Authorization: `${subject}|workspace1` } });
    // 匿名请求走真实 requireOidc 的缺凭证分支；其余角色用合成 workspace 身份。
    const anonymous = createMeetingSfuRoutes({ config, service }).onError(handleError);
    for (const method of ["POST", "DELETE"]) {
      for (const headers of [undefined, { Cookie: "__Secure-meeting-v2=fixture" }]) {
        expect((await anonymous.request(endpoint, { method, headers })).status).toBe(401);
      }
      expect((await app.request(endpoint, { method, headers: { Authorization: host.subject + "|elsewhere" } })).status).toBe(403);
      expect((await request(method, "roster-admin2")).status).toBe(403);
    }
    expect(await (await request("GET", guest.subject)).json()).toEqual({ recording: false, consentRequired: false });
    expect((await request("POST", guest.subject)).status).toBe(403);
    expect(started).toEqual([]);
    expect(await (await request("POST", host.subject)).json()).toEqual({ recording: true, consentRequired: false });
    expect(await service.authorizeSignal(unused.token)).toBeUndefined();
    await expect(service.credentials(guest, room.id)).rejects.toMatchObject({ status: 403 });
    await expect(service.startDailyRecording({ ...guest, workspaceAdmin: true }, room.id)).rejects.toMatchObject({ status: 403 });
    expect((await service.credentials(guest, room.id, true)).token).toBeString();

    expect((await post(JSON.stringify({
      ...JSON.parse(body("track_published", room.id, identity, "PA_test")), track: { sid: "TR_new", type: "VIDEO", source: "SCREEN_SHARE" },
    }))).status).toBe(204);
    expect(started).toEqual(["TR_existing", "TR_new"]);
    expect(events).toEqual(["TR_existing:published", expect.stringMatching(/:consent$/u), "TR_new:published"]);
    expect((await request("DELETE", guest.subject)).status).toBe(403);
    expect((await request("DELETE", host.subject)).status).toBe(409);
    expect(closed).toEqual([]);
    readyToStop = true;
    advance();
    const stopAt = now();
    const stoppedState = { recording: false, consentRequired: false, stopped: true };
    expect(await (await request("DELETE", host.subject)).json()).toEqual(stoppedState);
    expect(await (await request("GET", guest.subject)).json()).toEqual(stoppedState);
    expect((await request("POST", host.subject)).status).toBe(409);
    expect((await post(JSON.stringify({
      ...JSON.parse(body("track_published", room.id, identity, "PA_test")), track: { sid: "TR_after", type: "VIDEO", source: "SCREEN_SHARE" },
    }))).status).toBe(204);
    expect(started).toEqual(["TR_existing", "TR_new"]);
    expect(events).toEqual(["TR_existing:published", expect.stringMatching(/:consent$/u), "TR_new:published"]);
    await service.end(host, room.id);
    expect(closed).toEqual([stopAt]);
    expect(stopped).toBe(1);
    expect(woken).toBe(1);

    const another = await service.create(host, 2);
    await service.startDailyRecording(host, another.id);
    advance();
    await service.end(host, another.id);
    expect(closed).toEqual([stopAt, now()]);
    expect(woken).toBe(2);
  } finally { service.close(); }
});

test("日常录制开启与停止广播状态；初始采集失败公开中断，正式采集失效冻结媒体授权", async () => {
  let fail = false;
  const { service, host, notices, participants, post } = rosterTelemetryFixture(async () => {
    if (fail) throw new Error("fixture: capture unavailable");
  }, async () => ({ append: async () => {}, close: async () => {}, canStop: async () => true,
    stop: async () => {}, resume: () => {} }), Date.now);
  try {
    const first = await service.create(host, 2);
    const present = { ...host, subject: "connected-member", workspaceAdmin: false };
    await service.invite(host, first.id, present.subject, "speaker");
    const activeLease = await service.authorizeSignal((await service.credentials(present, first.id)).token);
    expect(service.attachSignal(activeLease!, () => {})).toBeFunction();
    await service.startDailyRecording(host, first.id);
    expect(await service.recordingState(present, first.id)).toEqual({ recording: true, consentRequired: false });
    expect((await service.credentials(present, first.id)).role).toBe("speaker");
    await service.stopDailyRecording(host, first.id);
    expect(notices.map((raw) => JSON.parse(raw).recording)).toEqual(["active", "stopped"]);
    await service.end(host, first.id);
    const second = await service.create(host, 2);
    const grant = await service.credentials(host, second.id);
    participants.push(new ParticipantInfo({ identity: decodeJwt(grant.token).sub!, tracks: [{ sid: "TR_sample", type: TrackType.AUDIO }] }));
    fail = true;
    await expect(service.startDailyRecording(host, second.id)).rejects.toThrow();
    expect(await service.recordingState(host, second.id)).toMatchObject({ interrupted: true });
    expect(JSON.parse(notices.at(-1)!).recording).toBe("interrupted");
    await service.end(host, second.id);
    // Two ordinary recording phases can span a wall-clock second. Keep the
    // fixture on the same live clock rather than a pinned step clock.
    await Bun.sleep(1000 - Date.now() % 1000 + 5);
    const formal = await service.startRoster(host, 2, undefined, { append: async () => {} });
    const before = await service.credentials(host, formal.id, true);
    expect(await service.authorizeSignal(before.token)).toBeDefined();
    expect((await post(JSON.stringify({ event: "egress_ended", egressInfo: {
      roomName: "ck-meeting-" + formal.id, egressId: "EG_fixture", status: "EGRESS_FAILED" } }))).status).toBe(204);
    expect(await service.authorizeSignal(before.token)).toBeUndefined();
    await expect(service.credentials(host, formal.id, true)).rejects.toMatchObject({ status: 503 });
  } finally { service.close(); }
});

test("无后续入场或 webhook：维护时钟发现真实已起录轨道的失败并向在场者广播一次", async () => {
  let probes = 0;
  const { service, host, notices, participants } = rosterTelemetryFixture(async () => {}, async () => ({
    jobFailures: async () => { probes++; return { failed: true, notFound: [] }; },
    append: async () => {}, close: async () => {}, canStop: async () => true,
    stop: async () => {}, resume: () => {},
  }));
  try {
    const room = await service.create(host, 2);
    const grant = await service.credentials(host, room.id);
    participants.push(new ParticipantInfo({ identity: decodeJwt(grant.token).sub!, tracks: [{ sid: "TR_active", type: TrackType.AUDIO }] }));
    await service.startDailyRecording(host, room.id);
    // 不产生任何服务端请求；只观察房间元数据广播接收器。
    const until = Date.now() + 8000;
    while (notices.length < 2 && Date.now() < until) await Bun.sleep(40);
    expect(notices.map((s) => JSON.parse(s).recording)).toEqual(["active", "interrupted"]);
    expect((await service.recordingState(host, room.id)).interrupted).toBe(true);
    await service.reconcileDailyJobs();
    expect(probes).toBe(1);
  } finally { service.close(); }
}, 10_000);

test("慢作业读回不阻塞会控、不重复在途检查；短轨已离开及停止后的迟到失败均不告警", async () => {
  const pending = Promise.withResolvers<{ failed: boolean; notFound: string[] }>();
  let pendingRead = false, probes = 0;
  const { service, host, notices, participants, advance } = rosterTelemetryFixture(async () => {}, async () => ({
    jobFailures: async () => { probes++; return pendingRead ? pending.promise : { failed: false, notFound: ["TR_short"] }; },
    append: async () => {}, close: async () => {}, canStop: async () => true, stop: async () => {}, resume: () => {},
  }));
  try {
    const room = await service.create(host, 2);
    const grant = await service.credentials(host, room.id);
    participants.push(new ParticipantInfo({ identity: decodeJwt(grant.token).sub!, tracks: [{ sid: "TR_short", type: TrackType.AUDIO }] }));
    await service.startDailyRecording(host, room.id);
    participants[0].tracks = [];
    for (let i = 0; i < 6; i++) advance();
    await service.reconcileDailyJobs();
    expect((await service.recordingState(host, room.id)).interrupted).toBeUndefined();
    pendingRead = true;
    const waiting = service.reconcileDailyJobs();
    await service.reconcileDailyJobs();
    expect(probes).toBe(2);
    await service.stopDailyRecording(host, room.id);
    pending.resolve({ failed: true, notFound: [] });
    await waiting;
    expect(notices.map((s) => JSON.parse(s).recording)).toEqual(["active", "stopped"]);
  } finally { pending.resolve({ failed: false, notFound: [] }); service.close(); }
});

test("正式录制控制面丢失而无 webhook：签发新媒体前探测并关闭准入，状态通知不依赖新轨道", async () => {
  const { service, host, notices } = rosterTelemetryFixture(async () => {});
  try {
    const room = await service.startRoster(host, 2, undefined, {
      ready: async () => { throw new Error("fixture: recorder offline"); }, append: async () => {},
    });
    await expect(service.credentials(host, room.id, true)).rejects.toMatchObject({ status: 503 });
    expect(service.isRecordingInterrupted(host.workspace, room.id)).toBe(true);
    expect(JSON.parse(notices.at(-1)!).recording).toBe("interrupted");
  } finally { service.close(); }
});

test("同房探活合并；慢录制后端不阻塞另一房间，3 秒缓存也不覆盖签名失效事件", async () => {
  const { service, host, post } = rosterTelemetryFixture(async () => {});
  const slow = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let probes = 0;
  try {
    const formal = await service.startRoster(host, 2, undefined, {
      ready: () => { probes++; entered.resolve(); return slow.promise; }, append: async () => {},
    });
    const other = await service.create(host, 2);
    const waiting = service.credentials(host, formal.id, true);
    await entered.promise;
    const second = service.credentials(host, formal.id, true);
    expect((await service.credentials(host, other.id)).role).toBe("host");
    expect(probes).toBe(1);
    slow.resolve();
    await Promise.all([waiting, second]);
    await service.credentials(host, formal.id, true);
    expect(probes).toBe(1);
    await post(JSON.stringify({ event: "egress_ended", egressInfo: {
      roomName: "ck-meeting-" + formal.id, egressId: "EG_late", status: "EGRESS_FAILED" } }));
    await expect(service.credentials(host, formal.id, true)).rejects.toMatchObject({ status: 503 });
  } finally { slow.resolve(); service.close(); }
});

test("名册续租只反馈临时发言状态，不用发布令牌复活麦克风", async () => {
  const { service, host, guest } = rosterTelemetryFixture();
  try {
    const room = await service.startRoster(host, 2);
    const renew = () => service.rosterCredentials(guest, room.id, "guest-session");
    const grant = await renew();
    expect(grant.rosterSpeaking).toBe(false);
    const identity = decodeJwt(grant.token).sub!;
    await service.moderateRoster(host, room.id, { action: "allow", identity });
    expect(await renew()).toMatchObject({ role: "listener", rosterSpeaking: true });
    await service.moderateRoster(host, room.id, { action: "withdraw", identity });
    expect(await renew()).toMatchObject({ role: "listener", rosterSpeaking: false });
  } finally { service.close(); }
});

test("名册出席仅来自签名媒体事件，同一参与者 SID 的信令恢复不重复签到", async () => {
  const { service, host, pass, guest, app, webhook, body, post, now, advance } = rosterTelemetryFixture();
  try {
    const events: RosterSfuEvent[] = [];
    service.setRosterEventSink(async (event) => { events.push(event); });
    const room = await service.startRoster(host, 2);
    const grant = await service.rosterCredentials(guest, room.id, "guest-session");
    const identity = decodeJwt(grant.token).sub!;
    const lease = (await service.authorizeSignal(grant.token))!;
    service.attachSignal(lease, () => {})?.();
    service.attachSignal(lease, () => {})?.();
    const joined = body("participant_joined", room.id, identity, "PA_first");
    expect((await app.request(webhook, { method: "POST", body: joined, headers: { "x-edge-proxy-secret": randomBytes(24).toString("hex") } })).status).toBe(404);
    expect((await app.request(webhook, { method: "POST", body: joined })).status).toBe(403);
    expect((await post(joined, joined + " ")).status).toBe(403);
    expect((await post(body("participant_connection_aborted", room.id, identity, "PA_aborted"))).status).toBe(204);
    expect((await post(body("participant_joined", crypto.randomUUID(), identity, "PA_wrong_room"))).status).toBe(204);
    expect((await post(body("participant_joined", room.id, decodeJwt((await service.credentials(host, room.id)).token).sub!, "PA_host"))).status).toBe(204);
    expect(events).toEqual([]);

    expect((await post(joined)).status).toBe(204);
    expect((await post(joined)).status).toBe(204);
    expect(events).toEqual([expect.objectContaining({
      workspace: host.workspace, roomId: room.id, pass, kind: "joined", at: Math.floor(now() / 1000) * 1000,
    })]);
    advance();
    const left = body("participant_left", room.id, identity, "PA_first");
    expect((await post(left)).status).toBe(204);
    expect((await post(left)).status).toBe(204);
    expect((await post(joined)).status).toBe(204);
    expect(events.map((event) => event.kind)).toEqual(["joined", "left"]);
    expect(events[1]).toMatchObject({ connection: events[0]!.connection, at: Math.floor(now() / 1000) * 1000 });
    expect(events[0]!.connection).toMatch(/^[a-f0-9-]{36}$/u);
    expect(events[0]!.connection).not.toBe(identity);
  } finally {
    service.close();
  }
});

test("已签名的名册房间和 Egress 状态变化通知订阅者，重复状态不触发刷新", async () => {
  const { service, host, app, webhook, post } = rosterTelemetryFixture();
  const changes: string[] = [];
  try {
    const room = await service.startRoster(host, 2, undefined, undefined, (audience) => { changes.push(audience); });
    const name = `ck-meeting-${room.id}`;
    const started = JSON.stringify({ event: "room_started", room: { name } });
    const egress = (event: string, status: string) => JSON.stringify({ event, egressInfo: { roomName: name, egressId: "EG_test", status } });
    expect((await app.request(webhook, { method: "POST", body: started })).status).toBe(403);
    expect(changes).toEqual([]);
    for (const raw of [started, egress("egress_started", "EGRESS_STARTING"), egress("egress_updated", "EGRESS_ACTIVE"),
      egress("egress_updated", "EGRESS_ACTIVE"), egress("egress_ended", "EGRESS_COMPLETE")]) {
      expect((await post(raw)).status).toBe(204);
    }
    expect(changes).toEqual(["all", "all", "all", "all"]);
    expect((await post(JSON.stringify({ event: "room_finished", room: { name } }))).status).toBe(204);
    expect(changes).toHaveLength(5);
    expect(service.hasRosterRoom(host.workspace, room.id)).toBe(false);
    await service.endRoster(host.workspace, room.id);
  } finally { service.close(); }
});

test("重连、替换、踢出和散会均关闭对应出席片段，迟到的旧事件不重开片段", async () => {
  const { service, host, guest, body, post, now, advance } = rosterTelemetryFixture();
  try {
    const events: RosterSfuEvent[] = [];
    service.setRosterEventSink(async (event) => { events.push(event); });
    const room = await service.startRoster(host, 3);
    const other = { ...guest, subject: "roster:roster_meeting_pass:other" };
    const credential = async (actor: typeof guest, session: string) => decodeJwt((await service.rosterCredentials(actor, room.id, session)).token).sub!;
    const old = await credential(guest, "first");
    await post(body("participant_joined", room.id, old, "PA_first"));
    advance();
    await post(body("participant_joined", room.id, old, "PA_resume_as_new"));
    await post(body("participant_left", room.id, old, "PA_first"));
    advance();
    const replacement = await credential(guest, "replacement");
    expect(events.map((event) => event.kind)).toEqual(["joined", "left", "joined", "left"]);
    expect(events[3]!.at).toBe(now());
    await post(body("participant_joined", room.id, replacement, "PA_replacement"));
    await post(body("participant_left", room.id, old, "PA_resume_as_new"));
    await service.dropRoster(host.workspace, room.id, guest.subject);
    const otherIdentity = await credential(other, "other");
    const delayed = body("participant_joined", room.id, otherIdentity, "PA_other");
    advance();
    await service.endRoster(host.workspace, room.id);
    await post(delayed);
    await post(body("participant_left", room.id, otherIdentity, "PA_other"));
    await post(delayed);

    expect(events.map((event) => event.kind)).toEqual(["joined", "left", "joined", "left", "joined", "left", "joined", "left"]);
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i + 1]).toMatchObject({ connection: events[i]!.connection, pass: events[i]!.pass });
    }
    expect(events[7]).toMatchObject({ pass: "roster_meeting_pass:other", at: now() });
    expect(new Set(events.map((event) => event.key)).size).toBe(events.length);
  } finally {
    service.close();
  }
});

test("名册会控仅记录真实状态变更，写入失败使用同一事件键按序重试", async () => {
  const { service, host, pass, guest, body, post, advance } = rosterTelemetryFixture();
  try {
    const events: RosterSfuEvent[] = [];
    let failedKey: string | undefined;
    service.setRosterEventSink(async (event) => {
      if (!failedKey) {
        failedKey = event.key;
        throw new Error("fixture sink failed");
      }
      events.push(event);
    });
    const room = await service.startRoster(host, 2);
    const identity = decodeJwt((await service.rosterCredentials(guest, room.id, "session")).token).sub!;
    await post(body("participant_joined", room.id, identity, "PA_first"));
    const raise = () => service.raiseRosterHand(host.workspace, room.id, guest.subject, "session");
    advance();
    await raise();
    await raise();
    await service.moderateRoster(host, room.id, { action: "allow", identity });
    await service.moderateRoster(host, room.id, { action: "allow", identity });
    await service.moderateRoster(host, room.id, { action: "mute-all" });
    await service.moderateRoster(host, room.id, { action: "withdraw", identity });
    await service.endRoster(host.workspace, room.id);
    const deadline = Date.now() + 2000;
    while (events.length < 5 && Date.now() < deadline) await Bun.sleep(10);
    expect(events.map((event) => event.kind)).toEqual(["joined", "raised", "allowed", "withdrawn", "left"]);
    expect(events[0]!.key).toBe(failedKey);
    expect(events.slice(1, 4).map((event) => event.actor)).toEqual([pass, host.subject, host.subject]);
    expect(events.every((event) => event.connection === events[0]!.connection)).toBe(true);
  } finally {
    service.close();
  }
});

function control(path: string, actor = "host|workspace1", method: "GET" | "POST" | "DELETE" = "GET", json?: unknown) {
  return fetch(`${signalAddress}/api/meeting/sfu${path}`, {
    method,
    headers: { authorization: actor, "content-type": "application/json" },
    ...(method !== "GET" && json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
}

function signalEndpoint(credentials: MeetingSfuCredentials, validation = false): URL {
  const url = new URL(`${credentials.url}/rtc${validation ? "/validate" : ""}`);
  if (!validation) url.protocol = "ws:";
  url.searchParams.set("access_token", credentials.token);
  url.searchParams.set("auto_subscribe", "0");
  url.searchParams.set("protocol", "15");
  return url;
}

class SignalProbe {
  readonly socket: WebSocket;
  readonly messages: SignalResponse[] = [];
  private readonly receivedAt = new WeakMap<SignalResponse, number>();
  readonly closed: Promise<void>;

  constructor(grant: MeetingSfuCredentials, native = false) {
    const url = signalEndpoint(grant);
    if (native) url.searchParams.delete("access_token");
    this.socket = native
      ? new WebSocket(url, { headers: { Authorization: `Bearer ${grant.token}` } })
      : new WebSocket(url);
    this.socket.binaryType = "arraybuffer";
    this.socket.addEventListener("message", ({ data }) => {
      if (data instanceof ArrayBuffer) {
        const message = SignalResponse.fromBinary(new Uint8Array(data));
        this.receivedAt.set(message, performance.now());
        this.messages.push(message);
      }
    });
    this.closed = new Promise((resolve) => this.socket.addEventListener("close", () => resolve(), { once: true }));
  }

  async find(caseName: string, waitMs = 2500): Promise<SignalResponse | undefined> {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      const message = this.messages.find((item) => item.message.case === caseName);
      if (message) return message;
      await Bun.sleep(20);
    }
  }

  /** Observe the actual notice on the existing listener's signal, with the same
   * bounded wait as find(). No request is repeated to acquire the witness. */
  async publicationNotice(identity: string, expected: string, waitMs = 2500): Promise<{
    receivedAt: number; participant: ParticipantInfo; notOlderThanPriorSessionMessages: boolean;
  } | undefined> {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      const index = this.messages.findIndex((item) => item.message.case === "update" &&
        item.message.value.participants.some((participant) => participant.identity === identity &&
          participant.attributes["ck.publicationAllowed"] === expected));
      const message = this.messages[index];
      if (message?.message.case === "update") {
        const participant = message.message.value.participants.find((p) => p.identity === identity &&
          p.attributes["ck.publicationAllowed"] === expected)!;
        const receivedAt = this.receivedAt.get(message);
        if (receivedAt !== undefined) {
          const prior = this.messages.slice(0, index).flatMap((item) => item.message.case === "update"
            ? item.message.value.participants : item.message.case === "join" && item.message.value.participant
              ? [item.message.value.participant] : []);
          return { receivedAt, participant, notOlderThanPriorSessionMessages: prior
            .filter((p) => p.sid === participant.sid).every((p) => p.version <= participant.version) };
        }
      }
      await Bun.sleep(20);
    }
  }

  addTrack(source = TrackSource.CAMERA, type = TrackType.VIDEO) {
    this.socket.send(new SignalRequest({
      message: { case: "addTrack", value: {
        cid: crypto.randomUUID(), name: "probe", type, source,
      } },
    }).toBinary());
  }

  close() { this.socket.close(); }
}

// 只观察当前合法控制请求；不触发额外 RPC，也不记录凭据、路径、请求/响应体或异常原文。
async function observeParticipantControl(action: "stop-publishing" | "remove-participant", signal: SignalProbe,
  operation: () => Promise<Response>, trial?: number): Promise<Response> {
  const started = performance.now();
  type Rpc = "update-participant" | "remove-participant";
  type Phase = "signal-confirmed" | "signal-close-observed" | "control-request" | "control-response" | "control-no-response"
    | `${Rpc}-request` | `${Rpc}-response` | `${Rpc}-no-response`;
  const entries: { sequence: number; phase: Phase; elapsedMs: number; status: number | null }[] = [];
  const record = (phase: Phase, status: number | null = null) => {
    entries.push({ sequence: entries.length + 1, phase, elapsedMs: Math.round((performance.now() - started) * 1000) / 1000, status });
  };
  const originalFetch = globalThis.fetch;
  const observedFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const rpc: Rpc | undefined = input instanceof URL && input.origin === privateAddress
      ? input.pathname === "/twirp/livekit.RoomService/UpdateParticipant" ? "update-participant"
        : input.pathname === "/twirp/livekit.RoomService/RemoveParticipant" ? "remove-participant" : undefined
      : undefined;
    if (!rpc) return originalFetch(input, init);
    record(`${rpc}-request`);
    try {
      const pending = originalFetch(input, init);
      // 旁路观察状态；返回原 Promise，不读取 body 或改变 SDK 的响应处理。
      void pending.then((response) => record(`${rpc}-response`, response.status), () => record(`${rpc}-no-response`));
      return pending;
    } catch (error) {
      record(`${rpc}-no-response`);
      throw error;
    }
  };
  const closed = (event: CloseEvent) => record("signal-close-observed", event.code);
  signal.socket.addEventListener("close", closed);
  try {
    // 与现有测试的短作用域 fetch 观察方式一致；不用 mock 留存请求参数。
    globalThis.fetch = Object.assign(observedFetch, { preconnect: originalFetch.preconnect });
    record("signal-confirmed"); // 调用点已通过实际 join 断言；停止发布前还通过 trackPublished。
    record("control-request");
    const response = await operation();
    record("control-response", response.status);
    return response;
  } catch (error) {
    record("control-no-response");
    throw error;
  } finally {
    signal.socket.removeEventListener("close", closed);
    globalThis.fetch = originalFetch;
    console.info(`[livekit-${action}] ` + JSON.stringify(trial === undefined ? entries : { trial, entries }));
  }
}

describe.skipIf(!binary)("Bun signal gate and real private LiveKit", () => {
  let livekit: ReturnType<typeof Bun.spawn>;
  let server: ReturnType<typeof Bun.serve>;
  let media: PrivateMeetingSfu;
  let stateDirectory: string | undefined;

  beforeAll(async () => {
    stateDirectory = await mkdtemp(join(tmpdir(), "real-livekit-control-"));
    media = new PrivateMeetingSfu({ privateUrl: privateAddress, signalUrl: signalAddress, key, secret, maxSeats: 4 },
      undefined, Date.now, undefined, undefined, undefined, new SfuStateStore(stateDirectory));
    livekit = Bun.spawn([binary!], {
      env: { ...process.env, LIVEKIT_CONFIG: configBody, LIVEKIT_KEYS: `${key}: ${secret}` },
      stderr: "ignore", stdout: "ignore",
    });
    const deadline = Date.now() + 5000;
    while (!(await fetch(privateAddress).catch(() => undefined))?.ok) {
      if (Date.now() >= deadline) throw new Error("LiveKit failed to start");
      await Bun.sleep(50);
    }
    const app = new Hono().onError(handleError).route("/", topologyFixture(media));
    server = Bun.serve({ hostname: "127.0.0.1", port: 18783, fetch: app.fetch, websocket });
  });

  afterAll(async () => {
    media?.close();
    server?.stop(true);
    livekit?.kill();
    if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
  });

  test("名册监听席更换身份并同时关闭旧信令和 LiveKit 参与者", async () => {
    const actor = { workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 60_000 };
    const listener = { ...actor, subject: "roster:fixture", name: "名册成员" };
    const room = await media.startRoster(actor, 2);
    const first = await media.rosterCredentials(listener, room.id, "first");
    const firstSignal = new SignalProbe(first);
    try {
      expect(await firstSignal.find("join")).toBeDefined();
      expect(first.role).toBe("listener");
      expect(decodeJwt(first.token).name).toBe("名册成员");
      await expect(media.credentials(listener, room.id)).rejects.toThrow();
      await expect(media.invite(actor, room.id, "member", "speaker")).rejects.toThrow();
      const second = await media.rosterCredentials(listener, room.id, "second");
      expect(decodeJwt(second.token).sub).not.toBe(decodeJwt(first.token).sub);
      await firstSignal.closed;
      expect((await fetch(signalEndpoint(first, true))).status).toBe(403);
      const secondSignal = new SignalProbe(second);
      try {
        expect(await secondSignal.find("join")).toBeDefined();
        await media.dropRoster(actor.workspace, room.id, listener.subject);
        await secondSignal.closed;
        expect((await fetch(signalEndpoint(second, true))).status).toBe(403);
      } finally {
        secondSignal.close();
      }
    } finally {
      firstSignal.close();
      await media.endRoster(actor.workspace, room.id);
    }
  }, 15_000);

  test("真实 LiveKit：举手、仅麦克风授权、撤权、全员静音与结束", async () => {
    const actor = { workspace: "workspace1", subject: "host", name: "主持人", workspaceAdmin: true, expiresAt: Date.now() + 60_000 };
    const guest = { ...actor, subject: "roster:guest", name: "参会人甲", workspaceAdmin: false };
    const other = { ...guest, subject: "roster:other", name: "参会人乙" };
    const room = await media.startRoster(actor, 4);
    const grant = await media.rosterCredentials(guest, room.id, "guest-lease");
    const otherGrant = await media.rosterCredentials(other, room.id, "other-lease");
    const signal = new SignalProbe(grant, true);
    const otherSignal = new SignalProbe(otherGrant);
    try {
      expect(await signal.find("join")).toBeDefined();
      expect(await otherSignal.find("join")).toBeDefined();
      signal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await signal.find("trackPublished", 250)).toBeUndefined();
      await media.raiseRosterHand(actor.workspace, room.id, other.subject, "other-lease");
      await media.raiseRosterHand(actor.workspace, room.id, guest.subject, "guest-lease");
      await media.raiseRosterHand(actor.workspace, room.id, other.subject, "other-lease");
      const queued = media.rosterModeration(actor, room.id).participants;
      expect(queued.map(({ name }) => name)).toEqual(["参会人乙", "参会人甲"]);
      expect(queued.every(({ raisedAt }) => typeof raisedAt === "number")).toBe(true);
      await expect(media.moderateRoster({ ...guest, workspaceAdmin: true }, room.id, { action: "mute-all" })).rejects.toMatchObject({ status: 403 });
      await media.moderateRoster(actor, room.id, { action: "lock", locked: true });
      await expect(media.rosterCredentials({ ...guest, subject: "roster:new" }, room.id, "new-lease")).rejects.toMatchObject({ status: 423 });
      expect((await media.rosterCredentials(guest, room.id, "guest-lease")).role).toBe("listener");
      const id = decodeJwt(grant.token).sub!;
      await media.moderateRoster(actor, room.id, { action: "allow", identity: id });
      signal.addTrack(TrackSource.SCREEN_SHARE);
      signal.addTrack(TrackSource.MICROPHONE, TrackType.VIDEO);
      expect(await signal.find("trackPublished", 250)).toBeUndefined();
      signal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await signal.find("trackPublished")).toBeDefined();
      signal.messages.length = 0;
      const withdrawAt = performance.now();
      await media.moderateRoster(actor, room.id, { action: "withdraw", identity: id });
      signal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await signal.find("trackPublished", 250)).toBeUndefined();
      expect(performance.now() - withdrawAt).toBeLessThan(2000);
      await media.moderateRoster(actor, room.id, { action: "allow", identity: id });
      await media.moderateRoster(actor, room.id, { action: "allow", identity: decodeJwt(otherGrant.token).sub! });
      expect((await media.moderateRoster(actor, room.id, { action: "mute-all" })).participants.every((p) => !p.speaking)).toBe(true);
      otherSignal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await otherSignal.find("trackPublished", 250)).toBeUndefined();
      await media.moderateRoster(actor, room.id, { action: "focus", focus: "screen" });
      expect(media.rosterFocus(actor.workspace, room.id)).toBe("screen");
      const endAt = performance.now();
      await media.endRoster(actor.workspace, room.id);
      await Promise.race([Promise.all([signal.closed, otherSignal.closed]), Bun.sleep(3000)]);
      expect(signal.socket.readyState).toBe(WebSocket.CLOSED);
      expect(otherSignal.socket.readyState).toBe(WebSocket.CLOSED);
      expect(performance.now() - endAt).toBeLessThan(3000);
      expect(await media.authorizeSignal(grant.token)).toBeUndefined();
    } finally {
      signal.close();
      otherSignal.close();
      await media.endRoster(actor.workspace, room.id);
    }
  }, 15_000);

  test("真实 LiveKit：协办授权仅适用于当前房间，只能发布屏幕视频", async () => {
    const host = { workspace: "workspace1", subject: "roster-host", name: "主持人", workspaceAdmin: true, expiresAt: Date.now() + 60_000 };
    const room = await media.startRoster(host, 2);
    const path = `/rooms/${room.id}`;
    const member = "assistant|workspace1";
    const admin = "roster-host|workspace1";
    const invite = { role: "cohost", subject: "assistant" };
    try {
      expect((await control(`${path}/credentials`, member, "POST")).status).toBe(403);
      expect((await control(`${path}/participants`, member, "POST", invite)).status).toBe(403);
      expect((await control(`${path}/participants`, admin, "POST", { ...invite, subject: "disabled" })).status).toBe(403);
      expect((await control(`${path}/participants`, admin, "POST", invite)).status).toBe(201);
      expect((await control(`${path}/credentials`, "assistant|other", "POST")).status).toBe(403);
      expect((await control(`${path}/participants`, member)).status).toBe(403);
      expect((await control(path, member, "DELETE")).status).toBe(403);
      await expect(media.moderateRoster({ ...host, subject: "assistant", workspaceAdmin: false }, room.id, { action: "focus", focus: "screen" }))
        .rejects.toMatchObject({ status: 403 });
      await media.moderateRoster(host, room.id, { action: "lock", locked: true });
      expect((await control(`${path}/credentials`, member, "POST")).status).toBe(423);
      await media.moderateRoster(host, room.id, { action: "lock", locked: false });
      const response = await control(`${path}/credentials`, member, "POST");
      expect(response.status).toBe(200);
      const credentials = await response.json() as MeetingSfuCredentials;
      expect(credentials.role).toBe("cohost");
      const signal = new SignalProbe(credentials);
      try {
        expect(await signal.find("join")).toBeDefined();
        signal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
        signal.addTrack(TrackSource.CAMERA);
        signal.addTrack(TrackSource.SCREEN_SHARE_AUDIO, TrackType.AUDIO);
        expect(await signal.find("trackPublished", 250)).toBeUndefined();
        signal.addTrack(TrackSource.SCREEN_SHARE);
        expect(await signal.find("trackPublished")).toBeDefined();
        await media.endRoster(host.workspace, room.id);
        expect(await media.authorizeSignal(credentials.token)).toBeUndefined();
        expect((await control(`${path}/credentials`, member, "POST")).status).toBe(403);
      } finally { signal.close(); }
    } finally { await media.endRoster(host.workspace, room.id); }
  }, 10_000);

  test(`正常授权的停止发布及实际移除：${lifecycleTrials === 20 ? "连续二十个" : "单个"}独立合成会议`, async () => {
    const host = "host|workspace1";
    const listener = "normal-lifecycle-listener|workspace1";
    const speaker = "normal-lifecycle-speaker|workspace1";
    const admin = new RoomServiceClient(privateAddress, key, secret, { requestTimeout: 3 });
    for (let trial = 1; trial <= lifecycleTrials; trial++) {
      const started = performance.now();
      type Phase = "create-room" | "invite-listener" | "invite-speaker" | "listener-credentials" | "speaker-credentials"
        | "listener-joined" | "published-confirmed" | "speaker-closed" | "speaker-rejoin-credentials" | "speaker-rejoined"
        | "presence-read-failed" | "present-before-removal" | "listener-closed" | "absent-after-removal"
        | "cleanup-room" | "room-closed" | "completed";
      let sequence = 0;
      const note = (phase: Phase, status: number | null = null) => {
        console.info("[livekit-participant-lifecycle] " + JSON.stringify({
          trial, sequence: ++sequence, phase, elapsedMs: Math.round((performance.now() - started) * 1000) / 1000, status,
        }));
      };
      const created = await control("/rooms", host, "POST", { seats: 3, large: true });
      note("create-room", created.status);
      expect(created.status).toBe(201);
      const { id } = await created.json() as MeetingSfuRoom;
      const path = `/rooms/${id}`;
      let publishing: SignalProbe | undefined;
      let listening: SignalProbe | undefined;
      let rejoined: SignalProbe | undefined;
      let endRequested = false;
      const presence = async (identity: string) => {
        try {
          return (await admin.listParticipants(`ck-meeting-${id}`)).some((participant) => participant.identity === identity);
        } catch (error) {
          note("presence-read-failed", error instanceof TwirpError ? error.status : null);
          throw new Error("本机 LiveKit 参与者在场列表读取失败");
        }
      };
      try {
        const invitedListener = await control(`${path}/participants`, host, "POST", { subject: "normal-lifecycle-listener", role: "listener" });
        note("invite-listener", invitedListener.status);
        expect(invitedListener.status).toBe(201);
        const member = await invitedListener.json() as MeetingSfuParticipant;
        const invitedSpeaker = await control(`${path}/participants`, host, "POST", { subject: "normal-lifecycle-speaker", role: "speaker" });
        note("invite-speaker", invitedSpeaker.status);
        expect(invitedSpeaker.status).toBe(201);
        const publisher = await invitedSpeaker.json() as MeetingSfuParticipant;
        const listenerCredentials = await control(`${path}/credentials`, listener, "POST");
        note("listener-credentials", listenerCredentials.status);
        expect(listenerCredentials.status).toBe(200);
        const speakerCredentials = await control(`${path}/credentials`, speaker, "POST");
        note("speaker-credentials", speakerCredentials.status);
        expect(speakerCredentials.status).toBe(200);
        listening = new SignalProbe(await listenerCredentials.json() as MeetingSfuCredentials);
        publishing = new SignalProbe(await speakerCredentials.json() as MeetingSfuCredentials);
        expect(await listening.find("join")).toBeDefined();
        note("listener-joined");
        expect(await publishing.find("join")).toBeDefined();
        publishing.addTrack();
        expect(await publishing.find("trackPublished")).toBeDefined();
        note("published-confirmed");

        expect((await observeParticipantControl("stop-publishing", publishing,
          () => control(`${path}/participants/${publisher.id}/stop-publishing`, host, "POST"), trial)).status).toBe(204);
        await publishing.closed;
        note("speaker-closed");
        // Actual upstream confirmation, not just the control plane's role or a
        // closed proxy signal. A missing participant or non-publishing, empty
        // track list is acceptable; an active publication is not.
        const stopped = (await admin.listParticipants(`ck-meeting-${id}`)).find((p) => p.identity === publisher.id);
        if (stopped) {
          expect(stopped.permission?.canPublish).toBe(false);
          expect(stopped.tracks).toHaveLength(0);
        }

        const demotedCredentials = await control(`${path}/credentials`, speaker, "POST");
        note("speaker-rejoin-credentials", demotedCredentials.status);
        expect(demotedCredentials.status).toBe(200);
        const demoted = await demotedCredentials.json() as MeetingSfuCredentials;
        expect(demoted.role).toBe("listener");
        expect(decodeJwt(demoted.token).video).toMatchObject({ canPublish: false });
        rejoined = new SignalProbe(demoted);
        expect(await rejoined.find("join")).toBeDefined();
        note("speaker-rejoined");
        // Repeating the same normal host action must not evict the now valid
        // listener. Actual presence is read again from the isolated server.
        expect(await presence(publisher.id)).toBe(true);
        expect((await control(`${path}/participants/${publisher.id}/stop-publishing`, host, "POST")).status).toBe(204);
        expect(await presence(publisher.id)).toBe(true);
        expect(await presence(member.id)).toBe(true);
        note("present-before-removal");

        expect((await observeParticipantControl("remove-participant", listening,
          () => control(`${path}/participants/${member.id}`, host, "DELETE"), trial)).status).toBe(204);
        await listening.closed;
        note("listener-closed");
        expect(await presence(member.id)).toBe(false);
        note("absent-after-removal");

        endRequested = true;
        const ended = await control(path, host, "DELETE");
        note("cleanup-room", ended.status);
        expect(ended.status).toBe(204);
        await rejoined.closed;
        note("room-closed");
      } finally {
        publishing?.close();
        listening?.close();
        rejoined?.close();
        // 首个失败保持原断言；只尽力结束自己的房，不重做任何失败请求。
        if (!endRequested) {
          const ended = await control(path, host, "DELETE").catch(() => undefined);
          note("cleanup-room", ended?.status ?? null);
        }
      }
      note("completed");
    }
  }, 15_000);


  test("真实 LiveKit：同一成员停止、允许、自行重新发布、再次停止", async () => {
    const host = "host|workspace1", speaker = "allow-cycle-speaker|workspace1";
    const admin = new RoomServiceClient(privateAddress, key, secret, { requestTimeout: 3 });
    const created = await control("/rooms", host, "POST", { seats: 2, large: true });
    expect(created.status).toBe(201);
    const { id } = await created.json() as MeetingSfuRoom;
    const path = `/rooms/${id}`;
    let original: SignalProbe | undefined, listener: SignalProbe | undefined, resumed: SignalProbe | undefined;
    const phases: Record<string, number> = { created: created.status };
    try {
      const invited = await control(`${path}/participants`, host, "POST", { subject: "allow-cycle-speaker", role: "speaker" });
      expect(invited.status).toBe(201);
      const member = await invited.json() as MeetingSfuParticipant;
      const memberPath = `${path}/participants/${member.id}`;
      const grant = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
      original = new SignalProbe(grant);
      expect(await original.find("join")).toBeDefined();
      original.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await original.find("trackPublished")).toBeDefined();
      phases.originalPublished = 1;
      const first = await control(`${memberPath}/stop-publishing`, host, "POST", { expectedEpoch: 0 });
      expect(first.status).toBe(204);
      phases.firstStop = first.status;
      await original.closed;
      const stopped = (await admin.listParticipants(`ck-meeting-${id}`)).find((person) => person.identity === member.id);
      if (stopped) { expect(stopped.permission?.canPublish).toBe(false); expect(stopped.tracks).toHaveLength(0); }
      const list = await (await control(`${path}/participants`, host)).json() as MeetingSfuParticipant[];
      expect(list.find((person) => person.id === member.id)).toMatchObject({ role: "listener", publicationStop: "confirmed", publicationEpoch: 1 });
      const listenerGrant = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
      expect(listenerGrant.role).toBe("listener");
      listener = new SignalProbe(listenerGrant);
      const listenerJoin = await listener.find("join");
      expect(listenerJoin).toBeDefined();
      if (listenerJoin?.message.case !== "join" || !listenerJoin.message.value.participant) throw new Error("synthetic-listener-join-witness-missing");
      const joined = listenerJoin.message.value.participant;
      expect(joined.identity === member.id).toBe(true);
      expect(joined.sid.length > 0).toBe(true);
      expect((await control(`${memberPath}/allow-publishing`, speaker, "POST", { expectedEpoch: 1 })).status).toBe(403);
      // One authorized host action, observing its real upstream call without
      // logging credentials, identities, request/response bodies or paths.
      const attachedBefore = Boolean((media as unknown as {
        rooms: Map<string, { participants: Map<string, { closeSignal?: () => void }> }>;
      }).rooms.get(id)?.participants.get(member.id)?.closeSignal);
      const startedAllow = performance.now();
      const elapsed = (at = performance.now()) => Math.round((at - startedAllow) * 1000) / 1000;
      type NoticeRpc = { requestMs: number; responseMs?: number; status?: number; noResponse?: boolean;
        requestAttrMatches?: boolean; requestPermissionPresent?: boolean; replyIdentityMatches?: boolean;
        replyAttrMatches?: boolean; replyExplicitPublishTrue?: boolean; replySameSession?: boolean;
        replyNoPublish?: boolean; replyTracksEmpty?: boolean; version?: number };
      type ListRpc = { requestMs: number; responseMs?: number; status?: number; noResponse?: boolean;
        rawPresent?: boolean; rawAttrMatches?: boolean; rawSameSession?: boolean;
        rawNoPublish?: boolean; rawTracksEmpty?: boolean; version?: number };
      const noticeCalls: NoticeRpc[] = [], listCalls: ListRpc[] = [];
      const inspecting: Promise<void>[] = [];
      const originalFetch = globalThis.fetch;
      const observedFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
        const update = url.pathname === "/twirp/livekit.RoomService/UpdateParticipant";
        const list = url.pathname === "/twirp/livekit.RoomService/ListParticipants";
        if (url.origin !== privateAddress || !(update || list)) return originalFetch(input, init);
        const rpc: NoticeRpc & ListRpc = { requestMs: elapsed() };
        if (update) noticeCalls.push(rpc); else listCalls.push(rpc);
        if (update && typeof init?.body === "string") {
          try {
            const body = JSON.parse(init.body) as { attributes?: Record<string, unknown>; permission?: unknown };
            rpc.requestAttrMatches = body.attributes?.["ck.publicationAllowed"] === "2";
            rpc.requestPermissionPresent = Object.hasOwn(body, "permission");
          } catch { /* witness is absent if an actual body cannot be examined */ }
        }
        return originalFetch(input, init).then((response) => {
          rpc.responseMs = elapsed();
          rpc.status = response.status;
          inspecting.push(response.clone().json().then((body: unknown) => {
            // Read the actual wire spelling before the SDK's deep camelcaseKeys
            // step. Do not retain or log the body or any participant identifiers.
            type WireParticipant = { identity?: unknown; attributes?: Record<string, unknown>; permission?: { canPublish?: unknown } };
            const wire = update ? body as WireParticipant :
              (body as { participants?: WireParticipant[] })?.participants?.find((p) => p.identity === member.id);
            if (update) {
              rpc.replyIdentityMatches = wire?.identity === member.id;
              rpc.replyAttrMatches = wire?.attributes?.["ck.publicationAllowed"] === "2";
              rpc.replyExplicitPublishTrue = wire?.permission?.canPublish === true;
            } else {
              rpc.rawPresent = wire !== undefined;
              rpc.rawAttrMatches = wire?.attributes?.["ck.publicationAllowed"] === "2";
            }
            if (wire) {
              const decoded = SdkParticipantInfo.fromJson(wire as Parameters<typeof SdkParticipantInfo.fromJson>[0], { ignoreUnknownFields: true });
              rpc.version = decoded.version;
              if (update) {
                rpc.replySameSession = decoded.sid === joined.sid;
                rpc.replyNoPublish = decoded.permission?.canPublish === false;
                rpc.replyTracksEmpty = decoded.tracks.length === 0;
              } else {
                rpc.rawSameSession = decoded.sid === joined.sid;
                rpc.rawNoPublish = decoded.permission?.canPublish === false;
                rpc.rawTracksEmpty = decoded.tracks.length === 0;
              }
            }
          }).catch(() => undefined));
          return response;
        }, (cause: unknown) => { rpc.noResponse = true; rpc.responseMs = elapsed(); throw cause; });
      };
      globalThis.fetch = observedFetch as typeof fetch;
      let allowed: Response, allowMs: number, immediateListMs: number, afterSignalListMs: number | undefined;
      let stillListening: SdkParticipantInfo | undefined, afterSignal: SdkParticipantInfo | undefined;
      let received: Awaited<ReturnType<SignalProbe["publicationNotice"]>>;
      try {
        allowed = await control(`${memberPath}/allow-publishing`, host, "POST", { expectedEpoch: 1 });
        allowMs = elapsed();
        phases.allow = allowed.status;
        // Keep both original list reads at their exact positions. No extra RPC,
        // retry or delay; raw inspection runs alongside the SDK's decode.
        stillListening = (await admin.listParticipants(`ck-meeting-${id}`)).find((person) => person.identity === member.id);
        immediateListMs = elapsed();
        received = await listener.publicationNotice(member.id, "2");
        afterSignal = received === undefined ? undefined :
          (await admin.listParticipants(`ck-meeting-${id}`)).find((person) => person.identity === member.id);
        afterSignalListMs = received === undefined ? undefined : elapsed();
      } finally { globalThis.fetch = originalFetch; }
      await Promise.all(inspecting);
      const versionRelation = (version: number | undefined, reference: number | undefined) =>
        version === undefined || reference === undefined ? null : version < reference ? "older" : version > reference ? "newer" : "same";
      const safeRpc = <T extends { version?: number }>(rpc: T) => {
        const { version, ...safe } = rpc;
        return { ...safe, versionVsJoin: versionRelation(version, joined.version), versionVsSignal: versionRelation(version, received?.participant.version) };
      };
      console.info("[publication-allow-notice-witness]", JSON.stringify({
        attachedBefore, allowStatus: allowed.status, allowMs,
        noticeCalls: noticeCalls.map(safeRpc), listCalls: listCalls.map(safeRpc),
        immediateListMs, immediatePresent: stillListening !== undefined,
        immediateOldDottedLookupMatches: stillListening?.attributes["ck.publicationAllowed"] === "2",
        immediateSdkCamelMatches: stillListening?.attributes.ckPublicationAllowed === "2",
        immediateSdkSameSession: stillListening?.sid === joined.sid,
        immediateSdkVersionMatchesRaw: stillListening !== undefined && stillListening.version === listCalls[0]?.version,
        immediateNoPublish: stillListening?.permission?.canPublish === false,
        immediateTracksEmpty: stillListening?.tracks.length === 0,
        signalReceived: received !== undefined, signalMs: received === undefined ? null : elapsed(received.receivedAt),
        signalSameSession: received?.participant.sid === joined.sid,
        signalVersionNotOlder: received?.notOlderThanPriorSessionMessages,
        signalNoPublish: received?.participant.permission?.canPublish === false,
        signalTracksEmpty: received?.participant.tracks.length === 0,
        afterSignalListMs: afterSignalListMs ?? null, afterSignalPresent: afterSignal !== undefined,
        afterSignalOldDottedLookupMatches: afterSignal?.attributes["ck.publicationAllowed"] === "2",
        afterSignalSdkCamelMatches: afterSignal?.attributes.ckPublicationAllowed === "2",
        afterSignalSdkSameSession: afterSignal?.sid === joined.sid,
        afterSignalSdkVersionMatchesRaw: afterSignal !== undefined && afterSignal.version === listCalls[1]?.version,
      }));
      // The locked TwirpRPC SDK camelcases nested response keys. On both
      // original List reads the actual wire attribute must still equal "2",
      // and its correctly decoded key must also equal "2". A missing or stale
      // wire value remains a strict red, never replaced by the signal alone.
      expect(allowed.status).toBe(204);
      expect(listCalls).toHaveLength(2);
      expect(listCalls[0]).toMatchObject({ status: 200, rawPresent: true, rawAttrMatches: true,
        rawSameSession: true, rawNoPublish: true, rawTracksEmpty: true });
      expect(stillListening?.sid === joined.sid).toBe(true);
      expect(stillListening !== undefined && stillListening.version === listCalls[0]!.version).toBe(true);
      expect(stillListening?.permission?.canPublish).toBe(false);
      expect(stillListening?.tracks).toHaveLength(0);
      expect(stillListening?.attributes.ckPublicationAllowed).toBe("2");
      expect(noticeCalls).toHaveLength(1);
      expect(noticeCalls[0]).toMatchObject({ status: 200, requestAttrMatches: true, requestPermissionPresent: false,
        replyIdentityMatches: true, replyAttrMatches: true, replyExplicitPublishTrue: false,
        replySameSession: true, replyNoPublish: true, replyTracksEmpty: true });
      expect(received).toBeDefined();
      expect(received?.participant.sid === joined.sid).toBe(true);
      expect(received?.notOlderThanPriorSessionMessages).toBe(true);
      expect(received?.participant.attributes["ck.publicationAllowed"]).toBe("2");
      expect(received?.participant.permission?.canPublish).toBe(false);
      expect(received?.participant.tracks).toHaveLength(0);
      expect(listCalls[1]).toMatchObject({ status: 200, rawPresent: true, rawAttrMatches: true,
        rawSameSession: true, rawNoPublish: true, rawTracksEmpty: true });
      expect(afterSignal?.sid === joined.sid).toBe(true);
      expect(afterSignal !== undefined && afterSignal.version === listCalls[1]!.version).toBe(true);
      expect(afterSignal?.attributes.ckPublicationAllowed).toBe("2");
      expect(afterSignal?.permission?.canPublish).toBe(false);
      expect(afterSignal?.tracks).toHaveLength(0);
      phases.noticeWithoutPublication = 1;
      expect((await control(`${memberPath}/allow-publishing`, host, "POST", { expectedEpoch: 1 })).status).toBe(204);
      expect((await admin.listParticipants(`ck-meeting-${id}`)).some((person) => person.identity === member.id)).toBe(true);
      const fresh = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
      expect(fresh).toMatchObject({ role: "speaker", publicationEpoch: 2 });
      expect(await media.authorizeSignal(grant.token)).toBeUndefined();
      expect((await control(`${memberPath}/stop-publishing`, host, "POST")).status).toBe(409);
      expect(await media.authorizeSignal(listenerGrant.token)).toMatchObject({ publisher: false });
      // Explicit fixture owner action: only now replace their listener connection
      // and request publication. Never open a physical microphone or send RTP.
      listener.close(); await listener.closed;
      resumed = new SignalProbe(fresh);
      expect(await resumed.find("join")).toBeDefined();
      resumed.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      expect(await resumed.find("trackPublished")).toBeDefined();
      phases.explicitPublished = 1;
      const second = await control(`${memberPath}/stop-publishing`, host, "POST", { expectedEpoch: 2 });
      expect(second.status).toBe(204);
      phases.secondStop = second.status;
      await resumed.closed;
      const restopped = (await admin.listParticipants(`ck-meeting-${id}`)).find((person) => person.identity === member.id);
      if (restopped) { expect(restopped.permission?.canPublish).toBe(false); expect(restopped.tracks).toHaveLength(0); }
      expect(await media.authorizeSignal(fresh.token)).toBeUndefined();
      expect((await control(`${memberPath}/allow-publishing`, host, "POST", { expectedEpoch: 1 })).status).toBe(409);
      const again = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
      expect(again.role).toBe("listener");
      phases.finalListener = 1;
    } finally {
      original?.close(); listener?.close(); resumed?.close();
      const ended = await control(path, host, "DELETE");
      expect(ended.status).toBe(204);
      phases.cleanup = ended.status;
    }
    console.info("[publication-allow-livekit]", JSON.stringify(phases));
  }, 15_000);

  test("rejects forged/cross-workspace grants, enforces listener permission, and revokes active signals", async () => {
    const host = "host|workspace1";
    const listener = "listener|workspace1";
    const speaker = "speaker|workspace1";
    expect((await control("/rooms", host, "POST", { seats: 4, mode: "controlled" })).status).toBe(503);
    const response = await control("/rooms", host, "POST", { seats: 4, large: true });
    expect(response.status).toBe(201);
    const { id } = await response.json() as MeetingSfuRoom;
    const path = `/rooms/${id}`;
    expect((await control("/rooms", host, "POST", { seats: 1, large: true })).status).toBe(409);
    expect((await control(`${path}/credentials`, listener, "POST")).status).toBe(403);
    expect((await control(`${path}/participants`, host, "POST", { subject: "listener", role: "host" })).status).toBe(400);
    const allow = await control(`${path}/participants`, host, "POST", { subject: "listener", role: "listener" });
    expect(allow.status).toBe(201);
    const invited = await allow.json() as MeetingSfuParticipant;
    const allowSpeaker = await control(`${path}/participants`, host, "POST", { subject: "speaker", role: "speaker" });
    expect(allowSpeaker.status).toBe(201);
    const invitedSpeaker = await allowSpeaker.json() as MeetingSfuParticipant;
    expect((await control(`${path}/credentials`, "listener|workspace2", "POST")).status).toBe(403);
    expect((await control(`${path}/credentials`, "expired|workspace1", "POST")).status).toBe(401);
    const listenerGrant = await (await control(`${path}/credentials`, listener, "POST")).json() as MeetingSfuCredentials;
    const speakerGrant = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
    expect(listenerGrant.role).toBe("listener");
    const { sub, iss, exp, video } = decodeJwt(listenerGrant.token);
    expect(video).toEqual({
      roomJoin: true, room: `ck-meeting-${id}`, canPublish: false, canSubscribe: true,
      canPublishData: false, canUpdateOwnMetadata: false,
    });
    expect(exp! - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(90);
    const validation = signalEndpoint(listenerGrant, true);
    expect((await fetch(validation, { headers: { origin: appOrigin } })).headers.get("access-control-allow-origin")).toBe(appOrigin);
    expect((await fetch(validation, { headers: { origin: "https://other.example" } })).status).toBe(403);
    const nativeHeaders = { Authorization: `Bearer ${listenerGrant.token}` };
    expect((await fetch(validation, { headers: nativeHeaders })).status).toBe(403);
    const nativeValidation = new URL(validation);
    nativeValidation.searchParams.delete("access_token");
    expect((await fetch(nativeValidation, { headers: nativeHeaders })).status).toBe(200);
    expect((await fetch(nativeValidation, { headers: { Authorization: `Bearer ${randomBytes(24).toString("hex")}` } })).status).toBe(403);
    const forged = await new SignJWT({ video: { roomJoin: true, room: `ck-meeting-${id}`, canPublish: true } })
      .setIssuer(iss!).setSubject(sub!).setExpirationTime(exp!).setProtectedHeader({ alg: "HS256" })
      .sign(new TextEncoder().encode(randomBytes(32).toString("hex")));
    expect((await fetch(signalEndpoint({ ...listenerGrant, token: forged }, true))).status).toBe(403);
    expect((await fetch(`${signalAddress}/twirp/livekit.RoomService/ListRooms`, { method: "POST" })).status).toBe(404);
    const listenerSignal = new SignalProbe(listenerGrant);
    const speakerSignal = new SignalProbe(speakerGrant);
    try {
      expect(await listenerSignal.find("join")).toBeDefined();
      expect(await speakerSignal.find("join")).toBeDefined();
      listenerSignal.addTrack();
      listenerSignal.addTrack(TrackSource.MICROPHONE, TrackType.AUDIO);
      listenerSignal.addTrack(TrackSource.SCREEN_SHARE);
      speakerSignal.addTrack();
      expect(await speakerSignal.find("trackPublished")).toBeDefined();
      expect(await listenerSignal.find("trackPublished", 250)).toBeUndefined();
      expect((await observeParticipantControl("stop-publishing", speakerSignal,
        () => control(`${path}/participants/${invitedSpeaker.id}/stop-publishing`, host, "POST"))).status).toBe(204);
      expect((await fetch(signalEndpoint(speakerGrant, true))).status).toBe(403);
      const demoted = await (await control(`${path}/credentials`, speaker, "POST")).json() as MeetingSfuCredentials;
      expect(decodeJwt(demoted.token).video).toMatchObject({ canPublish: false });
      const demotedSignal = new SignalProbe(demoted);
      try {
        expect(await demotedSignal.find("join")).toBeDefined();
        expect((await control(path, listener, "DELETE")).status).toBe(403);
        expect((await control(`${path}/participants/${invited.id}`, host, "DELETE")).status).toBe(204);
        await listenerSignal.closed;
        expect((await fetch(validation)).status).toBe(403);
        expect((await control(`${path}/credentials`, listener, "POST")).status).toBe(403);
        expect((await control(path, host, "DELETE")).status).toBe(204);
        await demotedSignal.closed;
        expect((await fetch(signalEndpoint(demoted, true))).status).toBe(403);
      } finally {
        demotedSignal.close();
      }
      expect((await control("/rooms", host, "POST", { seats: 4, large: true })).status).toBe(201);
    } finally {
      listenerSignal.close();
      speakerSignal.close();
    }
  }, 15000);
});

test("落库中断告警上报：参会人 POST 返回 204", async () => {
  const { service, host, app } = rosterTelemetryFixture();
  try {
    const daily = await service.create(host, 2);
    const auth = { Authorization: "host|workspace1" };
    expect((await app.request(`/api/meeting/sfu/rooms/${daily.id}/transcription/persistence-alert`,
      { method: "POST", headers: auth })).status).toBe(204);
  } finally {
    service.close();
  }
});

test("文字流只给参会人，踢出后现有流关闭且不能重新读取", async () => {
  const { service, host, app } = rosterTelemetryFixture();
  const owner = { ...host, subject: "host", workspaceAdmin: false };
  try {
    const room = await service.create(owner, 2);
    const member = await service.invite(owner, room.id, "reader", "listener");
    const url = `/api/meeting/sfu/rooms/${room.id}/transcript`;
    const watch = (subject: string) => app.request(url, {
      headers: { Authorization: `${subject}|workspace1`, Accept: "text/event-stream" },
    });
    expect((await watch("outside")).status).toBe(403);
    expect((await watch("expired")).status).toBe(401);
    const response = await watch("reader");
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-store");
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"segments":[]');
    await service.kick(owner, room.id, member.id);
    expect((await reader.read()).done).toBe(true);
    expect((await watch("reader")).status).toBe(403);
  } finally {
    service.close();
  }
});

test("大会续租同时签发当前成员的短期中继凭据，未授权请求拿不到凭据", async () => {
  const { service } = rosterTelemetryFixture();
  const options = { ...config, TURN_SHARED_SECRET: secret, TURN_URLS: ["turn:relay.example.test:3478"],
    STUN_URLS: [], TURN_CREDENTIAL_TTL_SECONDS: 90 };
  const app = topologyFixture(service, options).onError(handleError);
  const post = (path: string, subject: string, body: object = {}) => app.request("/api/meeting/sfu/rooms" + path, {
    method: "POST", headers: { authorization: subject + "|workspace1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const { id } = await (await post("", "host", { seats: 2, large: true })).json() as MeetingSfuRoom;
    const path = "/" + id + "/credentials";
    for (const subject of ["disabled", "expired", "uninvited"]) {
      const response = await post(path, subject);
      expect([401, 403]).toContain(response.status);
      expect(await response.json()).not.toHaveProperty("ice");
    }
    for (const ttl of [90, 180]) {
      options.TURN_CREDENTIAL_TTL_SECONDS = ttl;
      const response = await post(path, "host");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const { ice } = await response.json() as MeetingSfuCredentials;
      expect(ice?.ttlSeconds).toBe(ttl);
      expect(ice?.iceServers[0]?.username?.split(":")[0]).toBe(String(Date.parse(ice!.expiresAt) / 1000));
    }
  } finally { service.close(); }
});
