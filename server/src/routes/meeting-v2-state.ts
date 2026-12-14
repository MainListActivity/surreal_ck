import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PrivateMeetingSfu, SfuActor } from "../meeting/sfu";
import { HttpError } from "../http-error";

const hour = 60 * 60_000;
const waitingTtl = 15 * 60_000;
// 租约必须覆盖最坏心跳间隙：慢网下心跳 RPC 可达秒级且允许连续失败数次，
// 短租约会把活人逐出。优雅离开走 leave 立即摘除，租约只兜底崩溃/断网。
const memberLease = 45_000;
const guestLease = 45_000;
const maxMesh = 4;
const maxRequests = 64;
const signalTtl = 35_000;
const hex = /^[0-9a-f]{64}$/u;
const digits = /^[0-9]{6}$/u;
const dbName = /^ws_[a-z0-9]{12}$/u;
const opaque = () => randomBytes(32).toString("hex");

type Participant = { member: string; join_id: string; lease: number; name?: string };
type Guest = { name: string; expires: number; status: "waiting" | "admitted" | "revoked"; connection?: string };
type Signal = {
  id: string; sender: string; recipient: string; sender_join: string; recipient_join: string;
  attempt: number; nonce: string; route: "direct" | "relay"; offer: string; offer_hash: string;
  answer: string | null; answer_hash: string | null; expires: number;
};
type MediaState = { generation: number; topology: "mesh" | "switching" | "sfu"; room?: string; initiator?: string;
  pending?: string[]; recording?: boolean; interrupted?: boolean; stopped?: boolean };
export type MeetingRoomState = {
  media?: MediaState;
  meshHistoryTracked?: boolean;
  meshUnconfirmedExit?: boolean;
  host: string; expires: number; ended: boolean; version: number; locked: boolean;
  invite: { digest: string; code: string | null; expires: number } | null;
  members: Participant[]; invitees: string[]; guests: Record<string, Guest>; signals: Record<string, Signal>;
  // 显式 leave 的成员墓碑：区分主动离开与租约清扫，墓碑内成员心跳不触发自愈复苏。
  departed?: string[];
};
export interface MeetingStore {
  read(database: string, id: string): Promise<{ revision: number; state: MeetingRoomState } | null>;
  write(database: string, id: string, revision: number | null, state: MeetingRoomState): Promise<boolean>;
}
export type Scope = { database: string; room: string };
export type Command = Record<string, unknown>;
type GuestSession = Scope & { digest: string };
export const invalidInvite = () => new HttpError(403, "meeting-guest-invalid", "访客链接或访问码无效");
const revoked = () => new HttpError(401, "meeting-guest-revoked", "访客会话已失效");
const denied = () => new HttpError(403, "meeting-denied", "会议请求被拒绝");
const expired = () => new HttpError(409, "meeting-expired", "会议已结束或已过期");
const full = () => new HttpError(409, "meeting-full", "当前会议人数已满");
const conflict = () => new HttpError(409, "meeting-conflict", "会议状态冲突");

