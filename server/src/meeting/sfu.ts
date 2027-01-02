import { randomBytes, randomUUID } from "node:crypto";
import {
  MEETING_SFU_SIGNAL_PATH,
  MEETING_SFU_PUBLICATION_EPOCH,
  MEETING_SFU_PUBLICATION_NOTICE,
  type MeetingSfuCredentials,
  type MeetingSfuParticipant,
  type MeetingSfuRole,
  type MeetingSfuRoom,
  type RosterMeetingCommand,
  type RosterMeetingFocus,
  type RosterMeetingModeration,
} from "@surreal-ck/shared";
import { jwtVerify } from "jose";
import { AccessToken, RoomServiceClient, TrackSource, EgressStatus, type TrackInfo, type VideoGrant, type WebhookEvent } from "livekit-server-sdk";
import { HttpError } from "../http-error";
import type { TrackStartOutcome } from "./evidence-recording";
import type { PersistedSfuParticipant, PersistedSfuRoom, SfuStateStore } from "./sfu-persistence";
import type { TranscribeRouter } from "./transcribe-stream";
import { RoomTranscript } from "./transcription";
import { sendOpsAlert } from "../ops-alert/ops-alert";

const ROOM_PREFIX = "ck-meeting-";
const ROOM_SECONDS = 2 * 60 * 60;
export const SFU_ROOM_TTL_MS = ROOM_SECONDS * 1000;
const JOIN_TOKEN_SECONDS = 90;
const LEASE_MS = 2 * 60_000;
const TICK_MS = 5_000;
const WEBHOOK_GRACE_MS = 5 * 60_000;
const ROSTER_SUBJECT_PREFIX = "roster:";

export type RosterSfuEvent = {
  workspace: string;
  roomId: string;
  pass: string;
  kind: "joined" | "left" | "raised" | "allowed" | "withdrawn";
  at: number;
  connection?: string;
  actor?: string;
  key: string;
  generation?: number;
};
type RosterEventSink = (event: RosterSfuEvent) => Promise<void>;
type RosterRoomChange = (audience: "admin" | "all") => void;
type Presence = {
  roomId: string;
  workspace: string;
  pass: string;
  generation?: number;
  seen: Set<string>;
  active?: { sid: string; connection: string; at: number };
  retiredAt?: number;
};

export type SfuActor = { workspace: string; subject: string; name: string; expiresAt: number; workspaceAdmin?: boolean };
type Room = MeetingSfuRoom & {
  workspace: string;
  host: string;
  closing: boolean;
  managed: boolean;
  bridged?: boolean;
  adopted?: boolean;
  /** 名册会议的数据库会议标识：重启恢复时由名册服务按它重新接线存证与变更通知。 */
  meetingId?: string;
  /** 重启收养的房间在名册服务重新接线前标记，避免半接线状态被当作无录制。 */
  needsRewire?: boolean;
  recoveredAt?: number;
  onRosterChange?: RosterRoomChange;
  egressStatus?: Map<string, EgressStatus>;
  recording?: RoomRecording;
  recordingInterrupted?: boolean;
  recordingReadyUntil?: number;
  recordingProbe?: Promise<void>;
  recordingNotice?: Promise<unknown>;
  dailyStopping?: boolean;
  recordingWrites: Set<Promise<void>>;
  dailyRecording?: Awaited<ReturnType<DailyRecording>>;
  publishedTracks: Map<string, { at: number; payload: Parameters<RoomRecording["append"]>[3] }>;
  locked: boolean;
  focus: RosterMeetingFocus;
  /** bridged 房的控制者身份：建房时绑定创建者，重启收养后由数据库会议记录验证重建。仅内存，不落盘。 */
  controller?: string;
  /** 收养房的成员册已按快照证据重建：重建完成前准入一律 503 可重试。 */
  membershipRecovered?: boolean;
  /** 收养房的参与者授权证据（来自快照）：恢复即权威，但仅限独立房——名册/bridged 房以数据库与 v2 链为权威。 */
  membershipEvidence?: PersistedSfuParticipant[];
  nextHand: number;
  participants: Map<string, SfuParticipant>;
  bySubject: Map<string, SfuParticipant>;
  /** 主持人开启 AI 实时转写；文字只在内存里，房间关闭即清空。 */
  transcribing?: boolean;
  transcript?: RoomTranscript;
};
/** 主持人浏览器开转写音频流前换取的一次性票据；WebSocket 握手无法带 Authorization 头。 */
export type TranscriptStreamLease = { actor: SfuActor; roomId: string };
const TRANSCRIPT_TICKET_MS = 30_000;
type RecordingPayload = { subject: string; name: string; role: string; track?: string; source?: number } | { track: string };
export type RoomRecording = {
  ready?: () => Promise<void>;
  append: (id: string, kind: string, at: number, payload: RecordingPayload) => Promise<void>;
};
export type DailyRecording = (workspace: string, room: string, host: string, at: number, resume?: boolean) =>
  Promise<RoomRecording & { jobFailures?(): Promise<{ failed: boolean; notFound: string[] }>; close(at: number): Promise<void>; canStop(): Promise<boolean>; stop(): Promise<void>; resume(): void }>;
type PublishedTrackSink = (room: string, track: string, audio: boolean, at: number) => Promise<TrackStartOutcome>;
type ClosedRecording = { recording: RoomRecording; tracks: Set<string>; expiresAt: number };
type SfuParticipant = Omit<MeetingSfuParticipant, "publicationStop"> & {
  /** 独立房同一身份的停止发布状态；只有成功落盘的状态才可对主持人确认。 */
  publicationStop?: "pending" | "confirmed";
  publicationStopPersisted?: boolean;
  /** A new publication revision is persisted with each stop/allow. Old signed grants never regain authority. */
  publicationEpoch?: number;
  /** Durable allow is being written; the live role remains listener until it commits. */
  publicationAllowEpoch?: number;
  /** 当前运行期已得到真实上游确认，避免落盘故障期间重复控制同一身份。 */
  publicationStopUpstreamConfirmed?: boolean;
  leaseUntil: number;
  pendingRemoval: boolean;
  closeSignal?: () => void;
  pauseSignal?: () => void;
  externalSession?: string;
  raisedAt?: number;
  handOrder?: number;
  speaking?: boolean;
  entered?: boolean;
  recordingConsent?: boolean;
  /** 索引恢复标记：租约未重建、当前授权未核实——信令 503 可重试，重新取票后解除。 */
  recoveryLease?: boolean;
};

type Admin = Pick<RoomServiceClient, "createRoom" | "listRooms" | "deleteRoom" | "removeParticipant" | "updateParticipant">
  & Partial<Pick<RoomServiceClient, "listParticipants" | "updateRoomMetadata">>;
type Config = { privateUrl: string; signalUrl: string; key: string; secret: string; maxSeats: number };
export type SignalLease = { roomId: string; identity: string; publisher: boolean; microphoneOnly: boolean; screenOnly?: boolean; publicationEpoch?: number };

const denied = () => new HttpError(403, "meeting-sfu-denied", "没有权限进入或管理此大会");
const full = () => new HttpError(409, "meeting-sfu-capacity", "私有会议容量已满，请减少预计人数或稍后重试");
const unavailable = () => new HttpError(503, "meeting-sfu-unavailable", "私有会议服务暂不可用，请稍后重试");
const publicationStopUnconfirmed = () => new HttpError(503, "meeting-sfu-publication-stop-unconfirmed",
  "已禁止对方再次发言，但暂时无法确认声音已停止，请重试；如仍能听到，可将对方移出会议。");
// 原请求超时仍是 503；独立真实移除已确认时，可以如实显示停止结果。
const publicationStopConfirmedAfterFailure = () => new HttpError(503, "meeting-sfu-publication-stop-confirmed",
  "已停止对方发言。");
const publicationChanged = () => new HttpError(409, "meeting-sfu-publication-changed", "发言状态已改变，请刷新后再试。");
const publicationNotStopped = () => new HttpError(409, "meeting-sfu-publication-not-stopped", "请等停止发言确认后再允许发言。");

function nextPublicationEpoch(participant: SfuParticipant): number {
  const next = (participant.publicationEpoch ?? 0) + 1;
  if (!Number.isSafeInteger(next)) throw unavailable();
  return next;
}
const expired = () => new HttpError(401, "meeting-sfu-session-expired", "登录会话已过期");
const consentRequired = () => new HttpError(403, "meeting-recording-consent-required", "入场前必须确认会议存证录制告知");
export const rosterRoomLocked = () => new HttpError(423, "meeting-roster-locked", "会议已锁定，暂不接受新入场");

function canHost(room: Room, actor: SfuActor): boolean {
  if (room.managed) return actor.workspaceAdmin === true && !actor.subject.startsWith(ROSTER_SUBJECT_PREFIX);
  // bridged 房的控制身份绑定到具体房间：精确匹配建房时记录或经数据库会议记录
  // 验证后缓存的控制者身份——不按前缀判，A 房的控制面身份在 B 房无效。
  if (room.bridged) return room.controller !== undefined && actor.subject === room.controller;
  // 独立房的 host 权威来自持久化的建房者身份（room.host 本身是落盘证据），
  // 成员册证据灭失时控制面仍可恢复治理（重邀成员）；成员册内的 host 角色为补充路径。
  if (room.bySubject.get(actor.subject)?.role === "host") return true;
  return room.host === actor.subject;
}

function permissions(role: MeetingSfuRole) {
  return {
    canSubscribe: true,
    canPublish: role !== "listener",
    canPublishData: false,
    canUpdateOwnMetadata: false,
    ...(role === "listener" ? {} : role === "cohost" ? { canPublishSources: [TrackSource.SCREEN_SHARE] } : { canPublishSources: [
      TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO,
    ] }),
  };
}

function participantView({ id, memberSubject, name, role, revoked, publicationStop, publicationStopPersisted, publicationEpoch }: SfuParticipant): MeetingSfuParticipant {
  return { id, memberSubject, name, role, revoked,
    ...(publicationStop && !revoked ? { publicationStop: publicationStopPersisted ? publicationStop : "unpersisted" } : {}),
    ...(publicationEpoch !== undefined ? { publicationEpoch } : {}),
  };
}

function roomView({ id, seats, expiresAt, topology }: Room): MeetingSfuRoom {
  return { id, seats, expiresAt, topology };
}

export function isSfuRoomId(id: string): boolean {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id);
}

export type ControllerVerifier = (workspace: string, roomId: string, subject: string) => Promise<boolean>;

