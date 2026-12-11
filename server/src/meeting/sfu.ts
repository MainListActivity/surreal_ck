import { randomBytes, randomUUID } from "node:crypto";
import {
  MEETING_SFU_SIGNAL_PATH,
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
import type { PersistedSfuRoom, SfuStateStore } from "./sfu-persistence";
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
};
type RosterEventSink = (event: RosterSfuEvent) => Promise<void>;
type RosterRoomChange = (audience: "admin" | "all") => void;
type Presence = {
  roomId: string;
  workspace: string;
  pass: string;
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
type SfuParticipant = MeetingSfuParticipant & {
  leaseUntil: number;
  pendingRemoval: boolean;
  closeSignal?: () => void;
  externalSession?: string;
  raisedAt?: number;
  handOrder?: number;
  speaking?: boolean;
  entered?: boolean;
  recordingConsent?: boolean;
};

type Admin = Pick<RoomServiceClient, "createRoom" | "listRooms" | "deleteRoom" | "removeParticipant" | "updateParticipant">
  & Partial<Pick<RoomServiceClient, "listParticipants" | "updateRoomMetadata">>;
type Config = { privateUrl: string; signalUrl: string; key: string; secret: string; maxSeats: number };
export type SignalLease = { roomId: string; identity: string; publisher: boolean; microphoneOnly: boolean; screenOnly?: boolean };

const denied = () => new HttpError(403, "meeting-sfu-denied", "没有权限进入或管理此大会");
const full = () => new HttpError(409, "meeting-sfu-capacity", "私有会议容量已满，请减少预计人数或稍后重试");
const unavailable = () => new HttpError(503, "meeting-sfu-unavailable", "私有会议服务暂不可用，请稍后重试");
const expired = () => new HttpError(401, "meeting-sfu-session-expired", "登录会话已过期");
const consentRequired = () => new HttpError(403, "meeting-recording-consent-required", "入场前必须确认会议存证录制告知");
export const rosterRoomLocked = () => new HttpError(423, "meeting-roster-locked", "会议已锁定，暂不接受新入场");

function canHost(room: Room, actor: SfuActor): boolean {
  return room.managed ? actor.workspaceAdmin === true && !actor.subject.startsWith(ROSTER_SUBJECT_PREFIX)
    : room.host === actor.subject;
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

function participantView({ id, memberSubject, name, role, revoked }: SfuParticipant): MeetingSfuParticipant {
  return { id, memberSubject, name, role, revoked };
}

function roomView({ id, seats, expiresAt, topology }: Room): MeetingSfuRoom {
  return { id, seats, expiresAt, topology };
}

export function isSfuRoomId(id: string): boolean {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id);
}

export class PrivateMeetingSfu {
  private readonly rooms = new Map<string, Room>();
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
  private lastSnapshotSerialized?: string;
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
      // 撤权与待移除状态如实落盘：它们是安全敏感状态，重启后必须原样恢复，
      // 不得因快照过滤或重建默认值而复活。
      participants: [...room.participants.values()].map((p) => ({
        id: p.id,
        memberSubject: p.memberSubject,
        name: p.name,
        role: p.role,
        leaseUntil: p.leaseUntil,
        ...(p.externalSession ? { externalSession: p.externalSession } : {}),
        ...(p.recordingConsent ? { recordingConsent: true } : {}),
        ...(p.entered ? { entered: true } : {}),
        ...(p.revoked ? { revoked: true } : {}),
        ...(p.pendingRemoval ? { pendingRemoval: true } : {}),
        ...(p.raisedAt !== undefined ? { raisedAt: p.raisedAt } : {}),
        ...(p.handOrder !== undefined ? { handOrder: p.handOrder } : {}),
      })),
    }));
    const presence = [...this.rosterPresence.entries()].filter(([, p]) => p.retiredAt === undefined).map(([identity, p]) => ({
      identity,
      roomId: p.roomId,
      workspace: p.workspace,
      pass: p.pass,
      seen: [...p.seen],
      ...(p.active ? { active: p.active } : {}),
    }));
    // 内容无变化不重写：清扫节拍每 5 秒经过这里，快照相同则跳过落盘。
    const serialized = JSON.stringify({ version: 1, rooms, presence });
    if (serialized === this.lastSnapshotSerialized) return;
    this.lastSnapshotSerialized = serialized;
    this.persistence.schedule(JSON.parse(serialized));
  }

  setRosterEventSink(sink: RosterEventSink): void {
    this.rosterSink = sink;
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
    { workspace, roomId, pass }: Presence, kind: RosterSfuEvent["kind"], at: number,
    connection?: string, actor?: string,
  ): void {
    if (!this.rosterSink) return;
    const key = connection && (kind === "joined" || kind === "left")
      ? `${roomId}:${connection}:${kind}`
      : `${roomId}:${randomUUID()}:${kind}`;
    const event = { workspace, roomId, pass, kind, at, connection, actor, key };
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
            console.error("[meeting-sfu] 收养房间失败，按散房处理", {
              roomId: record.id, errorName: error instanceof Error ? error.name : typeof error,
            });
          });
        }
        if (!this.rooms.has(record.id) && record.recording && !record.recordingStopped) {
          // 房间在上游已散或收养失败：此前录制从未封口，补做封存入队。
          await this.sealOrphanedRecording(record).catch(() => {
            console.error("[meeting-sfu] 孤儿录制封存入队失败", { roomId: record.id });
          });
        }
      }
      const presences = (snapshot as { presence?: { identity: string; roomId: string; workspace: string; pass: string; seen: string[]; active?: { sid: string; connection: string; at: number } }[] }).presence ?? [];
      for (const record of presences) {
        if (!this.rooms.has(record.roomId)) continue;
        // active 按原样恢复：重进的新 sid 触发 joined 前会先为旧会话补 left，
        // 不再回来的参与者由租约到期清扫补 left；迟到红发的旧 left 被 seen 吸收。
        this.rosterPresence.set(record.identity, {
          roomId: record.roomId,
          workspace: record.workspace,
          pass: record.pass,
          seen: new Set(record.seen),
          ...(record.active ? { active: record.active } : {}),
        });
      }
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
      participants: new Map(),
      bySubject: new Map(),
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
    for (const p of record.participants) {
      // 租约已到期的不复活：它们本应被清扫移除，收养不赋予新的存活。
      if (p.leaseUntil <= now) continue;
      // 移除在途的按原意图完成：上游还在就补移除，绝不按未移除恢复。
      if (p.pendingRemoval) {
        void this.ignoreNotFound(() => this.admin.removeParticipant(ROOM_PREFIX + record.id, p.id)).catch(() => undefined);
        continue;
      }
      const participant: SfuParticipant = {
        id: p.id,
        memberSubject: p.memberSubject,
        name: p.name,
        role: p.role,
        revoked: p.revoked ?? false,
        leaseUntil: p.leaseUntil,
        pendingRemoval: false,
        ...(p.externalSession ? { externalSession: p.externalSession } : {}),
        ...(p.recordingConsent ? { recordingConsent: true } : {}),
        ...(p.entered ? { entered: true } : {}),
        ...(p.raisedAt !== undefined ? { raisedAt: p.raisedAt } : {}),
        ...(p.handOrder !== undefined ? { handOrder: p.handOrder } : {}),
      };
      room.participants.set(participant.id, participant);
      room.bySubject.set(participant.memberSubject, participant);
    }
    if (!record.managed && record.recording && !record.recordingStopped && this.startDaily) {
      room.recording = room.dailyRecording = await this.startDaily(record.workspace, record.id, record.host, this.now(), true);
    }
    this.rooms.set(room.id, room);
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
    participant.closeSignal?.();
    await this.ignoreNotFound(() => this.admin.removeParticipant(ROOM_PREFIX + room.id, participant.id));
    participant.pendingRemoval = false;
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
          participant.leaseUntil = 0;
          const removal = participant.externalSession ? this.removeRoster(room, participant) : this.dropParticipant(room, participant);
          await removal.catch(() => undefined);
        }
      }));
    }));
  }

  get maxSeats(): number { return this.config.maxSeats; }

  create(actor: SfuActor, seats: number) {
    return this.createRoom(actor, seats, false);
  }

  /** 控制身份不占媒体席、不领媒体票。成员与匿名访客都按 V2 在场代际映射单独的媒体身份。 */
  async createPromoted(actor: SfuActor, seats: number) {
    if (!this.startDaily || !this.recordTrack || !this.admin.listParticipants || !this.admin.updateRoomMetadata) throw unavailable();
    if (this.readyForPromotion) await this.upstream(this.readyForPromotion);
    return this.createRoom(actor, seats, false, actor.expiresAt, undefined, undefined, true);
  }

  releasePromoted(actor: SfuActor, roomId: string, identity: string) {
    return this.serial(async () => {
      const room = this.access(actor, roomId, true), person = room.participants.get(identity);
      if (!room.bridged || !person || person.role === "host") throw denied();
      person.revoked = true; person.leaseUntil = 0;
      await this.dropParticipant(room, person);
      room.bySubject.delete(person.memberSubject); room.participants.delete(person.id);
    });
  }

  startRoster(actor: SfuActor, seats: number, endsAt?: number, recording?: RoomRecording, onChange?: RosterRoomChange, meetingId?: string) {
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
    if (!room || room.closing || room.expiresAt <= this.now() || room.workspace !== actor.workspace
      || (host && !canHost(room, actor))) throw denied();
    // 名册服务重接线完成前，录制/同意状态未恢复，准入一律按暂不可用退避，绝不放行无同意入会。
    if (room.needsRewire) throw unavailable();
    return room;
  }

  invite(actor: SfuActor, roomId: string, subject: string, role: Exclude<MeetingSfuRole, "host">) {
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed !== (role === "cohost") || (room.managed && subject.startsWith(ROSTER_SUBJECT_PREFIX))) throw denied();
      const existing = room.bySubject.get(subject);
      if (existing?.revoked || existing?.role === "host" || (existing && existing.role !== role)) throw denied();
      return participantView(existing ?? this.addParticipant(room, subject, "参会人", role));
    });
  }

  participants(actor: SfuActor, roomId: string) {
    const room = this.access(actor, roomId, true);
    return [...room.participants.values()].map(participantView);
  }

  recording(actor: SfuActor, roomId: string): boolean {
    const room = this.access(actor, roomId);
    if (!room.bySubject.has(actor.subject) && !((room.managed || room.bridged) && canHost(room, actor))) throw denied();
    return Boolean(room.recording);
  }

  recordingState(actor: SfuActor, roomId: string) {
    const room = this.access(actor, roomId);
    const recording = this.recording(actor, roomId);
    return { recording, consentRequired: recording && (room.managed || !room.bySubject.get(actor.subject)?.recordingConsent),
      ...(room.recordingInterrupted ? { interrupted: true } : {}),
      ...(room.dailyRecording && !recording ? { stopped: true } : {}),
      ...(room.transcribing ? { transcribing: true } : {}) };
  }

  /** 主持人开关 AI 实时转写；名册会议同步通知债权人端显示提示。 */
  setTranscribing(actor: SfuActor, roomId: string, on: boolean) {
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
    if (!room.bySubject.has(actor.subject) && !(room.managed && canHost(room, actor))) throw denied();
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

  async credentials(actor: SfuActor, roomId: string, consent = false): Promise<MeetingSfuCredentials> {
    const candidate = this.access(actor, roomId);
    if (candidate.bySubject.has(actor.subject) || (candidate.managed && canHost(candidate, actor))) await this.probeRecording(candidate);
    return this.serial(async () => {
      const room = this.access(actor, roomId);
      let participant = room.bySubject.get(actor.subject);
      if (participant?.externalSession) throw denied();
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
    });
    jwt.addGrant({ room: ROOM_PREFIX + room.id, roomJoin: true, ...permissions(participant.role) });
    const token = await jwt.toJwt();
    const joinedRoster = participant.externalSession && participant.leaseUntil <= now;
    participant.leaseUntil = leaseExpiresAt;
    if (joinedRoster) room.onRosterChange?.("admin");
    return { url: this.signalUrl, token, leaseExpiresAt, role: participant.role,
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

  async rosterCredentials(actor: SfuActor, roomId: string, session: string, consent = false): Promise<MeetingSfuCredentials> {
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
          this.rosterPresence.set(participant.id, {
            workspace: room.workspace, roomId: room.id, pass: actor.subject.slice(ROSTER_SUBJECT_PREFIX.length), seen: new Set(),
          });
        }
      }
      return this.mintCredentials(room, participant, actor, consent);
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
    this.retireRoster(target.id, this.now());
    room.bySubject.delete(target.memberSubject);
    room.participants.delete(target.id);
  }

  dropRoster(workspace: string, roomId: string, subject: string) {
    return this.serial(async () => {
      const room = this.rooms.get(roomId);
      if (!room?.managed || room.workspace !== workspace) return;
      const target = room.bySubject.get(subject);
      if (target?.externalSession) await this.removeRoster(room, target);
    });
  }

  endRoster(workspace: string, roomId: string) {
    return this.serial(async () => {
      const room = this.rooms.get(roomId);
      if (room?.managed && room.workspace === workspace) await this.upstream(() => this.closeRoom(room));
    });
  }

  kick(actor: SfuActor, roomId: string, identity: string) {
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      const target = room.participants.get(identity);
      if (!target || target.role === "host") throw denied();
      target.revoked = true;
      target.leaseUntil = 0;
      await this.upstream(() => this.dropParticipant(room, target));
    });
  }

  stopPublishing(actor: SfuActor, roomId: string, identity: string) {
    return this.serial(async () => {
      const room = this.access(actor, roomId, true);
      if (room.managed) throw denied();
      const target = room.participants.get(identity);
      if (!target || target.role === "host" || target.revoked) throw denied();
      target.role = "listener";
      // 关闭旧身份正在协商的连接，防止旧发布授权与上游权限更新并发。
      target.closeSignal?.();
      try {
        await this.upstream(() => this.ignoreNotFound(() => this.admin.updateParticipant(
          ROOM_PREFIX + roomId, target.id, { permission: permissions("listener") },
        )));
      } catch (error) {
        await this.dropParticipant(room, target).catch(() => undefined);
        throw error;
      }
    });
  }

  end(actor: SfuActor, roomId: string) {
    return this.serial(async () => {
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

  async authorizeSignal(token: string): Promise<SignalLease | undefined> {
    // 重连是恢复的关键路径：若启动恢复失败，信令准入主动触发重试而非静止等待。
    await this.ensureInitialize().catch(() => undefined);
    if (!this.ready) return;
    try {
      const { payload } = await jwtVerify(token, this.verifyKey, {
        algorithms: ["HS256"], issuer: this.config.key, requiredClaims: ["sub", "exp"], currentDate: new Date(this.now()),
      });
      const grant = payload.video as VideoGrant | undefined;
      if (grant?.roomJoin !== true || !grant.room?.startsWith(ROOM_PREFIX) || !payload.sub) return;
      const roomId = grant.room.slice(ROOM_PREFIX.length);
      const participant = this.rooms.get(roomId)?.participants.get(payload.sub);
      const lease: SignalLease = {
        roomId,
        identity: payload.sub,
        publisher: grant.canPublish !== false || Boolean(grant.canPublishSources?.length),
        microphoneOnly: Boolean(participant?.externalSession),
        screenOnly: participant?.role === "cohost",
      };
      return this.findLease(lease) ? lease : undefined;
    } catch {
      return undefined;
    }
  }

  private findLease({ roomId, identity, publisher }: SignalLease): SfuParticipant | undefined {
    const room = this.rooms.get(roomId);
    if (!room || room.closing || room.expiresAt <= this.now()) return;
    // 名册服务重接线完成前信令同样不放行：持有效旧票重连的通道与取新票同等受控。
    if (room.needsRewire) return;
    const participant = room.participants.get(identity);
    if (!participant || participant.revoked || participant.pendingRemoval || participant.leaseUntil <= this.now()
      || (participant.role === "listener" && publisher)) return;
    if ((room.managed && room.recordingInterrupted) || (room.recording && !participant.recordingConsent)) return;
    if (room.locked && (participant.externalSession || participant.role === "cohost") && !participant.entered) return;
    return participant;
  }

  attachSignal(lease: SignalLease, close: () => void): (() => void) | undefined {
    const participant = this.findLease(lease);
    if (!participant) return;
    participant.entered = true;
    participant.closeSignal?.();
    participant.closeSignal = close;
    return () => {
      if (participant.closeSignal === close) participant.closeSignal = undefined;
    };
  }

  close(): void {
    if (this.ticker) clearInterval(this.ticker);
  }
}