export function commandObject(value: unknown): Command {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Command : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function publicMedia(media?: MediaState) {
  return { topology: media?.topology ?? "mesh", generation: media?.generation ?? 0, recording: !!media?.recording,
    interrupted: !!media?.interrupted, stopped: !!media?.stopped };
}
function requireMesh(state: MeetingRoomState, command: Command) {
  if (state.media && (state.media.topology !== "mesh" || state.media.generation !== command.generation)) throw conflict();
}
const mediaOps = new Set(["media_topology", "media_ack", "media_credentials", "promote_recording", "cancel_promotion", "stop_recording"]);
const noMedia = () => new HttpError(503, "meeting-sfu-unavailable", "私有会议录制暂不可用");
type Identity = { subject: string; name: string; expiresAt: number };
function meshLease(state: MeetingRoomState, now: number, guest?: Guest): number {
  return Math.min(state.expires, now + (state.media && state.media.topology !== "mesh" ? 45_000 : guest ? guestLease : memberLease), guest?.expires ?? state.expires);
}

function prune(state: MeetingRoomState, now: number): boolean {
  const previous = state.members.length;
  state.members = state.members.filter((entry) => entry.lease > now);
  const changed = previous !== state.members.length;
  if (changed) {
    if (!state.media || state.media.topology === "mesh") state.meshUnconfirmedExit = true;
    state.version++;
  }
  for (const [id, edge] of Object.entries(state.signals)) {
    if (edge.expires <= now || !state.members.some((p) => p.join_id === edge.sender_join)
      || !state.members.some((p) => p.join_id === edge.recipient_join)) delete state.signals[id];
  }
  return changed;
}

function snapshot(scope: Scope, state: MeetingRoomState, local: Participant, now: number, guest: boolean) {
  // 信令与主持视角的等候室随心跳捎带：稳态下客户端只需低频快照一个请求，
  // 不再为 poll_offers/poll_answers/guest_host status 单独发请求（请求预算治理）。
  const rows = Object.values(state.signals);
  const hostView = state.host === local.member ? {
    enabled: state.invite !== null && state.invite.expires > now,
    locked: state.locked,
    expires: state.invite?.expires ?? null,
    guests: Object.entries(state.guests).filter(([, g]) => g.status !== "revoked" && g.expires > now)
      .map(([id, g]) => ({ id, name: g.name, status: g.status })),
  } : undefined;
  return {
    workspace: guest ? "meeting" : scope.database,
    media: publicMedia(state.media),
    room: {
      id: scope.room,
      code: guest ? "GUEST000" : `V2${scope.room.toUpperCase()}`,
      host: state.host,
      status: state.ended ? "ended" : "open",
      version: state.version,
      expires_unix: Math.floor(state.expires / 1000),
    },
    local_join: local.join_id,
    server_unix: Math.floor(now / 1000),
    members: (state.ended ? [] : state.members).map((p) => ({
      member: p.member, join_id: p.join_id, lease_expires_unix: Math.ceil(p.lease / 1000),
    })),
    offers: rows.filter((row) => row.recipient_join === local.join_id && row.answer === null)
      .map((row) => viewSignal(scope, row, now, guest)),
    answers: rows.filter((row) => row.sender_join === local.join_id && row.answer !== null)
      .map((row) => viewSignal(scope, row, now, guest)),
    ...(hostView ? { host_guests: hostView } : {}),
  };
}

function viewSignal(scope: Scope, signal: Signal, now: number, guest: boolean) {
  const { expires, ...row } = signal;
  return { ...row, workspace: guest ? "meeting" : scope.database, room: scope.room,
    expires_unix: Math.floor(expires / 1000), server_unix: Math.floor(now / 1000) };
}

function sdp(command: Command, kind: "offer" | "answer"): { body: string; hash: string } {
  const body = text(command[kind]);
  const hash = text(command[`${kind}_hash`]);
  if (!hex.test(hash) || body.length > 49_152 || !/^[\x20-\x7e]+$/u.test(body)
    || createHash("sha256").update(body).digest("hex") !== hash) throw denied();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw denied();
  }
  const data = commandObject(parsed);
  const value = text(data.sdp);
  if (Object.keys(data).length !== 2 || data.type !== kind || !value.startsWith("v=0\r\n")
    || !["\r\nm=", "\r\na=fingerprint:sha-256 ", "\r\na=ice-ufrag:", "\r\na=ice-pwd:"].every((part) => value.includes(part))) throw denied();
  return { body, hash };
}