export class PrivateMeetingSfu {
  private readonly recoveringSignals = new Map<SfuParticipant, () => void>();
  private readonly rooms = new Map<string, Room>();
  /** 上游确认存活但本地无内存态的房间：快照缺失、收养失败或已过期。
   * 准入对它们一律 503 可重试——永不误答 403、永不按散房封存；
   * 只有上游明确确认房间不存在（listRooms 成功且不含）才移出并补封存。 */
  private readonly unknownAlive = new Map<string, PersistedSfuRoom | undefined>();
  private controllerVerifier?: ControllerVerifier;
  private readonly closedRecordings = new Map<string, ClosedRecording>();
  private readonly rosterPresence = new Map<string, Presence>();
  private readonly rosterEvents = new Map<string, RosterSfuEvent[]>();
  private readonly rosterDeliveries = new Map<string, Promise<void>>();
  private rosterSink?: RosterEventSink;
  private router?: TranscribeRouter;
  private readonly transcriptTickets = new Map<string, TranscriptStreamLease & { until: number }>();
  private readonly admin: Admin;
  private readonly verifyKey: Uint8Array;
  private queue: Promise<unknown> = Promise.resolve();
  private ready = false;
  private sweeping = false;
  private reconcilingDaily = false;
  private lastDailyRoom?: string;
  private ticker?: ReturnType<typeof setInterval>;
  readonly signalUrl: string;

  constructor(
    private readonly config: Config,
    admin?: Admin,
    private readonly now = Date.now,
    private readonly recordTrack?: PublishedTrackSink,
    private readonly startDaily?: DailyRecording,
    private readonly readyForPromotion?: () => Promise<void>,
    private readonly persistence?: SfuStateStore,
  ) {
    this.signalUrl = new URL(MEETING_SFU_SIGNAL_PATH, config.signalUrl).toString();
    this.admin = admin ?? new RoomServiceClient(config.privateUrl, config.key, config.secret, { requestTimeout: 3 });
    this.verifyKey = new TextEncoder().encode(config.secret);
    // 启动即恢复：发布重启后重连的信令与媒体 API 依赖收养完成的内存态；
    // 恢复未就绪前准入返回 503（客户端退避重试），绝不误答 403。
    void this.ensureInitialize().catch(() => undefined);
  }

  private snapshot(): void {
    if (!this.persistence) return;
    const rooms: PersistedSfuRoom[] = [...this.rooms.values()].filter((room) => !room.closing).map((room) => ({
      id: room.id,
      workspace: room.workspace,
      host: room.host,
      seats: room.seats,
      expiresAt: room.expiresAt,
      managed: room.managed,
      ...(room.bridged ? { bridged: true } : {}),
      ...(room.meetingId ? { meetingId: room.meetingId } : {}),
      locked: room.locked,
      focus: room.focus,
      nextHand: room.nextHand,
      ...(room.transcribing ? { transcribing: true } : {}),
      ...(room.transcribing && room.transcript ? { transcriptSeq: room.transcript.latest } : {}),
      ...(room.recording ? { recording: true } : {}),
      ...(room.recordingInterrupted ? { recordingInterrupted: true } : {}),
      ...(room.dailyRecording && !room.recording ? { recordingStopped: true } : {}),
      // An adopted independent room has a lazy membership index. A serial
      // maintenance tick before its first read must not erase durable stop
      // evidence (or the rest of that same membership index) with an empty map.
      participants: room.adopted && !room.managed && !room.bridged && !room.membershipRecovered &&
        room.membershipEvidence?.some((member) => member.publicationStop !== undefined || member.publicationEpoch !== undefined)
        ? room.membershipEvidence
        : [...room.participants.values()].filter((m) => !m.externalSession).map((m) => ({
          id: m.id, subject: m.memberSubject, name: m.name, role: m.publicationAllowEpoch === undefined ? m.role : "speaker", revoked: m.revoked, leaseUntil: m.leaseUntil,
          ...(m.recordingConsent ? { recordingConsent: true } : {}),
          ...(m.publicationStop && m.publicationAllowEpoch === undefined ? { publicationStop: m.publicationStop } : {}),
          ...(m.publicationEpoch !== undefined || m.publicationAllowEpoch !== undefined
            ? { publicationEpoch: m.publicationAllowEpoch ?? m.publicationEpoch } : {}),
        })),
    }));
    const presence = [...this.rosterPresence.entries()].filter(([, p]) => p.retiredAt === undefined).map(([identity, p]) => ({
      identity,
      roomId: p.roomId,
      workspace: p.workspace,
      pass: p.pass,
      ...(p.generation !== undefined ? { generation: p.generation } : {}),
      seen: [...p.seen],
      ...(p.active ? { active: p.active } : {}),
    }));
    // 去重由存储层按「已落盘内容」判断：写失败不算写过，相同内容下次仍会写。
    this.persistence.schedule(JSON.stringify({ version: 1, rooms, presence }));
  }

  setRosterEventSink(sink: RosterEventSink): void {
    this.rosterSink = sink;
  }

  /** 注册 bridged 房控制身份的数据库验证链（由 v2 控制面接线）。 */
  setControllerVerifier(verifier: ControllerVerifier): void {
    this.controllerVerifier = verifier;
  }