function signal(scope: Scope, state: MeetingRoomState, local: Participant, command: Command, now: number, guest: boolean) {
  requireMesh(state, command);
  const op = command.op;
  const join = local.join_id;
  if (op === "poll_offers" || op === "poll_answers") {
    return Object.values(state.signals).filter((row) => op === "poll_offers"
      ? row.recipient_join === join && row.answer === null
      : row.sender_join === join && row.answer !== null).map((row) => viewSignal(scope, row, now, guest));
  }
  if (op !== "post_offer" && op !== "post_answer") throw denied();
  const peer = state.members.find((p) => p.join_id === command.peer_join_id);
  const offer = op === "post_offer";
  if (!peer || (offer ? join >= peer.join_id : join <= peer.join_id)) throw denied();
  const { attempt, nonce, route } = command;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 4_294_967_295
    || typeof nonce !== "string" || !hex.test(nonce) || (route !== "direct" && route !== "relay")) throw denied();
  const sender = offer ? local : peer;
  const recipient = offer ? peer : local;
  const key = `${sender.join_id}:${recipient.join_id}`;
  let row = state.signals[key];
  if (offer) {
    const data = sdp(command, "offer");
    if (row && row.attempt >= attempt) {
      if (row.attempt !== attempt || row.nonce !== nonce || row.offer_hash !== data.hash || row.route !== route) throw conflict();
    } else {
      row = { id: opaque(), sender: sender.member, recipient: recipient.member, sender_join: sender.join_id, recipient_join: recipient.join_id,
        attempt, nonce, route, offer: data.body, offer_hash: data.hash, answer: null, answer_hash: null, expires: now + signalTtl };
      state.signals[key] = row;
    }
  } else {
    const data = sdp(command, "answer");
    if (!row || row.id !== command.id || row.attempt !== attempt || row.nonce !== nonce || row.route !== route
      || row.offer_hash !== command.offer_hash || (row.answer_hash !== null && row.answer_hash !== data.hash)) throw conflict();
    row.answer = data.body;
    row.answer_hash = data.hash;
  }
  return viewSignal(scope, row, now, guest);
}

export class MeetingV2 {
  readonly #queues = new Map<string, Promise<void>>();
  constructor(private readonly store: MeetingStore, private readonly key: string, private readonly clock = Date.now,
    private readonly sfu?: PrivateMeetingSfu) {
    sfu?.setControllerVerifier((workspace, roomId, subject) => this.verifyController(workspace, roomId, subject));
  }

  async #serial<T>(scope: Scope, run: () => Promise<T>): Promise<T> {
    const key = scope.database + "." + scope.room;
    const pending = (this.#queues.get(key) ?? Promise.resolve()).then(run);
    const done = pending.then(() => {}, () => {});
    this.#queues.set(key, done);
    try { return await pending; } finally { if (this.#queues.get(key) === done) this.#queues.delete(key); }
  }

  #controller(scope: Scope, state: MeetingRoomState): SfuActor {
    // 只用于 origin 内部操作私有房；不给任何客户端签发该控制身份的凭证。
    // 身份绑定到具体会议房间：内嵌 v2 房间号供 SFU 侧反查数据库会议记录验证，
    // HMAC 覆盖（库，房间）——A 房的控制身份在 B 房无效，伪造房间号过不了摘要核对。
    return { workspace: scope.database, subject: "v2-controller:" + scope.room + ":" + this.digest(scope.database, scope.room),
      name: "会议控制面", expiresAt: state.expires };
  }

  /**
   * SFU 侧 bridged 房控制身份的数据库验证链：解析身份内嵌的 v2 房间号，核对 HMAC 摘要，
   * 再以数据库会议记录为准——会议存在、未结束、未过期，且其媒体房间正是被操作的 SFU 房。
   */
  async verifyController(workspace: string, sfuRoomId: string, subject: string): Promise<boolean> {
    const [, room, mac, ...rest] = subject.split(":");
    if (!subject.startsWith("v2-controller:") || !room || !mac || rest.length > 0 || !hex.test(room)) return false;
    if (!equal(this.digest(workspace, room), mac)) return false;
    const row = await this.store.read(workspace, room).catch(() => null);
    if (!row || row.state.ended || row.state.expires <= this.clock()) return false;
    return row.state.media?.topology !== "mesh" && row.state.media?.room === sfuRoomId;
  }

  #mediaSubject(scope: Scope, member: string, join: string): string {
    return "v2-peer:" + this.digest(scope.room, member + "/" + join);
  }

  async #snapshot(scope: Scope, state: MeetingRoomState, local: Participant, now: number, guest: boolean) {
    const result = snapshot(scope, state, local, now, guest);
    if (state.media?.topology === "sfu" && state.media.room) {
      // 在已有的 V2 心跳里读本进程 SFU 状态，不读 Egress API；全房可见 #609/#610 的录制中断通知。
      try {
        if (!this.sfu) throw noMedia();
        const live = await this.sfu.recordingState(this.#controller(scope, state), state.media.room);
        result.media = { ...result.media, recording: live.recording, interrupted: !!live.interrupted, stopped: !!live.stopped };
      } catch { if (!result.media.stopped) result.media.interrupted = true; }
    }
    return result;
  }

  async #syncMedia(scope: Scope) {
    const saved = await this.store.read(scope.database, scope.room);
    if (!saved?.state.media?.room || !this.sfu) return;
    const state = saved.state, id = state.media!.room!, actor = this.#controller(scope, state);
    if (state.ended) { await this.sfu.end(actor, id); return; }
    const current = new Set(state.members.filter((m) => m.lease > this.clock())
      .map((m) => this.#mediaSubject(scope, m.member, m.join_id)));
    for (const participant of await this.sfu.participants(actor, id)) {
      if (participant.role !== "host" && !current.has(participant.memberSubject)) {
        await this.sfu.releasePromoted(actor, id, participant.id);
      }
    }
  }

  async #mediaCommand(scope: Scope, member: string, command: Command, identity?: Identity, guestConnection?: string) {
    const row = await this.store.read(scope.database, scope.room);
    if (!row || row.state.ended || row.state.expires <= this.clock()) throw expired();
    const state = row.state, now = this.clock(), op = command.op;
    const person = state.members.find((m) => m.member === member && m.lease > now);
    const guest = member.startsWith("guest:") ? state.guests[member.slice(6)] : undefined;
    if (!person) throw denied();
    if (!identity && (!guest || guest.status !== "admitted" || !guest.connection || guest.expires <= now ||
      !state.invite || state.invite.expires <= now || !equal(guest.connection, this.digest("connection", guestConnection ?? "")))) throw revoked();
    if (identity && (person.join_id !== command.join_id || identity.expiresAt <= now)) throw denied();
    const host = !!identity && state.host === member, prior = state.media;
    const control = this.#controller(scope, state);
    const persist = async () => {
      if (!await this.store.write(scope.database, scope.room, row.revision, state)) throw conflict();
    };
    // 桥接期（发布切换只读副本）：媒体控制写（升级录制/停止/确认/准入取票的副作用）
    // 在任何副作用前统一 503 可重试——心跳租约与 media_topology 状态同步不受影响。
    if (op !== "media_topology" && this.sfu?.isReadonly) {
      throw new HttpError(503, "meeting-sfu-readonly", "服务正在发布切换，请稍后重试");
    }
    person.lease = meshLease(state, now, guest);
    if (op === "media_topology") {
      if (prior?.room && prior.topology === "sfu") {
        if (!this.sfu) throw noMedia();
        const status = await this.sfu.recordingState(control, prior.room);
        prior.recording = status.recording; prior.interrupted = !!status.interrupted; prior.stopped = !!status.stopped;
      }
      await persist(); return publicMedia(prior);
    }
    if (!this.sfu) throw noMedia();
    if (op === "promote_recording") {
      if (!host) throw denied();
      if (prior && prior.topology !== "mesh") return publicMedia(prior);
      // P2P 的已建立连接不能从服务端强制断开。老房没有完备离场历史，超时也不能充当关轨确认。
      if (!state.meshHistoryTracked || state.meshUnconfirmedExit || state.members.some((m) => m.lease <= now)) {
        throw new HttpError(409, "meeting-mesh-release-unconfirmed", "有旧客户端或未确认离场的连接；请在新会议中录制");
      }
      // 先预留且不签任何媒体票。容量预检失败保持原 Mesh；控制身份独立于实际参会者，不占媒体席。
      const privateRoom = await this.sfu.createPromoted(control, maxMesh);
      state.media = { topology: "switching", generation: (prior?.generation ?? 0) + 1, room: privateRoom.id,
        initiator: identity!.subject, pending: state.members.filter((m) => m.lease > now).map((m) => m.join_id) };
      state.signals = {}; state.version++;
      for (const m of state.members) if (m.lease > now) m.lease = meshLease(state, now, m.member.startsWith("guest:") ? state.guests[m.member.slice(6)] : undefined);
      try { await persist(); } catch (error) { await this.sfu.end(control, privateRoom.id); throw error; }
      return publicMedia(state.media);
    }
    if (!prior?.room || prior.topology === "mesh" || command.generation !== prior.generation) throw conflict();
    if (op === "cancel_promotion") {
      if (!host) throw denied();
      if (prior.topology !== "switching" || await this.sfu.recording(control, prior.room)) throw conflict();
      state.media = { generation: prior.generation + 1, topology: "mesh" }; state.signals = {}; state.version++;
      // 先 CAS 提交安全回退；若事务冲突，旧的未录制私有房仍在，可以重试。此前从未向切换中房签媒体票。
      await persist();
      // end 先标 closing，若上游删除失败，SFU 自带 sweep 重试。已持久化的 Mesh 不依赖清理成功。
      await this.sfu.end(control, prior.room).catch(() => undefined);
      return publicMedia(state.media);
    }
    if (op === "media_ack") {
      if (prior.topology === "switching") {
        prior.pending = (prior.pending ?? []).filter((join) => join !== person.join_id);
        if (!prior.pending.length && host) {
          const status = await this.sfu.startDailyRecording(control, prior.room, prior.initiator);
          prior.topology = "sfu"; prior.recording = status.recording; prior.interrupted = !!status.interrupted;
          state.version++;
        }
      }
      await persist(); return publicMedia(prior);
    }
    if (prior.topology !== "sfu") throw conflict();
    if (op === "stop_recording") {
      if (!host) throw denied();
      const status = await this.sfu.stopDailyRecording(control, prior.room);
      prior.recording = status.recording; prior.interrupted = !!status.interrupted; prior.stopped = !!status.stopped;
      await persist(); return publicMedia(prior);
    }
    if (op !== "media_credentials") throw denied();
    const status = await this.sfu.recordingState(control, prior.room);
    if (status.recording && command.consent !== true) throw new HttpError(403, "meeting-recording-consent-required", "请先确认本场正在录制");
    const subject = this.#mediaSubject(scope, member, person.join_id);
    const actor = { workspace: scope.database, subject, name: guest?.name ?? identity!.name,
      expiresAt: Math.min(state.expires, person.lease, guest?.expires ?? identity!.expiresAt) };
    await persist();
    await this.sfu.invite(control, prior.room, subject, "speaker");
    return this.sfu.credentials(actor, prior.room, command.consent === true);
  }