  /**
   * bridged 房的控制身份延迟绑定：建房时绑定创建者；重启收养后首次控制调用时
   * 经数据库会议记录验证——验过才缓存进内存，此后按精确匹配。验证不了不绑定，
   * 调用方自然 denied/503，绝不按前缀放行。
   */
  private async bindController(actor: SfuActor, roomId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room?.bridged || room.controller !== undefined || !this.controllerVerifier) return;
    const verified = await this.controllerVerifier(room.workspace, roomId, actor.subject).catch(() => false);
    if (verified && this.rooms.get(roomId) === room) room.controller = actor.subject;
  }

  setTranscribeRouter(router: TranscribeRouter | undefined): void {
    this.router = router;
  }

  get transcribeRouter(): TranscribeRouter | undefined {
    return this.router;
  }

  get transcriptionAvailable(): boolean {
    return Boolean(this.router?.providers.length);
  }

  async flushRosterEvents(roomId: string, timeout = 2000): Promise<boolean> {
    const delivery = this.rosterDeliveries.get(roomId);
    if (!delivery) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([delivery.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeout); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private emitRoster(
    { workspace, roomId, pass, generation }: Presence, kind: RosterSfuEvent["kind"], at: number,
    connection?: string, actor?: string,
  ): void {
    if (!this.rosterSink) return;
    const key = connection && (kind === "joined" || kind === "left")
      ? `${roomId}:${connection}:${kind}`
      : `${roomId}:${randomUUID()}:${kind}`;
    const event = { workspace, roomId, pass, kind, at, connection, actor, key, ...(generation !== undefined ? { generation } : {}) };
    const pending = this.rosterEvents.get(roomId);
    if (pending) {
      pending.push(event);
    } else {
      const queue = [event];
      this.rosterEvents.set(roomId, queue);
      this.rosterDeliveries.set(roomId, Promise.resolve().then(() => this.deliverRoster(roomId, queue)));
    }
  }

  private async deliverRoster(roomId: string, pending: RosterSfuEvent[]): Promise<void> {
    let retryMs = 250;
    while (pending.length) {
      try {
        await this.rosterSink!(pending[0]!);
        pending.shift();
        retryMs = 250;
      } catch {
        console.error("[meeting-sfu] 名册遥测写入失败，将重试", { roomId, pending: pending.length, retryMs });
        await new Promise<void>((resolve) => { setTimeout(resolve, retryMs).unref(); });
        retryMs = Math.min(retryMs * 2, 30_000);
      }
    }
    this.rosterEvents.delete(roomId);
    this.rosterDeliveries.delete(roomId);
  }

  private leaveRoster(presence: Presence, at: number): void {
    const active = presence.active;
    if (!active) return;
    presence.active = undefined;
    this.emitRoster(presence, "left", Math.max(at, active.at), active.connection);
  }

  private retireRoster(identity: string, at: number): void {
    const presence = this.rosterPresence.get(identity);
    if (!presence || presence.retiredAt !== undefined) return;
    presence.retiredAt = at;
    this.leaveRoster(presence, at);
  }

  observeLiveKitPresence(event: WebhookEvent): string | undefined {
    if (event.event !== "participant_joined" && event.event !== "participant_left") return;
    const { participant, room } = event;
    if (!participant?.identity || !participant.sid || !room?.name) return;
    const presence = this.rosterPresence.get(participant.identity);
    const at = Number(event.createdAt) * 1000;
    if (!presence || room.name !== ROOM_PREFIX + presence.roomId || !Number.isSafeInteger(at) || at <= 0) return;

    if (event.event === "participant_left") {
      if (presence.active?.sid === participant.sid) this.leaveRoster(presence, at);
      else if (!presence.seen.has(participant.sid)) {
        console.warn("[meeting-sfu] 收到缺少加入事件的名册离场", { roomId: presence.roomId });
      }
      return presence.roomId;
    }
    if (presence.seen.has(participant.sid) || (presence.retiredAt !== undefined && at > presence.retiredAt)) return presence.roomId;
    presence.seen.add(participant.sid);
    this.leaveRoster(presence, at);
    const connection = randomUUID();
    presence.active = { sid: participant.sid, connection, at };
    this.emitRoster(presence, "joined", at, connection);
    if (presence.retiredAt !== undefined) this.leaveRoster(presence, presence.retiredAt);
    return presence.roomId;
  }

  observeRosterRoom(event: WebhookEvent): void {
    const name = event.room?.name || event.egressInfo?.roomName;
    if (!name?.startsWith(ROOM_PREFIX)) return;
    const room = this.rooms.get(name.slice(ROOM_PREFIX.length));
    if (!room?.onRosterChange || room.closing) return;
    switch (event.event) {
      case "room_finished":
        // 释放失效的媒体房间，由主持人决定是否重新开启媒体。
        room.closing = true;
        room.onRosterChange("all");
        break;
      case "room_started":
        room.onRosterChange("all");
        break;
      case "egress_started":
      case "egress_updated":
      case "egress_ended":
        if (event.egressInfo?.egressId) {
          const { egressId, status } = event.egressInfo;
          const statuses = room.egressStatus ??= new Map();
          if (statuses.get(egressId) !== status) {
            statuses.set(egressId, status);
            room.onRosterChange("all");
          }
        }
        break;
      case "participant_joined":
      case "participant_left":
        room.onRosterChange("admin");
        break;
    }
  }

  observeRecording(event: WebhookEvent) {
    const name = event.room?.name || event.egressInfo?.roomName;
    if (!name?.startsWith(ROOM_PREFIX)) return;
    const id = name.slice(ROOM_PREFIX.length);
    const room = this.rooms.get(id);
    const status = event.egressInfo?.status;
    if (room?.recording && (event.event === "room_finished" || (event.event.startsWith("egress_") && status !== undefined &&
      [EgressStatus.EGRESS_FAILED, EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_LIMIT_REACHED].includes(status)))) {
      return this.interruptRecording(room);
    }
    if (!room?.recording) {
      const closed = this.closedRecordings.get(id);
      const track = event.track?.sid;
      if (event.event !== "track_unpublished" || !track || !closed?.tracks.has(track) || closed.expiresAt <= this.now()) return;
      return this.recordUnpublished(closed.recording, event, track);
    }
    const record = async () => {
      try { await this.recordEvent(room, event); }
      catch (error) { await this.interruptRecording(room); throw error; }
    };
    if (!room.managed) return this.serial(record);
    const write = record().finally(() => { room.recordingWrites.delete(write); });
    room.recordingWrites.add(write);
    return write;
  }

  private publishRecording(room: Room): Promise<unknown> {
    if (!this.admin.updateRoomMetadata) return Promise.reject(unavailable());
    const state = room.recordingInterrupted ? "interrupted" : room.recording ? "active" : "stopped";
    // 同房按状态顺序写，避免较慢的中断通知覆盖随后成功的停止通知。
    const publish = () => this.upstream(() => this.admin.updateRoomMetadata!(ROOM_PREFIX + room.id, JSON.stringify({ recording: state })));
    return room.recordingNotice = (room.recordingNotice ?? Promise.resolve()).then(publish, publish);
  }

  private async interruptRecording(room: Room) {
    if (!room.recording) return;
    room.recordingInterrupted = true;
    this.snapshot();
    room.onRosterChange?.("all");
    // 即便媒体控制面本身不可达，登录态 HTTP 状态仍反映中断。
    await this.publishRecording(room).catch(() => undefined);
  }

  private async recordEvent(room: Room, event: WebhookEvent) {
    const participant = event.participant;
    if (!room.recording || !participant) return;
    if (event.event === "track_unpublished" && event.track?.sid) {
      await this.recordUnpublished(room.recording, event, event.track.sid);
      return;
    }
    const person = room.participants.get(participant.identity);
    if (!person) return;
    const at = Number(event.createdAt) * 1000;
    if (!Number.isSafeInteger(at) || at <= 0) throw unavailable();
    if (event.event === "track_published" && event.track) {
      if (!room.closing) await this.recordPublished(room, person, event.track, at);
    } else if (!person.externalSession && (event.event === "participant_joined" || event.event === "participant_left")) {
      if (room.managed && event.event === "participant_joined") person.entered = true;
      await room.recording.append(`${participant.sid}:${event.event}`, event.event, at,
        { subject: person.memberSubject, name: person.name, role: person.role });
    }
  }

  private async recordUnpublished(recording: RoomRecording, event: WebhookEvent, track: string) {
    const at = Number(event.createdAt) * 1000;
    if (!Number.isSafeInteger(at) || at <= 0 || !event.participant?.sid) throw unavailable();
    await recording.append(`${track}:unpublished`, "track-unpublished", at, { track });
  }

  private async recordPublished(room: Room, person: SfuParticipant, track: TrackInfo, at: number) {
    const recording = room.recording;
    if (!this.recordTrack || !recording) throw unavailable();
    const prior = room.publishedTracks.get(track.sid);
    const payload = prior?.payload ??
      { subject: person.memberSubject, name: person.name, role: person.role, track: track.sid, source: track.source };
    if (prior) at = prior.at;
    else room.publishedTracks.set(track.sid, { at, payload });
    await recording.append(`${track.sid}:published`, "track-published", at, payload);
    const outcome = await this.recordTrack(ROOM_PREFIX + room.id, track.sid, track.type === 0, at).catch(async (error: unknown) => {
      await recording.append(`${track.sid}:egress-start-failed`, "track-egress-start-failed", at, { track: track.sid });
      throw error;
    });
    if (outcome === "track-not-found") {
      await recording.append(`${track.sid}:egress-not-found`, "track-egress-not-found", at, { track: track.sid });
    }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    // 变更在队列内完成后立即写穿（去抖落盘）：操作 promise 兑现时快照已排期，
    // 崩溃/重启后按快照收养；失败路径同样持久化部分变更。
    const next = this.queue.then(async () => {
      try {
        return await operation();
      } finally {
        this.snapshot();
        // 快照落盘完成后操作才算完结：撤权/踢人等安全敏感变更先于响应持久，
        // 进程崩溃窗口内不会复活已失效的授权。落盘失败绝不静默：告警外发，
        // 该变更在重启后可能丢失的事实必须可见。
        await this.persistence?.flush().catch((error: unknown) => {
          console.error("[meeting-sfu] 控制面快照落盘失败：本次变更重启后可能丢失", {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          void sendOpsAlert({
            key: "meeting-sfu-snapshot-write",
            severity: "critical",
            title: "会议控制面快照落盘失败",
            detail: { errorName: error instanceof Error ? error.name : typeof error },
          }).catch(() => undefined);
        });
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private initializing?: Promise<void>;

  private ensureInitialize(): Promise<void> {
    if (this.ready) return Promise.resolve();
    this.initializing ??= this.recover().then(() => {
      this.ready = true;
      this.initializing = undefined;
      this.ticker = setInterval(() => {
        void this.reconcileDailyJobs();
        if (this.sweeping) return;
        this.sweeping = true;
        void this.serial(() => this.sweep())
          .catch(() => undefined).finally(() => { this.sweeping = false; });
      }, TICK_MS);
      this.ticker.unref();
    }).catch((error: unknown) => {
      this.initializing = undefined;
      console.error("[meeting-sfu] 控制面恢复失败，下个请求触发重试", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      throw error;
    });
    return this.initializing;
  }

  /** 恢复完成后再服务信令/准入：重连期间的 403 必须是真实终态，不是恢复竞态。 */
  whenReady(): Promise<void> {
    return this.ensureInitialize();
  }

  /**
   * 重启恢复：收养上游仍存活的房间重建内存态，而不是全部销毁——
   * 房间以 departureTimeout 2h 创建，专为穿越发布重启的重连设计。
   * 不删除任何上游房间：状态未知时删除不可逆，空房由 emptyTimeout 自然回收。
   */
  private async recover(): Promise<void> {
    const upstreamRooms = (await this.upstream(() => this.admin.listRooms())).filter((room) => room.name.startsWith(ROOM_PREFIX));
    const upstreamNames = new Set(upstreamRooms.map((room) => room.name));
    const loaded = await this.persistence?.load().catch(() => undefined);
    const snapshot = loaded?.kind === "ok" ? loaded.snapshot : undefined;
    const now = this.now();
    if (snapshot) {
      for (const record of snapshot.rooms) {
        const alive = upstreamNames.has(ROOM_PREFIX + record.id);
        if (alive && record.expiresAt > now) {
          await this.adoptRoom(record).catch((error) => {
            // LiveKit 已确认活房但收养失败是未知，不是散房：不得封存、不得关录制，
            // 房间留在内存外——准入经 access() 一律 503 可重试而非误答 403。
            console.error("[meeting-sfu] 收养活房失败，状态未知：不封存不关录制，准入拒绝", {
              roomId: record.id, errorName: error instanceof Error ? error.name : typeof error,
            });
          });
        }
        if (alive && !this.rooms.has(record.id)) {
          // 活房未能收养（含已过期但仍存活）：未知，只等上游明确死亡再判。
          this.unknownAlive.set(record.id, record);
        }
        if (!alive && record.recording && !record.recordingStopped) {
          // 上游明确确认房间不存在：此前录制从未封口，补做封存入队。
          await this.sealOrphanedRecording(record).catch(() => {
            console.error("[meeting-sfu] 孤儿录制封存入队失败", { roomId: record.id });
          });
        }
      }
      const presences = (snapshot as { presence?: { identity: string; roomId: string; workspace: string; pass: string; generation?: number; seen: string[]; active?: { sid: string; connection: string; at: number } }[] }).presence ?? [];
      for (const record of presences) {
        if (!this.rooms.has(record.roomId)) continue;
        // active 按原样恢复：重进的新 sid 触发 joined 前会先为旧会话补 left，
        // 不再回来的参与者由租约到期清扫补 left；迟到红发的旧 left 被 seen 吸收。
        this.rosterPresence.set(record.identity, {
          roomId: record.roomId,
          workspace: record.workspace,
          pass: record.pass,
          generation: record.generation,
          seen: new Set(record.seen),
          ...(record.active ? { active: record.active } : {}),
        });
      }
    }
    // 快照缺失但上游存活的房间同样是未知：准入 503 可重试，永不误答 403、永不封存。
    for (const upstreamRoom of upstreamRooms) {
      const id = upstreamRoom.name.slice(ROOM_PREFIX.length);
      if (!this.rooms.has(id) && !this.unknownAlive.has(id)) this.unknownAlive.set(id, undefined);
    }
    // 恢复方绝不删除上游房间：快照缺失/损坏/不可读都是「未知」，
    // 而即使快照健康，空房也由 emptyTimeout 2h 自然回收——主动删除没有任何收益，
    // 误杀存活会议的代价不可逆。
    await this.persistence?.flush().catch((error: unknown) => {
      console.error("[meeting-sfu] 恢复收尾快照落盘失败", { errorName: error instanceof Error ? error.name : typeof error });
    });
  }

  private async adoptRoom(record: PersistedSfuRoom): Promise<void> {
    const now = this.now();
    const room: Room = {
      id: record.id,
      seats: record.seats,
      topology: "sfu",
      workspace: record.workspace,
      host: record.host,
      expiresAt: record.expiresAt,
      closing: false,
      managed: record.managed,
      bridged: record.bridged,
      ...(record.meetingId ? { meetingId: record.meetingId } : {}),
      locked: record.locked,
      focus: record.focus,
      nextHand: record.nextHand,
      adopted: true,
      participants: new Map(),
      bySubject: new Map(),
      membershipEvidence: record.participants ?? [],
      recordingWrites: new Set(),
      publishedTracks: new Map(),
      transcribing: record.transcribing,
      recordingInterrupted: record.recordingInterrupted,
      needsRewire: record.managed || undefined,
      recoveredAt: now,
    };
    if (record.transcribing && record.transcriptSeq) {
      room.transcript = new RoomTranscript();
      room.transcript.seedSeq(record.transcriptSeq);
    }
    if (!record.managed && record.recording && !record.recordingStopped && this.startDaily) {
      room.recording = room.dailyRecording = await this.startDaily(record.workspace, record.id, record.host, this.now(), true);
    }
    // 参与者不落盘也不复活：授权真相在数据库与 LiveKit。重进按权威实时判定——
    // 私有会经 v2 media_credentials 链（members/guests 在库）invite 重建、名册会经
    // roster.ts pass 校验后 rosterCredentials 重建、主持人凭库内身份经 canHost 重建；
    // 判不了的上游环节自然 503 可重试。内存项只承载本次连续运行期的即时态。
    this.rooms.set(room.id, room);
  }

  private membershipRecovery = new Map<string, Promise<boolean>>();

  /**
   * 收养独立房成员册重建：快照只作索引，不作授权终据。
   * 索引回答「重启前谁曾在场、谁已被撤权、谁已授录制同意」，
   * 但租约绝不随快照恢复——恢复成员一律 leaseUntil=0 + recoveryLease，
   * 信令对其答 503 可重试（绝不误答 403 终结重连），必须经实时核验工作区权限的
   * credentials 重新取票链复权；无法核实当前授权即 503。
   * 撤权是单向闸：索引中 revoked 的成员不重建（缺席即终态），且撤权写盘原子化——
   * 落盘失败整笔回滚、请求失败，绝无「踢人返回成功，重启又按旧快照放回来」。
   */
  private async recoverMembership(room: Room, evidence: PersistedSfuParticipant[] = []): Promise<boolean> {
    const pending = this.membershipRecovery.get(room.id);
    if (pending) return pending;
    const task = (async () => {
      // 证据即权威：成员资格/角色/租约/录制同意全部来自服务端落盘快照，
      // 上游在场只是活性事实，绝不背书授权。缺证据不补权，撤权证据单向闸。
      for (const claim of evidence) {
        if (claim.revoked || room.participants.has(claim.id)) continue;
        // 索引不背书租约：恢复成员一律死租约+recoveryLease，须凭实时核验链重新取票复权。
        const participant: SfuParticipant = {
          id: claim.id, memberSubject: claim.subject, name: claim.name || "参会人",
          role: claim.role as MeetingSfuRole,
          revoked: false, leaseUntil: 0, pendingRemoval: claim.publicationStop === "pending", recoveryLease: true,
          ...(claim.publicationStop ? { publicationStop: claim.publicationStop, publicationStopPersisted: true } : {}),
          ...(claim.publicationEpoch !== undefined ? { publicationEpoch: claim.publicationEpoch } : {}),
          ...(room.recording && claim.recordingConsent ? { recordingConsent: true } : {}),
        };
        room.participants.set(participant.id, participant);
        if (claim.subject) room.bySubject.set(claim.subject, participant);
      }
      room.membershipRecovered = true;
      return true;
    })();
    this.membershipRecovery.set(room.id, task);
    try {
      return await task;
    } finally {
      if (this.membershipRecovery.get(room.id) === task) this.membershipRecovery.delete(room.id);
    }
  }

  /** 收养独立房成员册未重建前，准入一律 503 可重试并在后台触发重建；绝不误答 403 终结重连。
   * 仅限独立房：名册/bridged 房以数据库与 v2 链为权威，上游在场不足以背书成员资格。 */
  private membershipPending(room: Room): boolean {
    if (room.adopted !== true || room.managed || room.bridged || room.membershipRecovered === true) return false;
    void this.recoverMembership(room, room.membershipEvidence ?? []).catch(() => undefined);
    return true;
  }

  /** 上游已散的录制房：重建录制句柄立刻走关闭路径，把未封口的录制送入封存队列。 */
  private async sealOrphanedRecording(record: PersistedSfuRoom): Promise<void> {
    if (record.managed || !this.startDaily) return;
    const handle = await this.startDaily(record.workspace, record.id, record.host, this.now(), true);
    await handle.close(this.now());
    await handle.stop().catch(() => undefined);
    handle.resume();
  }

  /** 进行中的会议数（发布闸用）：含收养未重接线的，关闭中的不计。 */
  get activeRoomCount(): number {
    return [...this.rooms.values()].filter((room) => !room.closing && room.expiresAt > this.now()).length;
  }

  /** 名册服务重启后重新接线：返回收养的管理房（workspace/meetingId/roomId）。 */
  adoptedManagedRooms(): { workspace: string; roomId: string; meetingId: string }[] {
    return [...this.rooms.values()]
      .filter((room) => room.managed && room.needsRewire && room.meetingId && !room.closing)
      .map((room) => ({ workspace: room.workspace, roomId: room.id, meetingId: room.meetingId! }));
  }

  /** 名册服务按会议重新接上存证与变更通知；录制状态以快照为准恢复。 */
  attachRoster(workspace: string, roomId: string, recording: RoomRecording | undefined, onChange: RosterRoomChange): boolean {
    const room = this.rooms.get(roomId);
    if (!room?.managed || room.workspace !== workspace || room.closing) return false;
    room.onRosterChange = onChange;
    if (recording) room.recording = recording;
    room.needsRewire = undefined;
    this.snapshot();
    return true;
  }

  private async upstream<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw unavailable();
    }
  }

  private async ignoreNotFound(operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "not_found") throw error;
    }
  }

  private async deleteRoom(name: string): Promise<void> {
    await this.ignoreNotFound(() => this.admin.deleteRoom(name));
  }

  private async dropParticipant(room: Room, participant: SfuParticipant): Promise<void> {
    participant.pendingRemoval = true;
    // 先停止双向转发，但保留上游连接直到驱逐结束，避免断线清理与 RemoveParticipant 竞争。
    const close = participant.closeSignal;
    participant.pauseSignal?.();
    try {
      await this.ignoreNotFound(() => this.admin.removeParticipant(ROOM_PREFIX + room.id, participant.id));
      participant.pendingRemoval = false;
    } finally {
      close?.();
    }
  }

  private async closeRoom(room: Room): Promise<void> {
    if (!room.closing) room.onRosterChange?.("all");
    room.closing = true;
    for (const participant of room.participants.values()) participant.closeSignal?.();
    const daily = room.recording && room.dailyRecording;
    await daily?.close(this.now());
    if (daily) this.closeRecording(room);
    try { await this.deleteRoom(ROOM_PREFIX + room.id); }
    finally { daily?.resume(); }
    while (room.recordingWrites.size) await Promise.allSettled(room.recordingWrites);
    this.closeRecording(room);
    const at = this.now();
    for (const participant of room.participants.values()) this.retireRoster(participant.id, at);
    this.rooms.delete(room.id);
    if (this.persistence) {
      this.snapshot();
    }
  }

  private closeRecording(room: Room): void {
    if (room.recording && room.publishedTracks.size) {
      // LiveKit 可能在散会后才送达发布回调后排队的取消发布通知。
      this.closedRecordings.set(room.id, { recording: room.recording, tracks: new Set(room.publishedTracks.keys()),
        expiresAt: this.now() + WEBHOOK_GRACE_MS });
    }
    room.recording = undefined;
  }

  /** 每个 5 秒维护节拍最多一个房间，在途最多一个；与客户端人数无关，不占准入/会控队列。 */
  async reconcileDailyJobs() {
    if (this.reconcilingDaily) return;
    const candidates = [...this.rooms.values()].filter((r) => !r.managed && !r.closing && !r.dailyStopping &&
      !r.recordingInterrupted && r.recording && r.recording === r.dailyRecording && r.dailyRecording.jobFailures && r.publishedTracks.size);
    if (!candidates.length) return;
    const room = candidates[(candidates.findIndex((r) => r.id === this.lastDailyRoom) + 1) % candidates.length];
    const daily = room.dailyRecording!;
    this.lastDailyRoom = room.id;
    this.reconcilingDaily = true;
    try {
      const { failed, notFound } = await daily.jobFailures!();
      let missingLiveTrack = false;
      if (!failed && notFound.length && this.admin.listParticipants) {
        const current = await this.admin.listParticipants(ROOM_PREFIX + room.id);
        const missing = new Set(notFound.filter((track) => {
          const at = room.publishedTracks.get(track)?.at;
          return at !== undefined && this.now() - at > TICK_MS;
        }));
        missingLiveTrack = current.some((person) => person.tracks.some((track) => missing.has(track.sid)));
      }
      if ((failed || missingLiveTrack) && this.rooms.get(room.id) === room && !room.closing && !room.dailyStopping &&
        !room.recordingInterrupted && room.recording === daily) await this.interruptRecording(room);
    } catch {
      // 读取作业失败不等于作业终态；实际 API 各有超时，下一个轮次重试。
    } finally { this.reconcilingDaily = false; }
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    if (this.unknownAlive.size) await this.revalidateUnknown();
    for (const [identity, presence] of this.rosterPresence) {
      if (presence.retiredAt !== undefined && presence.retiredAt + WEBHOOK_GRACE_MS <= now) this.rosterPresence.delete(identity);
    }
    for (const [id, { expiresAt }] of this.closedRecordings) {
      if (expiresAt <= now) this.closedRecordings.delete(id);
    }
    await Promise.all([...this.rooms.values()].map(async (room) => {
      if (room.closing || room.expiresAt <= now) {
        await this.closeRoom(room).catch(() => undefined);
        return;
      }
      await Promise.all([...room.participants.values()].map(async (participant) => {
        if (participant.pendingRemoval || (participant.leaseUntil !== 0 && participant.leaseUntil <= now)) {
          const publicationPending = participant.publicationStop === "pending" && !participant.revoked && !participant.externalSession;
          // During rolling release the readonly bridge can retain a stale pending
          // snapshot while the primary has confirmed and admitted a listener.
          // Only the durable writer may reconcile this new control state.
          if (publicationPending && this.persistence?.isReadonly) return;
          participant.leaseUntil = 0;
          const removal = publicationPending
            ? this.finishPublicationStop(room, participant, true)
            : participant.externalSession ? this.removeRoster(room, participant) : this.dropParticipant(room, participant);
          await removal.catch(() => undefined);
        }
      }));
    }));
  }

  /** 上游复查未知活房：明确死亡才移出（有快照录制记录的补封存），仍存活保持 503 拒绝。
   * 查询失败与「上游无房」必须区分：失败一律保守不移出。 */
  private async revalidateUnknown(): Promise<void> {
    let names: Set<string>;
    try {
      names = new Set((await this.admin.listRooms()).filter((room) => room.name.startsWith(ROOM_PREFIX)).map((room) => room.name));
    } catch {
      return;
    }
    for (const [id, record] of [...this.unknownAlive]) {
      if (this.rooms.has(id)) { this.unknownAlive.delete(id); continue; }
      if (names.has(ROOM_PREFIX + id)) continue;
      this.unknownAlive.delete(id);
      if (record?.recording && !record.recordingStopped) {
        await this.sealOrphanedRecording(record).catch(() => {
          console.error("[meeting-sfu] 未知房确认死亡后封存入队失败", { roomId: id });
        });
      }
    }
  }

  get maxSeats(): number { return this.config.maxSeats; }

  /** 桥接只读副本：撤权/结束等入口须在首个副作用前据此拒绝。 */
  get isReadonly(): boolean { return this.persistence?.isReadonly === true; }

  /**
   * 桥接进程（发布切换期只读副本）拒绝一切控制面变更：踢人、撤权、结束、录制启停、
   * 建房与邀请一律 503 让前端退避重试——确认了就丢的状态绝不确认。信令与续租可服务。
   */
  private assertMutable(): void {
    if (this.persistence?.isReadonly) throw new HttpError(503, "meeting-sfu-readonly", "服务正在发布切换，请稍后重试");
  }

  create(actor: SfuActor, seats: number) {
    this.assertMutable();
    return this.createRoom(actor, seats, false);
  }

  /** 控制身份不占媒体席、不领媒体票。成员与匿名访客都按 V2 在场代际映射单独的媒体身份。 */
  async createPromoted(actor: SfuActor, seats: number) {
    this.assertMutable();
    if (!this.startDaily || !this.recordTrack || !this.admin.listParticipants || !this.admin.updateRoomMetadata) throw unavailable();
    if (this.readyForPromotion) await this.upstream(this.readyForPromotion);
    return this.createRoom(actor, seats, false, actor.expiresAt, undefined, undefined, true);
  }

  releasePromoted(actor: SfuActor, roomId: string, identity: string) {
    this.assertMutable();
    return this.serial(async () => {
      await this.bindController(actor, roomId);
      const room = this.access(actor, roomId, true), person = room.participants.get(identity);
      if (!room.bridged || !person || person.role === "host") throw denied();
      person.revoked = true; person.leaseUntil = 0;
      await this.dropParticipant(room, person);
      room.bySubject.delete(person.memberSubject); room.participants.delete(person.id);
      this.snapshot();
    });
  }

  startRoster(actor: SfuActor, seats: number, endsAt?: number, recording?: RoomRecording, onChange?: RosterRoomChange, meetingId?: string) {
    this.assertMutable();
    if (recording && !this.recordTrack) throw unavailable();
    return this.createRoom(actor, seats, true, endsAt, recording, onChange, false, meetingId);
  }

  private createRoom(actor: SfuActor, seats: number, managed: boolean, endsAt = Infinity, recording?: RoomRecording,
    onRosterChange?: RosterRoomChange, bridged = false, meetingId?: string) {
    return this.serial(async () => {
      await this.ensureInitialize();
      if (Math.min(actor.expiresAt, endsAt) <= this.now()) throw expired();
      if (!Number.isInteger(seats) || seats < 1 || seats > this.config.maxSeats) throw full();
      const reserved = [...this.rooms.values()].reduce((sum, room) => sum + room.seats, 0);
      if (seats + reserved > this.config.maxSeats) throw full();
      const id = randomUUID();
      const room: Room = {
        id, seats, topology: "sfu", workspace: actor.workspace, host: actor.subject,
        expiresAt: Math.min(endsAt, this.now() + SFU_ROOM_TTL_MS), closing: false, managed, bridged, onRosterChange, locked: false, focus: "auto",
        ...(meetingId ? { meetingId } : {}),
        // bridged 房创建者即控制面：建房时绑定精确身份，此后控制操作按房间逐一对上。
        ...(bridged ? { controller: actor.subject } : {}),
        nextHand: 0, participants: new Map(), bySubject: new Map(), recording, recordingWrites: new Set(), publishedTracks: new Map(),
      };
      if (!bridged) this.addParticipant(room, actor.subject, actor.name, "host");
      // 先保留容量；若上游创建请求超时，后台删除可能已创建的房间后才释放。
      this.rooms.set(id, room);
      try {
        await this.upstream(() => this.admin.createRoom({
          name: ROOM_PREFIX + id, maxParticipants: seats,
          emptyTimeout: ROOM_SECONDS, departureTimeout: ROOM_SECONDS,
        }));
      } catch (error) {
        room.closing = true;
        throw error;
      }
      return roomView(room);
    });
  }

  private addParticipant(room: Room, subject: string, name: string, role: MeetingSfuRole): SfuParticipant {
    if (room.participants.size >= room.seats) throw full();
    const participant = {
      id: randomUUID(), memberSubject: subject, name, role, revoked: false, leaseUntil: 0, pendingRemoval: false,
    };
    room.bySubject.set(subject, participant);
    room.participants.set(participant.id, participant);
    return participant;
  }

  private access(actor: SfuActor, roomId: string, host = false): Room {
    // 恢复未就绪时绝不误答 403：发布重启后的重连窗口内，媒体 API 一律 503 让客户端退避重试。
    if (!this.ready) throw unavailable();
    const room = this.rooms.get(roomId);
    if (actor.expiresAt <= this.now()) throw expired();
    // 本地无该房间但上游活着：状态未知——一律 503 可重试，永不误答 403 终结客户端重连。
    if (!room && this.unknownAlive.has(roomId)) throw unavailable();
    if (!room || room.closing || room.expiresAt <= this.now() || room.workspace !== actor.workspace) throw denied();
    // 收养房成员册权威核对完成前：一律 503 可重试，绝不误答 403——重连窗口内的误拒会终结客户端。
    if (this.membershipPending(room)) throw unavailable();
    if (host && !canHost(room, actor)) throw denied();
    // 名册服务重接线完成前，录制/同意状态未恢复，准入一律按暂不可用退避，绝不放行无同意入会。
    if (room.needsRewire) throw unavailable();
    return room;
  }

  invite(actor: SfuActor, roomId: string, subject: string, role: Exclude<MeetingSfuRole, "host">, displayName?: string) {
    // 桥接期可用：会员资格由上游（v2 库内状态）判定，此处只是内存簿记，
    // 重试即可重建，不确认任何会丢的持久状态。
    return this.serial(async () => {
      await this.bindController(actor, roomId);
      const room = this.access(actor, roomId, true);
      if (room.managed !== (role === "cohost") || (room.managed && subject.startsWith(ROSTER_SUBJECT_PREFIX))) throw denied();
      const existing = room.bySubject.get(subject);
      if (existing?.revoked || existing?.role === "host" || (existing && existing.role !== role)) throw denied();
      return participantView(existing ?? this.addParticipant(room, subject, displayName || "参会人", role));
    });
  }

  async participants(actor: SfuActor, roomId: string) {
    await this.bindController(actor, roomId);
    const room = this.access(actor, roomId, true);
    return [...room.participants.values()].map(participantView);
  }

  async recording(actor: SfuActor, roomId: string): Promise<boolean> {
    await this.bindController(actor, roomId);
    const room = this.access(actor, roomId);
    if (!room.bySubject.has(actor.subject) && !((room.managed || room.bridged) && canHost(room, actor))) throw denied();
    return Boolean(room.recording);
  }

  async recordingState(actor: SfuActor, roomId: string) {
    await this.bindController(actor, roomId);
    const room = this.access(actor, roomId);
    const recording = await this.recording(actor, roomId);
    return { recording, consentRequired: recording && (room.managed || !room.bySubject.get(actor.subject)?.recordingConsent),
      ...(room.recordingInterrupted ? { interrupted: true } : {}),
      ...(room.dailyRecording && !recording ? { stopped: true } : {}),
      ...(room.transcribing ? { transcribing: true } : {}) };
  }

  /** 主持人开关 AI 实时转写；名册会议同步通知债权人端显示提示。 */
  setTranscribing(actor: SfuActor, roomId: string, on: boolean) {
    this.assertMutable();
    const room = this.access(actor, roomId, true);
    if (on && !this.transcriptionAvailable) throw unavailable();
    if (Boolean(room.transcribing) !== on) {
      room.transcribing = on;
      if (on) room.transcript ??= new RoomTranscript();
      else room.transcript?.clearLive();
      room.onRosterChange?.("all");
      this.snapshot();
    }
    return this.recordingState(actor, roomId);
  }

  isTranscribing(workspace: string, roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return Boolean(room && !room.closing && room.workspace === workspace && room.transcribing);
  }

  /** 转写开着但所有提供方都在冷却：发言暂不能转写，恢复后补转写最近约 60 秒。 */
  isTranscriptionPaused(workspace: string, roomId: string): boolean {
    const router = this.router;
    return this.isTranscribing(workspace, roomId) && Boolean(router?.providers.length)
      && router!.providers.every((provider) => !router!.health.available(provider.name));
  }

  /** 参会成员读取转写文字；after 为上次读到的顺序号。 */
  transcript(actor: SfuActor, roomId: string, after: number) {
    const room = this.access(actor, roomId);
    const member = room.bySubject.get(actor.subject);
    if (member?.revoked || member?.pendingRemoval || (!member && !(room.managed && canHost(room, actor)))) throw denied();
    return {
      transcribing: Boolean(room.transcribing),
      latest: room.transcript?.latest ?? 0,
      segments: room.transcript?.after(after) ?? [],
      live: room.transcribing ? room.transcript?.liveText() ?? [] : [],
    };
  }

  /** 主持人换取音频流票据：30 秒内一次性有效，只在转写开启时签发。 */
  issueTranscriptTicket(actor: SfuActor, roomId: string): { ticket: string } {
    const room = this.access(actor, roomId, true);
    if (!this.transcriptionAvailable) throw unavailable();
    if (!room.transcribing) throw new HttpError(409, "meeting-transcript-off", "实时转写未开启");
    const now = this.now();
    for (const [key, lease] of this.transcriptTickets) if (lease.until <= now) this.transcriptTickets.delete(key);
    const ticket = randomBytes(32).toString("base64url");
    this.transcriptTickets.set(ticket, { actor, roomId, until: now + TRANSCRIPT_TICKET_MS });
    return { ticket };
  }

  claimTranscriptTicket(ticket: string): TranscriptStreamLease | undefined {
    const lease = this.transcriptTickets.get(ticket);
    this.transcriptTickets.delete(ticket);
    if (!lease || lease.until <= this.now()) return;
    return { actor: lease.actor, roomId: lease.roomId };
  }

  /** 音频流是否仍可继续：主持人身份、房间、转写开关与登录会话都要有效。 */
  transcriptStreamOpen(lease: TranscriptStreamLease): boolean {
    try {
      return Boolean(this.access(lease.actor, lease.roomId, true).transcribing);
    } catch {
      return false;
    }
  }

  /** 发言人须是本场未被移出的参会人；返回其显示名。 */
  transcriptSpeaker(lease: TranscriptStreamLease, speaker: string): string | undefined {
    if (!this.transcriptStreamOpen(lease)) return;
    const person = this.rooms.get(lease.roomId)?.participants.get(speaker);
    return person && !person.revoked ? person.name : undefined;
  }

  transcriptPartial(lease: TranscriptStreamLease, speaker: string, text: string): void {
    const name = this.transcriptSpeaker(lease, speaker);
    const room = this.rooms.get(lease.roomId);
    if (name && room?.transcript) room.transcript.setLive(speaker, name, text, this.now());
    else room?.transcript?.setLive(speaker, "", "", this.now());
  }

  transcriptFinal(lease: TranscriptStreamLease, speaker: string, text: string): void {
    const name = this.transcriptSpeaker(lease, speaker);
    const room = this.rooms.get(lease.roomId);
    room?.transcript?.setLive(speaker, "", "", this.now());
    if (name && text && room?.transcript) {
      room.transcript.append(name, text, this.now(), speaker);
    }
  }

  startDailyRecording(actor: SfuActor, roomId: string, evidenceActor = actor.subject) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      if (room.dailyRecording && !room.recording) {
        throw new HttpError(409, "meeting-sfu-recording-stopped", "本场录制已停止，不能重新开启；如需再次录制，请创建新会议");
      }
      if (!this.startDaily || !this.recordTrack || !this.admin.listParticipants || !this.admin.updateRoomMetadata) throw unavailable();
      if (room.dailyRecording) return this.recordingState(actor, roomId);
      const at = this.now();
      room.recording = room.dailyRecording = await this.startDaily(room.workspace, room.id, evidenceActor, at);
      try {
        // 主持人亲自开启。其余人只有已建立的信令连接算作在场，预签的票不算。
        for (const p of room.participants.values()) p.recordingConsent = p.memberSubject === actor.subject || Boolean(p.closeSignal);
        await this.publishRecording(room);
        const participants = await this.upstream(() => this.admin.listParticipants!(ROOM_PREFIX + roomId));
        await Promise.all(participants.flatMap(({ identity, tracks }) => {
          const person = room.participants.get(identity);
          return person ? tracks.map((track) => this.recordPublished(room, person, track, at)) : [];
        }));
      } catch (error) { await this.interruptRecording(room); throw error; }
      return this.recordingState(actor, roomId);
    });
  }

  stopDailyRecording(actor: SfuActor, roomId: string) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      const daily = room.dailyRecording;
      if (daily) {
        if (room.recording) {
          if (!await this.upstream(() => daily.canStop())) {
            throw new HttpError(409, "meeting-sfu-recording-starting", "录制轨道正在启动，请稍后重试停止录制");
          }
          await daily.close(this.now());
        }
        room.dailyStopping = true;
        try { await this.upstream(() => daily.stop()); }
        catch (error) { await this.interruptRecording(room); throw error; }
        finally { room.dailyStopping = false; daily.resume(); }
        this.closeRecording(room);
        room.recordingInterrupted = false;
        await this.publishRecording(room);
      }
      return this.recordingState(actor, roomId);
    });
  }

  /** 按房间合并探活；网络与磁盘探测绝不占用跨房间串行队列。 */
  private async probeRecording(room: Room) {
    const capture = room.recording;
    if (!capture?.ready || room.recordingInterrupted || (room.recordingReadyUntil ?? 0) > this.now()) return;
    if (!room.recordingProbe) {
      const ready = capture.ready;
      room.recordingProbe = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([Promise.resolve().then(ready), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(unavailable()), 2000);
          })]);
          if (room.recording === capture) room.recordingReadyUntil = this.now() + 3000;
        } catch { if (room.recording === capture) await this.interruptRecording(room); }
        finally { if (timer) clearTimeout(timer); room.recordingProbe = undefined; }
      })();
    }
    await room.recordingProbe;
  }

  /** Exact, server-owned room-to-meeting binding; never from request metadata. */
  rosterMeetingForRoom(actor: SfuActor, roomId: string): string | undefined {
    const room = this.access(actor, roomId);
    return room.managed && !room.bridged ? room.meetingId : undefined;
  }

  async credentials(actor: SfuActor, roomId: string, consent = false,
    authorizeExisting?: () => Promise<"host" | "cohost" | undefined>): Promise<MeetingSfuCredentials> {
    await this.bindController(actor, roomId);
    const candidate = this.access(actor, roomId);
    if (candidate.bySubject.has(actor.subject) || (candidate.managed && canHost(candidate, actor))) await this.probeRecording(candidate);
    return this.serial(async () => {
      await this.bindController(actor, roomId);
      const room = this.access(actor, roomId);
      // 收养房成员册未重建完成：权威未明——重新取票同样 503 可重试，绝不误答 403 终结重进。
      if (this.membershipPending(room)) throw unavailable();
      let participant = room.bySubject.get(actor.subject);
      if (participant?.externalSession) throw denied();
      if (authorizeExisting) {
        const role = await authorizeExisting();
        if (!role || !room.managed || room.bridged || !room.meetingId || (role === "host" && !canHost(room, actor))) throw denied();
        if (!participant) {
          // Recovery may restore the same prior identity only, never allocate a
          // new host under the read-only exception.
          const prior = room.membershipEvidence?.find(entry => entry.subject === actor.subject && entry.role === role && !entry.revoked);
          if (!prior || room.participants.size >= room.seats) throw denied();
          participant = { id: prior.id, name: actor.name, memberSubject: actor.subject, role, revoked: false,
            pendingRemoval: false, leaseUntil: 0, entered: true, recoveryLease: true, recordingConsent: prior.recordingConsent };
          room.participants.set(participant.id, participant);
          room.bySubject.set(actor.subject, participant);
        }
        if (participant.role !== role || participant.revoked || participant.pendingRemoval || !participant.entered) throw denied();
        return this.mintCredentials(room, participant, actor, consent);
      }
      if (room.managed && canHost(room, actor)) {
        if (room.recording && !participant?.recordingConsent && !consent) throw consentRequired();
        if (!participant) {
          if (room.participants.size >= room.seats) {
            const idleHost = [...room.participants.values()].find((entry) => entry.role === "host" && entry.leaseUntil <= this.now());
            if (idleHost) await this.removeRoster(room, idleHost);
          }
          participant = this.addParticipant(room, actor.subject, actor.name, "host");
        }
        participant.role = "host";
      } else if (!participant || (room.managed && participant.role !== "cohost")) throw denied();
      if (room.locked && participant.role === "cohost" && !participant.entered) throw rosterRoomLocked();
      return this.mintCredentials(room, participant, actor, consent);
    });
  }

  private async mintCredentials(room: Room, participant: SfuParticipant, actor: SfuActor, consent: boolean): Promise<MeetingSfuCredentials> {
    if (participant.revoked || participant.pendingRemoval) throw denied();
    if (!this.readonlyPublicationCurrent(room, participant)) throw unavailable();
    const now = this.now();
    const leaseExpiresAt = Math.min(actor.expiresAt, room.expiresAt, now + LEASE_MS);
    const ttl = Math.min(JOIN_TOKEN_SECONDS, Math.floor((leaseExpiresAt - now) / 1000));
    if (ttl < 1) throw expired();
    if (room.managed && room.recordingInterrupted) throw unavailable();
    if (room.recording && !participant.recordingConsent) {
      if (!consent) throw consentRequired();
      await room.recording.append(`${participant.id}:consent`, "consent", now,
        { subject: actor.subject, name: actor.name, role: participant.role });
      participant.recordingConsent = true;
    }
    participant.name = actor.name;
    const jwt = new AccessToken(this.config.key, this.config.secret, {
      identity: participant.id, name: participant.name,
      metadata: participant.role === "host" || participant.role === "cohost" ? participant.role : undefined, ttl,
      ...(participant.role === "speaker" && participant.publicationEpoch !== undefined
        ? { attributes: { [MEETING_SFU_PUBLICATION_EPOCH]: String(participant.publicationEpoch) } } : {}),
    });
    jwt.addGrant({ room: ROOM_PREFIX + room.id, roomJoin: true, ...permissions(participant.role) });
    const token = await jwt.toJwt();
    const joinedRoster = participant.externalSession && participant.leaseUntil <= now;
    participant.leaseUntil = leaseExpiresAt;
    // 重新取票即当前授权已核实（路由链实时验证工作区权限+撤权缺席闸）：索引恢复态解除。
    delete participant.recoveryLease;
    this.recoveringSignals.get(participant)?.();
    if (joinedRoster) room.onRosterChange?.("admin");
    return { url: this.signalUrl, token, leaseExpiresAt, role: participant.role,
      ...(participant.role === "speaker" && participant.publicationEpoch !== undefined ? { publicationEpoch: participant.publicationEpoch } : {}),
      ...(room.recoveredAt ? { recoveredAt: room.recoveredAt } : {}) };
  }

  isRecordingInterrupted(workspace: string, roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return room?.workspace === workspace && room.recordingInterrupted === true;
  }

  hasRosterRoom(workspace: string, roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return Boolean(room?.managed && room.workspace === workspace && !room.closing && room.expiresAt > this.now());
  }

  isRosterLocked(workspace: string, roomId: string): boolean {
    return this.hasRosterRoom(workspace, roomId) && this.rooms.get(roomId)?.locked === true;
  }

  async rosterCredentials(actor: SfuActor, roomId: string, session: string, consent = false, generation?: number): Promise<MeetingSfuCredentials> {
    const candidate = this.access(actor, roomId);
    if (candidate.managed && consent) await this.probeRecording(candidate);
    return this.serial(async () => {
      const room = this.access(actor, roomId);
      if (!room.managed) throw denied();
      if (room.recording && !consent) throw consentRequired();
      let participant = room.bySubject.get(actor.subject);
      if (participant && !participant.externalSession) throw denied();
      if (room.locked && (!participant?.entered || participant.externalSession !== session)) throw rosterRoomLocked();
      if (participant && participant.externalSession !== session) {
        await this.removeRoster(room, participant);
        participant = undefined;
      }
      if (!participant) {
        participant = this.addParticipant(room, actor.subject, actor.name, "listener");
        participant.externalSession = session;
        if (actor.subject.startsWith(`${ROSTER_SUBJECT_PREFIX}roster_meeting_pass:`)
          && actor.subject.length > `${ROSTER_SUBJECT_PREFIX}roster_meeting_pass:`.length) {
          const pass = actor.subject.slice(ROSTER_SUBJECT_PREFIX.length);
          // 身份在重启重建后更换：按 pass 迁移既有在场链——seen 与活动连接随人走，
          // 旧 sid 的迟到 left 能被正确吸收为同一人的断连补记，而不是孤儿事件。
          let inherited: Presence | undefined;
          let inheritedKey: string | undefined;
          for (const [key, presence] of this.rosterPresence) {
            if (presence.pass === pass && presence.roomId === room.id) { inherited = presence; inheritedKey = key; break; }
          }
          if (inheritedKey !== undefined && inheritedKey !== participant.id) this.rosterPresence.delete(inheritedKey);
          this.rosterPresence.set(participant.id, inherited ?? {
            workspace: room.workspace, roomId: room.id, pass, seen: new Set(),
          });
          const presence = this.rosterPresence.get(participant.id)!;
          // A recovered active chain belongs to its original generation until
          // the real departure is recorded. New credentials carry the current
          // verified generation, never an unverified browser-supplied value.
          if (!presence.active || presence.generation === generation) presence.generation = generation;
        }
      }
      const grant = await this.mintCredentials(room, participant, actor, consent);
      return { ...grant, rosterSpeaking: participant.speaking === true };
    });
  }

  rosterFocus(workspace: string, roomId: string): RosterMeetingFocus | undefined {
    if (this.hasRosterRoom(workspace, roomId)) return this.rooms.get(roomId)?.focus;
  }

  raiseRosterHand(workspace: string, roomId: string, subject: string, session: string) {
    return this.serial(async () => {
      const room = this.rooms.get(roomId);
      const target = room?.bySubject.get(subject);
      if (!room || !this.hasRosterRoom(workspace, roomId) || !target || target.externalSession !== session
        || target.revoked || target.pendingRemoval || target.leaseUntil <= this.now()) throw denied();
      if (!target.speaking && target.raisedAt === undefined) {
        target.raisedAt = this.now();
        target.handOrder = room.nextHand++;
        const presence = this.rosterPresence.get(target.id);
        if (presence) this.emitRoster(presence, "raised", target.raisedAt, presence.active?.connection, presence.pass);
      }
    });
  }

  assertRosterHost(actor: SfuActor, roomId: string) {
    if (!this.access(actor, roomId, true).managed) throw denied();
  }

  rosterModeration(actor: SfuActor, roomId: string): RosterMeetingModeration {
    this.assertRosterHost(actor, roomId);
    const room = this.rooms.get(roomId)!;
    return {
      locked: room.locked, focus: room.focus,
      participants: [...room.participants.values()]
        .filter((p) => p.externalSession && !p.revoked && !p.pendingRemoval && p.leaseUntil > this.now())
        .sort((a, b) => (a.handOrder ?? Infinity) - (b.handOrder ?? Infinity))
        .map((p) => ({ id: p.id, pass: p.memberSubject.slice("roster:".length), name: p.name, raisedAt: p.raisedAt, speaking: !!p.speaking })),
    };
  }

  moderateRoster(actor: SfuActor, roomId: string, command: RosterMeetingCommand) {
    this.assertMutable();
    return this.serial(async () => {
      this.assertRosterHost(actor, roomId);
      const room = this.rooms.get(roomId)!;
      switch (command.action) {
        case "lock": room.locked = command.locked; break;
        case "focus": room.focus = command.focus; break;
        case "allow":
        case "withdraw": {
          const target = room.participants.get(command.identity);
          if (!target?.externalSession || target.revoked || target.pendingRemoval || target.leaseUntil <= this.now()) throw denied();
          await this.setRosterSpeaking(room, target, command.action === "allow", actor.subject);
          break;
        }
        case "mute-all": {
          const results = await Promise.allSettled([...room.participants.values()]
            .filter((target) => target.externalSession && target.speaking && !target.revoked)
            .map((target) => this.setRosterSpeaking(room, target, false, actor.subject)));
          if (results.some((result) => result.status === "rejected")) throw unavailable();
          break;
        }
      }
      return this.rosterModeration(actor, roomId);
    });
  }

  private async setRosterSpeaking(room: Room, target: SfuParticipant, speaking: boolean, actor: string) {
    if (!!target.speaking === speaking) return;
    try {
      await this.upstream(() => this.admin.updateParticipant(ROOM_PREFIX + room.id, target.id, {
        permission: { ...permissions("listener"), canPublish: speaking, canPublishSources: speaking ? [TrackSource.MICROPHONE] : [] },
      }));
      target.speaking = speaking;
      target.raisedAt = undefined;
      target.handOrder = undefined;
      const presence = this.rosterPresence.get(target.id);
      if (presence) this.emitRoster(presence, speaking ? "allowed" : "withdrawn", this.now(), presence.active?.connection, actor);
    } catch (error) {
      await this.removeRoster(room, target).catch(() => undefined);
      throw error;
    }
  }

  private async removeRoster(room: Room, target: SfuParticipant): Promise<void> {
    if (!target.revoked && target.externalSession) room.onRosterChange?.("admin");
    target.revoked = true;
    target.leaseUntil = 0;
    await this.upstream(() => this.dropParticipant(room, target));
    this.snapshot();
    this.retireRoster(target.id, this.now());
    room.bySubject.delete(target.memberSubject);
    room.participants.delete(target.id);
  }

  dropRoster(workspace: string, roomId: string, subject: string) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.rooms.get(roomId);
      if (!room?.managed || room.workspace !== workspace) return;
      const target = room.bySubject.get(subject);
      if (target?.externalSession) await this.removeRoster(room, target);
    });
  }

  endRoster(workspace: string, roomId: string) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.rooms.get(roomId);
      if (room?.managed && room.workspace === workspace) await this.upstream(() => this.closeRoom(room));
    });
  }

  kick(actor: SfuActor, roomId: string, identity: string) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      const target = room.participants.get(identity);
      if (!target || target.role === "host") throw denied();
      await this.revokeAtomically(room, target);
    });
  }

  /** 撤权原子化：内存标记→同步落盘→上游驱逐。落盘失败整笔回滚（内存标记撤销、上游不动）
   * 并抛错让请求失败——踢人要么完整生效且持久，要么从未发生；
   * 绝无「踢人返回成功，重启又按旧快照放回来」。 */
  private async revokeAtomically(room: Room, target: SfuParticipant): Promise<void> {
    const priorLease = target.leaseUntil;
    target.revoked = true;
    target.leaseUntil = 0;
    this.snapshot();
    try {
      await this.persistence?.flush();
    } catch {
      target.revoked = false;
      target.leaseUntil = priorLease;
      this.snapshot();
      throw unavailable();
    }
    await this.upstream(() => this.dropParticipant(room, target));
  }

  /** 旧发布资格先落盘；无可写存储或写盘失败不得把请求说成已接受。 */
  private async persistPublicationStop(target: SfuParticipant, state: "pending" | "confirmed"): Promise<void> {
    const previous = target.publicationStop;
    const previouslyPersisted = target.publicationStopPersisted;
    if (!this.persistence || this.persistence.isReadonly) throw unavailable();
    target.publicationStop = state;
    target.publicationStopPersisted = false;
    this.snapshot();
    try {
      await this.persistence.flush();
      target.publicationStopPersisted = true;
    } catch {
      target.publicationStop = previous ?? "pending";
      target.publicationStopPersisted = previouslyPersisted;
      this.snapshot();
      throw unavailable();
    }
  }

  private async confirmPublicationStop(target: SfuParticipant): Promise<void> {
    // 写盘前仍拒绝任何新旧取票；确认成功后才可重新以监听资格加入。
    await this.persistPublicationStop(target, "confirmed");
    target.pendingRemoval = false;
  }

  private async updatePublicationStop(room: Room, target: SfuParticipant): Promise<void> {
    await this.upstream(() => this.ignoreNotFound(async () => {
      const actual = await this.admin.updateParticipant(ROOM_PREFIX + room.id, target.id, { permission: permissions("listener") });
      // 确认的是上游权限及已发布轨道状态，不是本机角色或信令关闭。
      if (actual.identity !== target.id || actual.permission?.canPublish !== false || actual.tracks.length !== 0) throw unavailable();
    }));
  }

  /** 同一已撤权身份的安全收尾。原维护节拍和主持人重复操作走同一路径，不加新调度。 */
  private async finishPublicationStop(room: Room, target: SfuParticipant, retry: boolean): Promise<void> {
    const close = target.closeSignal;
    const remove = async () => {
      if (!target.publicationStopUpstreamConfirmed) {
        await this.upstream(() => this.ignoreNotFound(() => this.admin.removeParticipant(ROOM_PREFIX + room.id, target.id)));
        target.publicationStopUpstreamConfirmed = true;
      }
    };
    let failed = false;
    let failure: unknown;
    try {
      // 先停止旧信令转发，保留上游连接，避免断线清理与真实控制并发。
      let paused = true;
      try { target.pauseSignal?.(); } catch { paused = false; }
      try {
        if (!target.publicationStopPersisted) await this.persistPublicationStop(target, "pending");
      } catch {
        // 无法保证持久撤权：当前进程仍拒绝全部旧票和新取票，尽力真实移除；不能返回已禁止/已停止的承诺。
        await remove().catch(() => undefined);
        throw unavailable();
      }
      if (retry || !paused) {
        // pending 时禁止重新进入，故只可能移除同一个未完成身份；已确认的监听者从不会走到这里。
        // 若旧转发无法暂停，不能进行正常降权竞态，直接走真实移除兜底。
        try {
          await remove();
          await this.confirmPublicationStop(target);
        } catch {
          throw publicationStopUnconfirmed();
        }
        if (!paused) throw publicationStopConfirmedAfterFailure();
      } else {
        try {
          await this.updatePublicationStop(room, target);
          target.publicationStopUpstreamConfirmed = true;
          await this.confirmPublicationStop(target);
        } catch {
          // 原请求失败保持 503；保留现有真实移除兜底。上游无响应时不能拿角色或关信令冒充已停声。
          try {
            await remove();
            await this.confirmPublicationStop(target);
          } catch {
            throw publicationStopUnconfirmed();
          }
          throw publicationStopConfirmedAfterFailure();
        }
      }
    } catch (error) {
      failed = true;
      failure = error;
    }
    let closeFailed = false;
    try { close?.(); } catch { closeFailed = true; }
    // 关闭异常不能覆盖前面的真实失败，亦不能恢复发布权或伪称请求成功。
    if (failed) throw failure;
    if (closeFailed) {
      if (!target.publicationStopPersisted) throw unavailable();
      throw target.publicationStop === "confirmed" ? publicationStopConfirmedAfterFailure() : publicationStopUnconfirmed();
    }
  }

  stopPublishing(actor: SfuActor, roomId: string, identity: string, expectedEpoch?: number) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      const target = room.participants.get(identity);
      if (!target || target.role === "host" || target.revoked) throw denied();
      // V2 bridged 成员授权来自数据库，不随本独立房的索引恢复。不能用本地索引确认 V2 持久撤权。
      if (room.bridged) throw unavailable();
      // The same intent is idempotent, but a stale host row must never affect a newer allowed publication.
      const epoch = target.publicationEpoch ?? 0;
      const retry = target.publicationStop === "pending";
      // A legacy bodyless request may still stop an untouched seat or finish its
      // existing stop. After allow it cannot identify the new active generation.
      if (expectedEpoch === undefined && target.role === "speaker" && epoch > 0) throw publicationChanged();
      if (expectedEpoch !== undefined && expectedEpoch !== epoch &&
        !(target.publicationStop && expectedEpoch === epoch - 1)) throw publicationChanged();
      // An original listener already cannot publish. Do not manufacture a
      // stopped-speaker history that would let this new endpoint promote them.
      if (target.role === "listener" && !target.publicationStop) return;
      // 已真实确认的同一身份再操作是幂等成功，不能断开可能已正常以监听资格重入的人。
      if (target.publicationStop === "confirmed" && target.publicationStopPersisted) return;
      if (!retry) {
        target.publicationEpoch = nextPublicationEpoch(target);
        target.publicationStopPersisted = false;
        target.publicationStopUpstreamConfirmed = false;
      }
      target.role = "listener";
      target.leaseUntil = 0;
      target.pendingRemoval = true;
      target.publicationStop = "pending";
      await this.finishPublicationStop(room, target, retry);
    });
  }

  /** Restore the same stopped seat, not a former ticket or a device. A listening
   * connection remains listening until its owner chooses to enter with a fresh grant. */
  allowPublishing(actor: SfuActor, roomId: string, identity: string, expectedEpoch: number) {
    this.assertMutable();
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed || room.bridged) throw denied();
      const target = room.participants.get(identity);
      if (!target || target.revoked || target.role === "host" || target.externalSession) throw denied();
      const epoch = target.publicationEpoch ?? 0;
      // A repeated response-lost request is a no-op only for the immediately
      // following allow generation; a request delayed across another stop fails.
      if (target.role === "speaker" && epoch > 0 && expectedEpoch === epoch - 1) return;
      if (expectedEpoch !== epoch) throw publicationChanged();
      if (target.role !== "listener" || target.publicationStop !== "confirmed" ||
        !target.publicationStopPersisted || target.pendingRemoval) throw publicationNotStopped();
      if (!this.persistence || this.persistence.isReadonly) throw unavailable();
      const next = nextPublicationEpoch(target);
      // All snapshots during the explicit write see the same staged value; the
      // in-process seat remains listener and cannot mint publishing grants yet.
      target.publicationAllowEpoch = next;
      this.snapshot();
      try {
        await this.persistence.flush();
      } catch {
        delete target.publicationAllowEpoch;
        this.snapshot();
        throw unavailable();
      }
      target.publicationEpoch = next;
      delete target.publicationAllowEpoch;
      delete target.publicationStop;
      delete target.publicationStopPersisted;
      delete target.publicationStopUpstreamConfirmed;
      target.role = "speaker";
      // Only a notification, never an upstream permission uplift. Old listening
      // transport stays unable to publish. A missing participant/failed notice
      // is harmless: the ordinary authenticated credential refresh catches up.
      if (target.closeSignal) await this.upstream(() => this.ignoreNotFound(() =>
        this.admin.updateParticipant(ROOM_PREFIX + room.id, target.id, {
          attributes: { [MEETING_SFU_PUBLICATION_NOTICE]: String(next) },
        }))).catch(() => undefined);
    });
  }

  end(actor: SfuActor, roomId: string) {
    this.assertMutable();
    return this.serial(async () => {
      await this.bindController(actor, roomId);
      const room = this.rooms.get(roomId);
      if (room?.managed) throw denied();
      if (room?.closing && room.workspace === actor.workspace && room.host === actor.subject && actor.expiresAt > this.now()) {
        await this.upstream(() => this.closeRoom(room));
        return;
      }
      const active = this.access(actor, roomId, true);
      await this.upstream(() => this.closeRoom(active));
    });
  }

  /** 返回值三态：lease 放行；undefined 真实拒绝（403 终态）；"unavailable" 状态未知（503 可重试）。 */
  async authorizeSignal(token: string, signal?: AbortSignal): Promise<SignalLease | "unavailable" | undefined> {
    // 重连是恢复的关键路径：若启动恢复失败，信令准入主动触发重试而非静止等待。
    await this.ensureInitialize().catch(() => undefined);
    if (!this.ready) return "unavailable";
    try {
      const { payload } = await jwtVerify(token, this.verifyKey, {
        algorithms: ["HS256"], issuer: this.config.key, requiredClaims: ["sub", "exp"], currentDate: new Date(this.now()),
      });
      const grant = payload.video as VideoGrant | undefined;
      if (grant?.roomJoin !== true || !grant.room?.startsWith(ROOM_PREFIX) || !payload.sub) return;
      const roomId = grant.room.slice(ROOM_PREFIX.length);
      // 本地无该房间但上游活着：信令准入同样按未知处理——503 让客户端退避重试，绝不误答 403 终结重连。
      if (!this.rooms.has(roomId) && this.unknownAlive.has(roomId)) return "unavailable";
      const target = this.rooms.get(roomId);
      // 独立房首次查询可能已同步重建索引。只有找回该席位的请求才继续走下方
      // 同席位取票等待与验票，不能把快照当成有效租约。仍在恢复或缺证据时保持 503。
      if (target && this.membershipPending(target) &&
          (!target.membershipRecovered || !target.participants.get(payload.sub)?.recoveryLease)) return "unavailable";
      // 名册房重接线完成前同样是可恢复的未就绪：退避而非终结重连。
      if (target?.needsRewire) return "unavailable";
      const participant = target?.participants.get(payload.sub);
      const attributes = payload.attributes as Record<string, unknown> | undefined;
      const rawEpoch = attributes?.[MEETING_SFU_PUBLICATION_EPOCH];
      const publicationEpoch = typeof rawEpoch === "string" && /^[1-9][0-9]*$/u.test(rawEpoch) && Number.isSafeInteger(Number(rawEpoch))
        ? Number(rawEpoch) : undefined;
      const lease: SignalLease = {
        roomId,
        identity: payload.sub,
        publisher: grant.canPublish !== false || Boolean(grant.canPublishSources?.length),
        ...(publicationEpoch !== undefined ? { publicationEpoch } : {}),
        microphoneOnly: Boolean(participant?.externalSession),
        screenOnly: participant?.role === "cohost",
      };
      if (this.findLease(lease)) return lease;
      // 已保留停止发布证据时，旧发布资格是明确拒绝，收养状态也不能将它转为可重试的发布权。
      if (lease.publisher && (participant?.publicationStop ||
        (participant?.publicationEpoch !== undefined && lease.publicationEpoch !== participant.publicationEpoch))) return;
      if (lease.publisher && target && participant && !this.readonlyPublicationCurrent(target, participant)) return "unavailable";
      // 索引恢复的成员租约未重建：当前授权未核实——503 可重试等待其重新取票，绝不误答 403 终结重连。
      const entry = target?.participants.get(payload.sub);
      if (entry?.recoveryLease === true && !entry.revoked && !entry.pendingRemoval) {
        // 重启后信令可能略早于并行取票。只等待同一席位，绝不从快照恢复授权。
        if (!signal || signal.aborted || this.recoveringSignals.size >= 64 || this.recoveringSignals.has(entry)) return "unavailable";
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            this.recoveringSignals.delete(entry);
            resolve();
          };
          const timer = setTimeout(finish, 1500);
          signal.addEventListener("abort", finish, { once: true });
          this.recoveringSignals.set(entry, finish);
        });
        if (signal.aborted || entry.recoveryLease) return "unavailable";
        // 重新验票，包括等待期间的过期、撤权和发言代次变化。最多等待一次。
        return this.authorizeSignal(token);
      }
      return;
    } catch {
      return undefined;
    }
  }

  private readonlyPublicationCurrent(room: Room, participant: SfuParticipant): boolean {
    if (!this.persistence?.isReadonly || room.managed || room.bridged || participant.role !== "speaker") return true;
    // A newly re-authorized seat requires the durable writer, not a replica.
    // A legacy unchanged speaker still works during a rolling release, but
    // only if the current shared snapshot proves it is unchanged.
    if (participant.publicationEpoch !== undefined) return false;
    const current = this.persistence.readonlyPublicationParticipant(room.id, participant.id);
    return current?.subject === participant.memberSubject && current.role === "speaker" && !current.revoked &&
      current.publicationStop === undefined && current.publicationEpoch === undefined;
  }

  private findLease({ roomId, identity, publisher, publicationEpoch }: SignalLease): SfuParticipant | undefined {
    const room = this.rooms.get(roomId);
    if (!room || room.closing || room.expiresAt <= this.now()) return;
    // 名册服务重接线完成前信令同样不放行：持有效旧票重连的通道与取新票同等受控。
    if (room.needsRewire) return;
    const participant = room.participants.get(identity);
    if (!participant || participant.revoked || participant.pendingRemoval || participant.leaseUntil <= this.now()
      || (publisher && (participant.role === "listener" || participant.publicationStop !== undefined ||
        (participant.publicationEpoch !== undefined && publicationEpoch !== participant.publicationEpoch) ||
        !this.readonlyPublicationCurrent(room, participant)))) return;
    if ((room.managed && room.recordingInterrupted) || (room.recording && !participant.recordingConsent)) return;
    if (room.locked && (participant.externalSession || participant.role === "cohost") && !participant.entered) return;
    return participant;
  }

  attachSignal(lease: SignalLease, close: () => void, pause?: () => void): (() => void) | undefined {
    const participant = this.findLease(lease);
    if (!participant) return;
    participant.entered = true;
    participant.closeSignal?.();
    participant.closeSignal = close;
    participant.pauseSignal = pause;
    return () => {
      if (participant.closeSignal === close) {
        participant.closeSignal = undefined;
        participant.pauseSignal = undefined;
      }
    };
  }

  close(): void {
    if (this.ticker) clearInterval(this.ticker);
  }
}