  digest(domain: string, value: string): string {
    return createHmac("sha256", this.key).update(JSON.stringify(["meeting-v2", domain, value])).digest("hex");
  }

  member(database: string, subject: string): string {
    return `member:${this.digest(database, subject)}`;
  }

  parseScope(value: string): Scope | null {
    const [database, room, ...rest] = value.split(".");
    return database && room && rest.length === 0 && dbName.test(database) && hex.test(room) ? { database, room } : null;
  }

  session(value: string): GuestSession | null {
    const [scope, secret, mac, ...rest] = value.split("~");
    const parsed = this.parseScope(scope ?? "");
    return parsed && secret && mac && !rest.length && hex.test(secret)
      && equal(this.digest("cookie", `${scope}~${secret}`), mac) ? { ...parsed, digest: this.digest("guest", secret) } : null;
  }

  async #change<T>(scope: Scope, action: (state: MeetingRoomState, now: number) => { value: T; write?: boolean } | Promise<{ value: T; write?: boolean }>, missing = denied): Promise<T> {
    for (let i = 0; i < 12; i++) {
      const row = await this.store.read(scope.database, scope.room);
      if (!row) throw missing();
      const now = this.clock();
      const { value, write } = await action(row.state, now);
      if (!write || await this.store.write(scope.database, scope.room, row.revision, row.state)) return value;
      await Bun.sleep(2 * (i + 1));
    }
    throw conflict();
  }

  async memberCommand(database: string, member: string, command: Command, identity?: Identity): Promise<unknown> {
    if (command.op === "capability") return this.#memberCommand(database, member, command);
    const room = command.op === "create" ? text(command.nonce) : command.op === "join"
      ? text(command.code).match(/^V2([0-9A-F]{64})$/u)?.[1]?.toLowerCase() ?? "" : text(command.room);
    if (!hex.test(room)) throw denied();
    // 桥接期（发布切换只读副本）在命令分派处拦控制写：结束与访客主持动作（准入/撤销）
    // 的确认依赖媒体收敛，只读副本执行会落库一半——在任何副作用前 503 让前端重试。
    // end 一律拦截（它没有只读形态——带 status 的 end 仍是结束语义）；status 例外只属
    // guest_host 的纯读轮询。心跳（renew/snapshot/信令）、进出与邀请照常服务。
    const controlWrite = command.op === "end"
      || (command.op === "guest_host" && command.action !== "status");
    if (controlWrite && this.sfu?.isReadonly) {
      throw new HttpError(503, "meeting-sfu-readonly", "服务正在发布切换，请稍后重试");
    }
    const scope = { database, room };
    return this.#serial(scope, async () => {
      if (mediaOps.has(String(command.op))) {
        if (!identity || this.member(database, identity.subject) !== member) throw denied();
        return this.#mediaCommand(scope, member, command, identity);
      }
      const value = await this.#memberCommand(database, member, command);
      // end 始终同步媒体——结束语义没有只读形态，库内已结束而媒体不收敛就是半完成。
      // status 例外只属 guest_host 的纯读轮询；join/leave 本不是读操作，一律同步。
      const syncAfter = command.op === "end" || command.op === "join" || command.op === "leave"
        || (command.op === "guest_host" && command.action !== "status");
      if (syncAfter) await this.#syncMedia(scope);
      return value;
    });
  }

  async #memberCommand(database: string, member: string, command: Command): Promise<unknown> {
    const op = command.op;
    const room = op === "create" ? text(command.nonce)
      : op === "join" ? text(command.code).match(/^V2([0-9A-F]{64})$/u)?.[1]?.toLowerCase() ?? ""
        : text(command.room);
    const join = op === "create" ? room : text(command.join_id);
    if (op === "capability") return { version: "meeting_v2", member };
    if (!hex.test(room) || !hex.test(join)) throw denied();
    const scope = { database, room };
    if (op === "create") {
      const now = this.clock();
      const local = { member, join_id: join, lease: now + memberLease };
      const state: MeetingRoomState = { host: member, expires: now + 2 * hour, ended: false, version: 1, locked: false, meshHistoryTracked: true,
        invite: null, members: [local], invitees: [], guests: {}, signals: {} };
      if (await this.store.write(database, room, null, state)) return this.#snapshot(scope, state, local, now, false);
      throw conflict();
    }
    return this.#change<unknown>(scope, (state, now) => {
      if (state.expires <= now || state.ended) throw expired();
      const pruned = prune(state, now);
      const host = state.host === member;
      let current = state.members.find((p) => p.member === member);
      if (!current && (op === "snapshot" || op === "renew") && (host || state.invitees.includes(member))
        && !(state.departed ?? []).includes(member)) {
        // 租约清扫后的自愈复苏：到达的心跳即是存活证据，授权口径与 join 一致。
        // 房间满则不复原；显式 leave 进 departed 墓碑的不复原（与清扫摘除区分），重进须走 join。
        // join_id 原样保留——peer 边按 join_id 键控，复苏后各端按花名册差异重建。
        if (state.members.length >= maxMesh) throw full();
        if (!state.media || state.media.topology === "mesh") state.meshUnconfirmedExit = true;
        current = { member, join_id: join, lease: meshLease(state, now) };
        state.members = [...state.members, current];
        state.version++;
      }
      if (op === "join") {
        if (!host && !state.invitees.includes(member)) throw denied();
        if (state.members.some((p) => p.member !== member && p.join_id === join)) throw conflict();
        if (!current && state.members.length >= maxMesh) throw full();
        if (current && current.join_id !== join && (!state.media || state.media.topology === "mesh")) state.meshUnconfirmedExit = true;
        const local = { member, join_id: join, lease: meshLease(state, now) };
        state.members = [...state.members.filter((p) => p.member !== member), local];
        if (state.departed) state.departed = state.departed.filter((p) => p !== member);
        state.version++;
        return { value: this.#snapshot(scope, state, local, now, false), write: true };
      }
      if (!current || current.join_id !== join) throw denied();
      if (op === "snapshot" || op === "renew") {
        current.lease = meshLease(state, now);
        return { value: this.#snapshot(scope, state, current, now, false), write: true };
      }
      if (op === "leave") {
        state.members = state.members.filter((p) => p !== current);
        state.departed = [...new Set([...(state.departed ?? []), member])].slice(-maxRequests);
        state.version++;
        return { value: null, write: true };
      }
      if (op === "end" || op === "invite_members" || op === "guest_host") {
        if (!host) throw denied();
        if (op === "end") {
          state.ended = true;
          state.members = [];
          state.signals = {};
          state.guests = {};
          state.invite = null;
          return { value: null, write: true };
        }
        if (op === "invite_members") {
          const invitees = command.recipients;
          if (!Array.isArray(invitees) || invitees.length > maxRequests || !invitees.every((id) => typeof id === "string" && /^member:[0-9a-f]{64}$/u.test(id))) throw denied();
          state.invitees = [...new Set([...state.invitees, ...invitees.map(String)])];
          if (state.invitees.length > maxRequests) throw full();
          return { value: { room, invited: invitees }, write: true };
        }
        return this.#host(scope, state, command, now, pruned);
      }
      return { value: signal(scope, state, current, command, now, false), write: pruned || op === "post_offer" || op === "post_answer" };
    });
  }

  #host(scope: Scope, state: MeetingRoomState, command: Command, now: number, pruned: boolean): { value: unknown; write?: boolean } {
    const action = command.action;
    if (action === "status") {
      return { write: pruned, value: {
        enabled: state.invite !== null && state.invite.expires > now, locked: state.locked,
        expires: state.invite?.expires ?? null,
        guests: Object.entries(state.guests).filter(([, g]) => g.status !== "revoked" && g.expires > now)
          .map(([id, g]) => ({ id, name: g.name, status: g.status })),
      } };
    }
    if (action === "lock" || action === "unlock") {
      state.locked = action === "lock";
      return { value: null, write: true };
    }
    if (action === "rotate" || action === "close") {
      if ((!state.media || state.media.topology === "mesh") && state.members.some((p) => p.member.startsWith("guest:"))) state.meshUnconfirmedExit = true;
      state.members = state.members.filter((p) => !p.member.startsWith("guest:"));
      state.guests = {};
      prune(state, now);
      state.version++;
      state.invite = null;
      if (action === "close") return { value: null, write: true };
      const code = text(command.code);
      if (code && !digits.test(code)) throw denied();
      const token = opaque();
      const digest = this.digest("link", token);
      state.invite = { digest, code: code ? this.digest(digest, code) : null, expires: Math.min(now + 2 * hour, state.expires) };
      return { value: { token: `${scope.database}.${scope.room}.${token}` }, write: true };
    }
    const id = text(command.id);
    if (!hex.test(id)) throw denied();
    const guest = state.guests[id];
    if (!guest || guest.status === "revoked" || guest.expires <= now) throw denied();
    if (action === "admit") {
      if (guest.status !== "waiting" || state.locked || !state.invite || state.invite.expires <= now) throw denied();
      const reserved = Object.entries(state.guests).filter(([key, g]) =>
        g.status === "admitted" && g.expires > now && !state.members.some((p) => p.member === `guest:${key}`)).length;
      if (state.members.length + reserved >= maxMesh) throw full();
      guest.status = "admitted";
      guest.expires = state.invite.expires;
    } else if (action === "reject" || action === "remove") {
      if ((!state.media || state.media.topology === "mesh") && state.members.some((p) => p.member === "guest:" + id)) state.meshUnconfirmedExit = true;
      guest.status = "revoked";
      delete guest.connection;
      state.members = state.members.filter((p) => p.member !== `guest:${id}`);
      prune(state, now);
      state.version++;
    } else {
      throw denied();
    }
    return { value: null, write: true };
  }

  async open(token: string, code: string, name: string, oldCookie: string): Promise<string> {
    const [database, room, secret, ...rest] = token.split(".");
    const scope = this.parseScope(`${database}.${room}`);
    if (!scope || !secret || !hex.test(secret) || rest.length) throw invalidInvite();
    const digest = this.digest("link", secret);
    const previous = this.session(oldCookie);
    const session = opaque();
    const payload = `${database}.${room}~${session}`;
    return this.#change(scope, (state, now) => {
      const invite = state.invite;
      const correctCode = equal(this.digest(digest, code), invite?.code ?? this.digest(digest, ""));
      if (!invite || !equal(digest, invite.digest) || !correctCode || invite.expires <= now || state.ended
        || state.locked || !name || name.length > 80) throw invalidInvite();
      if (previous?.database === database && previous.room === room) {
        const guest = state.guests[previous.digest];
        if (guest && guest.status !== "revoked" && guest.expires > now) return { value: oldCookie };
        if (guest?.status === "revoked") throw invalidInvite();
      }
      if (Object.keys(state.guests).length >= maxRequests) throw invalidInvite();
      state.guests[this.digest("guest", session)] = { name, expires: Math.min(invite.expires, now + waitingTtl), status: "waiting" };
      return { value: `${payload}~${this.digest("cookie", payload)}`, write: true };
    }, invalidInvite);
  }

  async guestCommand(cookie: string, command: Command): Promise<unknown> {
    const session = this.session(cookie);
    if (!session) throw revoked();
    return this.#serial(session, async () => {
      if (mediaOps.has(String(command.op))) return this.#mediaCommand(session, "guest:" + session.digest, command, undefined, text(command.connection));
      const value = await this.#guestCommand(session, command);
      if (command.op === "connect" || command.op === "leave") await this.#syncMedia(session);
      return value;
    });
  }

  async #guestCommand(session: GuestSession, command: Command): Promise<unknown> {
    const { op } = command;
    return this.#change<unknown>(session, async (state, now) => {
      const guest = state.guests[session.digest];
      if (state.ended || !state.invite || state.invite.expires <= now || !guest || guest.status === "revoked" || guest.expires <= now) throw revoked();
      if (op === "status") return { value: { status: guest.status } };
      if (guest.status !== "admitted") throw denied();
      const pruned = prune(state, now);
      const member = `guest:${session.digest}`;
      let current = state.members.find((p) => p.member === member);
      if (op === "connect") {
        if (current && (!state.media || state.media.topology === "mesh")) state.meshUnconfirmedExit = true;
        if (!current && state.members.length >= maxMesh) throw full();
        const connection = opaque();
        guest.connection = this.digest("connection", connection);
        const local = { member, join_id: opaque(), name: guest.name, lease: meshLease(state, now, guest) };
        state.members = [...state.members.filter((p) => p.member !== member), local];
        state.version++;
        return { value: { connection, snapshot: await this.#snapshot(session, state, local, now, true) }, write: true };
      }
      if (!guest.connection || !equal(guest.connection, this.digest("connection", text(command.connection)))) throw revoked();
      if (!current && (op === "snapshot" || op === "renew")) {
        // 与成员路径同一自愈复苏：连接凭证即授权，撤销在上文已先判。
        // join_id 必须沿用客户端心跳原值——客户端按它核对名册自我存在。
        const join = text(command.join_id);
        if (!hex.test(join)) throw revoked();
        if (state.members.length >= maxMesh) throw full();
        if (!state.media || state.media.topology === "mesh") state.meshUnconfirmedExit = true;
        current = { member, join_id: join, name: guest.name, lease: meshLease(state, now, guest) };
        state.members = [...state.members, current];
        state.version++;
      }
      if (!current) throw revoked();
      if (op === "snapshot" || op === "renew") {
        current.lease = meshLease(state, now, guest);
        return { value: this.#snapshot(session, state, current, now, true), write: true };
      }
      if (op === "leave") {
        state.members = state.members.filter((p) => p !== current);
        delete guest.connection;
        state.version++;
        return { value: null, write: true };
      }
      if (op === "ice") {
        requireMesh(state, command);
        return { value: { opaque: session.digest, expires: guest.expires } };
      }
      return { value: signal(session, state, current, command, now, true), write: pruned || op === "post_offer" || op === "post_answer" };
    }, revoked);
  }
}
