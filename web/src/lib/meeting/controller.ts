import { RecoveryWindow } from "./recovery-window";
import { meetingRuntime } from "../i18n/meeting-runtime";
import type { EdgeOptions, EdgeState, MeetingEdgeLike } from "./edge";
import type { MeetingIce } from "./ice";
import {
  meetingErrorCode,
  meetingErrorMessage,
  type MeetingRoom,
  type MeetingRoute,
  type MeetingRpc,
  type MeetingSdpRow,
  type MeetingSnapshot,
} from "./rpc";
import { MEETING_SOURCES, sha256Hex, type MeetingSource } from "./sdp";

/**
 * Web 会议状态机：复用原生 V1 网状房间（069-native-meeting.surql）与原生 actor 的节奏
 *（较小 join_id 发起、首轮 Direct、失败后 Relay、35s 协商超时、分档续租）。
 * 会议授权以服务端快照为准：房间结束、本端被移出或请求被拒都立即关闭所有边并回调释放设备。
 */
// 心跳节奏分档：信令活跃期（入会热身、建边协商、断边重试）1.5s 保证媒体延迟；
// 稳态 10s——renew 返回快照，支持捎带的协议单请求预算 6/min/人。
// 45s 租约对 10s 间隔容忍连续多次失败，慢网与冻结自愈语义不变。
export const TICK_MS = 1500;
export const STEADY_TICK_MS = 10_000;
export const WARMUP_MS = 15_000;
export const ATTEMPT_TTL_MS = 35_000;
const REJOIN_DIRECT_MS = 2_000;
const RECENT_RELAY_MS = 150_000;
export const EDGE_RETRY_MS = 15_000;
// A long confirmed renewal gap, not an inference of physical network state.
const RECOVERY_RENEW_GAP_MS = 25_000;
export const RELAY_RETRY_MS = 2000;
export const ICE_REFRESH_MARGIN_MS = 60_000;
export const MAX_PEERS = 3;

export type MeetingPhase = "idle" | "joining" | "live" | "ended" | "left" | "removed" | "failed";

export type PeerStatus = "waiting" | "connecting" | "direct" | "relay" | "failed";

export type MeetingPeerView = {
  reconnecting?: boolean;
  member: string;
  joinId: string;
  status: PeerStatus;
  chat: boolean;
  tracks: Partial<Record<MeetingSource, MediaStreamTrack>>;
};

export type ChatEntry = {
  id: number;
  member: string;
  self: boolean;
  text: string;
  at: number;
};

export type MeetingView = {
  absent?: { member: string; reconnecting: boolean }[];
  media?: MeetingSnapshot["media"];
  handoffReady?: boolean;
  phase: MeetingPhase;
  room: MeetingRoom | null;
  localJoin: string | null;
  localMember: string | null;
  isHost: boolean;
  peers: MeetingPeerView[];
  overflow: number;
  memberCount?: number;
  chat: ChatEntry[];
  error: string | null;
  /** 主持人快照捎带的等候室摘要；存在时等候室面板不再独立轮询。 */
  hostGuests?: MeetingSnapshot["host_guests"];
};

export type MeetingControllerDeps = {
  rpc: MeetingRpc;
  fetchIce(): Promise<MeetingIce>;
  createEdge(options: EdgeOptions): MeetingEdgeLike;
  localTrack(source: MeetingSource): MediaStreamTrack | null;
  randomId(): string;
  now?: () => number;
  /** 进入任一终态（离会 / 散会 / 被移出 / 失败）时调用，用于立即释放本地设备。 */
  onTerminated?: (phase: MeetingPhase) => void;
  autoTick?: boolean;
  releaseForHandoff?: () => Promise<void>;
  acknowledgeHandoff?: (room: string, join: string, generation: number) => Promise<unknown>;
  authorizationLeaseMs?: number;
  onMeshLease?: (seatUntil: number, stopAt: number) => void;
  onAuthorizationLost?: (reason: "speechRevoked" | "speechUnconfirmed") => void;
  recoverV1Seat?: boolean;
  deferPageExit?(room: MeetingRoom, join: string, attempt: number): boolean;
  /** 心跳节奏覆盖（测试压缩时间用）；缺省 fast 1.5s / steady 10s / warmup 15s。 */
  intervals?: { fastMs?: number; steadyMs?: number; warmupMs?: number };
};

type EdgeEntry = {
  edge: MeetingEdgeLike;
  attempt: number;
  nonce: string;
  offerHash: string | null;
  startedAt: number;
  answered: boolean;
  chat: boolean;
  tracks: Partial<Record<MeetingSource, MediaStreamTrack>>;
};

type PeerEntry = {
  member: string;
  joinId: string;
  lastAttempt: number;
  lastRoute: MeetingRoute | null;
  retryAt: number;
  edge: EdgeEntry | null;
  failed: boolean;
  recoveringRelay: boolean;
  leavingUntil?: number;
  everConnected: boolean;
  unfinishedOffer: boolean;
  fastRecoveryUsed: boolean;
  fastRecoveryPending: boolean;
  relayCheckUntil?: number;
};

const RENEW_INTERRUPTED = Symbol();
const MAX_CHAT_HISTORY = 200;

export class MeetingController {
  #deps: MeetingControllerDeps;
  #now: () => number;
  #listeners = new Set<(view: MeetingView) => void>();
  #phase: MeetingPhase = "idle";
  #snapshot: MeetingSnapshot | null = null;
  #lastSeatAck = 0;
  #pendingRecovery?: number;
  #recoveryEpochs = new Map<string, number>();
  #lastWake = 0;
  #localJoin: string | null = null;
  #peers = new Map<string, PeerEntry>();
  #recovery = new RecoveryWindow();
  #recentMedia = new Map<string, number>();
  #wakePending = false;
  #interruptRenew?: () => void;
  #recentRelay = new Map<string, number>();
  #overflow = 0;
  #chat: ChatEntry[] = [];
  #chatSeq = 0;
  #error: string | null = null;
  #errorTransient = false;
  #ending = false;
  #ice: MeetingIce | null = null;
  #liveStartedAt = 0;
  #answerTimer?: ReturnType<typeof setTimeout>;
  #answerChecks: number[] = [];
  #relayChecks: number[] = [];
  #checkedOffers = new WeakMap<EdgeEntry, number>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #leaseTimer: ReturnType<typeof setTimeout> | null = null;
  #ticking = false;
  #handoff?: {generation: number; released: Promise<void>; busy: boolean; acknowledged: boolean};
  #meshActive() { return this.#phase === "live" && (!this.#snapshot?.media || this.#snapshot.media.topology === "mesh"); }

  constructor(deps: MeetingControllerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  get view(): MeetingView {
    const snapshot = this.#snapshot;
    const localMember = this.#localMember();
    return {
      phase: this.#phase,
      absent: this.#recovery.notices(this.#now()),
      room: snapshot?.room ?? null,
      media: snapshot?.media,
      handoffReady: this.#handoff?.acknowledged,
      localJoin: this.#localJoin,
      localMember,
      isHost: snapshot !== null && localMember !== null && snapshot.room.host === localMember,
      peers: [...this.#peers.values()].map((peer) => ({
        member: peer.member,
        joinId: peer.joinId,
        status: peerStatus(peer),
        reconnecting: this.#recovering(peer),
        chat: peer.edge?.chat === true && peer.edge.edge.chatOpen,
        tracks: { ...(peer.edge?.tracks ?? {}) },
      })),
      overflow: this.#overflow,
      memberCount: snapshot?.members.length,
      chat: [...this.#chat],
      error: this.#error,
      hostGuests: snapshot?.host_guests,
    };
  }

  subscribe(listener: (view: MeetingView) => void): () => void {
    this.#listeners.add(listener);
    listener(this.view);
    return () => this.#listeners.delete(listener);
  }

  async create(): Promise<void> {
    const joinId = this.#deps.randomId();
    await this.#enter(() => this.#deps.rpc.create(joinId), joinId);
  }

  async join(code: string, resume?: { join: string; attempt: number }): Promise<void> {
    if (this.#phase !== "idle") throw new Error(meetingRuntime().alreadyJoined);
    if (resume && this.#deps.recoverV1Seat) {
      // 同一页面刷新后继续原席位，信令序号须超过刷新前的水位。
      const requested = this.#now();
      const saved = await this.#deps.rpc.join(code.trim(), resume.join).catch(error => {
        if (meetingErrorCode(error) !== "conflict") throw error;
        return null;
      });
      if (saved) {
        await this.#enter(() => Promise.resolve(saved), resume.join, requested, resume.attempt);
        return;
      }
    }
    const joinId = this.#deps.randomId();
    await this.#enter(() => this.#deps.rpc.join(code.trim(), joinId), joinId);
  }

  async attach(snapshot: MeetingSnapshot, authorizedAt: number): Promise<void> {
    await this.#enter(() => Promise.resolve(snapshot), snapshot.local_join ?? "", authorizedAt);
  }

  async invite(memberKeys: string[]): Promise<string[]> {
    const room = this.#snapshot?.room;
    if (!room || this.#phase !== "live") return [];
    const result = await this.#deps.rpc.invite(room.id, memberKeys, this.#localJoin ?? undefined);
    return result.invited;
  }

  /** 本地媒体源变化（开关摄像头 / 共享屏幕）时替换所有边上的发送轨道，不重新协商。 */
  async setLocalTrack(source: MeetingSource, track: MediaStreamTrack | null): Promise<void> {
    await Promise.allSettled(
      [...this.#peers.values()].flatMap((peer) => (peer.edge ? [peer.edge.edge.setTrack(source, track)] : [])),
    );
  }

  /** 返回送达的边数；原生客户端的会议边没有 chat-v1 通道，不计入。 */
  sendChat(text: string): number {
    const trimmed = text.trim();
    if (!trimmed || this.#phase !== "live") return 0;
    let delivered = 0;
    for (const peer of this.#peers.values()) {
      if (peer.edge?.edge.sendChat(trimmed)) delivered++;
    }
    this.#pushChat(this.#localMember() ?? "", true, trimmed);
    return delivered;
  }

  async leave(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (this.#deps.recoverV1Seat && this.#phase === "live") {
      for (const peer of this.#peers.values()) peer.edge?.edge.notifyLeave?.();
    }
    if (!this.#terminate("left")) return;
    if (room && joinId) await this.#deps.rpc.leave(room.id, joinId).catch(() => undefined);
  }

  /** 关闭标签页：同步释放设备与连接，离会信令尽力发送，异常退出由服务端租约收敛。 */
  leaveOnUnload(): void {
    const room = this.#snapshot?.room;
    const attempt = Math.max(0, ...[...this.#peers.values()].map(p => p.lastAttempt));
    if (room && this.#phase === "live" && this.#localJoin && this.#deps.recoverV1Seat &&
        this.#deps.deferPageExit?.(room, this.#localJoin, attempt)) {
      for (const peer of this.#peers.values()) peer.edge?.edge.notifyLeave?.();
      this.#terminate("left");
      return;
    }
    void this.leave();
  }

  async end(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (!room || !joinId || !this.view.isHost) return;
    this.#ending = true;
    try {
      await this.#deps.rpc.end(room.id, joinId);
    } catch (error) {
      this.#ending = false;
      this.#error = meetingErrorMessage(error);
      this.#errorTransient = false;
      this.#emit();
      return;
    }
    this.#terminate("ended");
  }

  #checkingExit(peer: PeerEntry): boolean {
    return (peer.leavingUntil ?? 0) > this.#now();
  }

  #recovering(peer: PeerEntry): boolean {
    return !!this.#deps.recoverV1Seat && !this.#checkingExit(peer) && peer.edge?.edge.state !== "connected" &&
      (peer.failed || this.#recentMedia.has(peer.member));
  }

  wake(networkRestored = false): void {
    const now = this.#now();
    if (this.#phase !== "live") return;
    if (networkRestored && this.#deps.recoverV1Seat) {
      if (now - this.#lastSeatAck >= RECOVERY_RENEW_GAP_MS) this.#markRecovery();
      if (now - this.#lastWake < 500) return;
      if (this.#ticking) {
        this.#wakePending = true;
        this.#interruptRenew?.();
        return;
      }
    } else if (now - Math.max(this.#lastWake, this.#lastSeatAck) < STEADY_TICK_MS) return;
    this.#lastWake = now;
    void this.tick().finally(() => this.#scheduleTick());
  }

  async tick(): Promise<void> {
    if (this.#ticking || this.#phase !== "live") return;
    this.#ticking = true;
    // 访客授权死线自心跳 RPC 开始计时：慢 RPC 占用预算，先记起点再请求。
    const started = this.#now();
    try {
      await this.#refreshSnapshot();
      if (this.#phase === "live" && this.#deps.authorizationLeaseMs) this.#setAuthorizationDeadline(started);
      if (this.#phase !== "live") return;
      if (!this.#meshActive()) return;
      await this.#ensureIce();
      if (!this.#meshActive()) return;
      await this.#pollOffers();
      if (this.#phase !== "live") return;
      await this.#pollAnswers();
      if (this.#phase !== "live") return;
      this.#expireAttempts();
      await this.#startOffers();
      this.#clearTransientError();
    } catch (error) {
      this.#handleError(error);
    } finally {
      this.#ticking = false;
      if (this.#wakePending) {
        this.#wakePending = false;
        if (this.#lastSeatAck <= started) this.wake(true);
      }
      this.#emit();
    }
  }

  async #enter(open: () => Promise<MeetingSnapshot>, joinId: string, authorizedAt = this.#now(), previousAttempt = 0): Promise<void> {
    if (this.#phase !== "idle") throw new Error(meetingRuntime().alreadyJoined);
    this.#phase = "joining";
    this.#emit();
    try {
      const snapshot = await open();
      const local = snapshot.local_join ?? joinId;
      if (!local || !snapshot.members.some((m) => m.join_id === local)) throw new Error(meetingRuntime().noLocalMember);
      this.#localJoin = local;
      this.#liveStartedAt = this.#now();
      this.#lastSeatAck = this.#liveStartedAt;
      this.#phase = "live";
      this.#applySnapshot(snapshot, authorizedAt);
      for (const peer of this.#peers.values()) {
        if (this.#isOfferer(peer)) peer.lastAttempt = previousAttempt;
      }
      if (this.#deps.authorizationLeaseMs) this.#setAuthorizationDeadline(authorizedAt);
      if (this.#meshActive()) this.#ice = await this.#deps.fetchIce().catch(() => null);
    } catch (error) {
      this.#error = meetingErrorMessage(error);
      this.#terminate("failed");
      throw error;
    }
    this.#emit();
    if (this.#deps.autoTick !== false && this.#phase === "live") {
      void this.tick();
      this.#scheduleTick();
    }
  }

  /** 自适应心跳：信令活跃期快走保证媒体建立延迟，稳态慢走守住请求预算。 */
  #signalingActive(): boolean {
    const now = this.#now();
    if (now - this.#liveStartedAt < (this.#deps.intervals?.warmupMs ?? WARMUP_MS)) return true;
    if (!this.#meshActive()) return false;
    const gap = now - this.#lastSeatAck;
    if (this.#deps.recoverV1Seat && gap >= 12_000 && gap < 150_000) return true;
    for (const peer of this.#peers.values()) {
      if (this.#recovering(peer) && now - (this.#recentMedia.get(peer.member) ?? 0) < 60_000) return true;
      if (!peer.edge) {
        if (!peer.failed) return true;
      } else {
        if (peer.edge.edge.state !== "connected") return true;
        if (peer.edge.offerHash && !peer.edge.answered) return true;
      }
      if (peer.retryAt > now) return true;
    }
    return false;
  }

  #scheduleTick(): void {
    if (this.#deps.autoTick === false || this.#phase !== "live") return;
    if (this.#timer) clearTimeout(this.#timer);
    const checkingExit = [...this.#peers.values()].some(p => this.#checkingExit(p));
    const normal = checkingExit ? 900 : this.#recovery.interval(this.#now()) ?? (this.#signalingActive()
      ? (this.#deps.intervals?.fastMs ?? TICK_MS)
      : (this.#deps.intervals?.steadyMs ?? STEADY_TICK_MS));
    // 旧中继提议的应答与新提议可能交错。只提前现有串行心跳，不另开轮询。
    const now = this.#now();
    this.#relayChecks = this.#relayChecks.filter(at => now - at < 90_000);
    const pendingRelay = () => !this.#ending && this.#meshActive() &&
      this.#relayChecks.length < 3 && [...this.#peers.values()].some(peer =>
        (peer.relayCheckUntil ?? 0) > this.#now() && peer.lastRoute === "relay" &&
        peer.edge && this.#recovering(peer) && (!this.#isOfferer(peer) || !peer.edge.answered));
    const early = !checkingExit && normal > 500 && pendingRelay();
    const delay = early ? 500 : normal;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (early && !pendingRelay()) {
        this.#scheduleTick();
        return;
      }
      if (early) this.#relayChecks.push(this.#now());
      void this.tick().finally(() => this.#scheduleTick());
    }, delay);
  }

  #setAuthorizationDeadline(started: number): void {
    const lease = this.#deps.authorizationLeaseMs;
    if (!lease) return;
    if (this.#leaseTimer) clearTimeout(this.#leaseTimer);
    const remaining = started + lease - this.#now();
    const expire = () => {
      this.#deps.onAuthorizationLost?.("speechUnconfirmed");
      this.#terminate("removed");
    };
    if (remaining <= 0) expire();
    else this.#leaseTimer = setTimeout(expire, remaining);
  }

  #markRecovery(): void {
    if (this.#deps.recoverV1Seat && this.#phase === "live" && !this.#ending) {
      const local = this.#localJoin;
      if (local) this.#pendingRecovery ??= this.#recoveryEpochs.get(local) ?? 0;
    }
  }

  // V1 的 snapshot 不续租。每轮用 renew 返回的快照更新成员，不额外发请求。
  async #refreshSnapshot(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (!room || !joinId) return;
    let snapshot: MeetingSnapshot;
    let requested = this.#now();
    const recovery = this.#pendingRecovery;
    try {
      const renewal = this.#deps.rpc.renew(room.id, joinId, recovery);
      if (!this.#deps.recoverV1Seat) snapshot = await renewal;
      else {
        // 仅幂等续租允许超时后重试。迟到的快照不能覆盖新席位，join 始终串行。
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          snapshot = await Promise.race([renewal, new Promise<never>((_, reject) => {
            this.#interruptRenew = () => reject(RENEW_INTERRUPTED);
            timer = setTimeout(this.#interruptRenew, 5_000);
          })]);
        } finally {
          this.#interruptRenew = undefined;
          clearTimeout(timer);
        }
      }
    } catch (error) {
      // V1 短睡期间席位可能已被同伴清扫。只对短时中断重新走正常入会授权。
      const gap = this.#now() - this.#lastSeatAck;
      const code = meetingErrorCode(error);
      if (code === "denied" && this.#phase === "live") {
        this.#deps.onAuthorizationLost?.("speechRevoked");
        this.#terminate("removed");
        return;
      }
      if (error === RENEW_INTERRUPTED || code === "unknown" || code === "unavailable") this.#markRecovery();
      if (!this.#deps.recoverV1Seat || this.#phase !== "live" || this.#ending ||
          gap < 35_000 || gap > 150_000 || (code !== "expired" && code !== "not_found")) throw error;
      const next = this.#deps.randomId();
      requested = this.#now();
      try {
        snapshot = await this.#deps.rpc.join(room.code, next);
      } catch (cause) {
        if (meetingErrorCode(cause) !== "denied" || this.#phase !== "live") throw cause;
        this.#deps.onAuthorizationLost?.("speechRevoked");
        this.#terminate("removed");
        return;
      }
      if (this.#phase !== "live" || this.#ending) {
        await this.#deps.rpc.leave(room.id, next).catch(() => undefined);
        return;
      }
      for (const peer of this.#peers.values()) peer.edge?.edge.close();
      this.#peers.clear();
      this.#recoveryEpochs.clear();
      this.#pendingRecovery = undefined;
      this.#localJoin = next;
      this.#liveStartedAt = this.#now();
    }
    this.#lastSeatAck = this.#now();
    if (this.#phase !== "live") return;
    if (recovery === this.#pendingRecovery && snapshot.room.id === room.id && snapshot.room.status === "open" &&
        snapshot.workspace === this.#snapshot?.workspace && snapshot.local_join === joinId &&
        snapshot.members.some(m => m.join_id === joinId)) this.#pendingRecovery = undefined;
    this.#applySnapshot(snapshot, requested);
  }

  #applySnapshot(snapshot: MeetingSnapshot, requested: number): void {
    const local = this.#localJoin;
    if (snapshot.room.status !== "open") {
      this.#terminate("ended");
      return;
    }
    if (!local || !snapshot.members.some((m) => m.join_id === local)) {
      this.#deps.onAuthorizationLost?.("speechRevoked");
      this.#terminate("removed");
      return;
    }
    const previousMembers = this.#snapshot?.members ?? [];
    const sameScope = this.#snapshot?.workspace === snapshot.workspace && this.#snapshot.room.id === snapshot.room.id &&
      this.#snapshot.local_join === local && snapshot.local_join === local;
    if (!sameScope) this.#recoveryEpochs.clear();
    const previous = this.#snapshot?.media;
    // 撤销与终态优先；过期的媒体快照不能把已升级的房间退回网状连接。
    if (previous && (!snapshot.media || snapshot.media.generation < previous.generation ||
      (previous.topology === "sfu" && snapshot.media.generation === previous.generation && snapshot.media.topology !== "sfu"))) return;
    this.#snapshot = snapshot;
    if (!this.#meshActive() && snapshot.media) {
      for (const peer of this.#peers.values()) { const edge = peer.edge; peer.edge = null; edge?.edge.close(); }
      this.#peers.clear();
      this.#recoveryEpochs.clear();
      this.#overflow = 0;
      const generation = snapshot.media.generation;
      if (this.#handoff?.generation !== generation) this.#handoff = { generation, released: this.#deps.releaseForHandoff?.() ?? Promise.resolve(), busy: false, acknowledged: false };
      const handoff = this.#handoff;
      // 启录须由主持人的现行成员请求最终确认；访客成为最后一个确认者时不得代启。
      const hostFinalizes = snapshot.media.topology === "switching" && snapshot.members.some(m => m.join_id === local && m.member === snapshot.room.host);
      if (!handoff.busy && (!handoff.acknowledged || hostFinalizes) && this.#deps.acknowledgeHandoff) {
        handoff.busy = true;
        void handoff.released.then(async () => {
          if (this.#phase !== "live" || this.#handoff !== handoff) return;
          await this.#deps.acknowledgeHandoff?.(snapshot.room.id, local, generation);
          handoff.acknowledged = true; this.#emit();
        }).catch(() => { /* 后续有效快照重试确认；不恢复旧媒体。 */ }).finally(() => { handoff.busy = false; });
      }
      return;
    }
    this.#handoff = undefined;
    // Use the server's relative lifetime, charged from request start. A V1
    // reconnect can replace the 45s seat; never transmit while it is missing.
    const seat = snapshot.members.find(m => m.join_id === local)!;
    const remaining = (seat.lease_expires_unix - snapshot.server_unix) * 1000;
    this.#deps.onMeshLease?.(requested + remaining, requested + 60_000);
    const others = snapshot.members
      .filter((m) => m.join_id !== local)
      .sort((a, b) => (a.join_id < b.join_id ? -1 : 1));
    const visible = others.slice(0, MAX_PEERS);
    this.#overflow = others.length - visible.length;
    const now = this.#now();
    for (const [member, at] of this.#recentMedia) {
      if (now - at > RECENT_RELAY_MS) this.#recentMedia.delete(member);
    }
    for (const [member, at] of this.#recentRelay) {
      if (now - at > RECENT_RELAY_MS) this.#recentRelay.delete(member);
    }
    const keep = new Set(visible.map((m) => m.join_id));
    for (const [joinId, peer] of this.#peers) {
      if (peer.edge?.edge.state === "connected" && this.#deps.recoverV1Seat) this.#recentMedia.set(peer.member, now);
      if (keep.has(joinId) && peer.edge?.edge.state === "connected" && peer.lastRoute === "relay" && this.#deps.recoverV1Seat) {
        this.#recentRelay.set(peer.member, now);
      }
      if (!keep.has(joinId)) {
        if (this.#deps.recoverV1Seat && !others.some((m) => m.member === peer.member)) {
          const prior = previousMembers.find((m) => m.join_id === joinId);
          const expired = !this.#checkingExit(peer) && !!prior && prior.lease_expires_unix > 0 &&
            prior.lease_expires_unix <= snapshot.server_unix && this.#recentMedia.has(peer.member);
          this.#recovery.missing(peer.member, expired, now);
          if (!expired) this.#recentMedia.delete(peer.member);
        }
        const old = peer.edge;
        peer.edge = null;
        old?.edge.close();
        this.#peers.delete(joinId);
      }
    }
    for (const member of others) this.#recovery.present(member.member);
    for (const member of visible) {
      if (!this.#peers.has(member.join_id)) {
        this.#peers.set(member.join_id, {
          member: member.member,
          joinId: member.join_id,
          lastAttempt: 0,
          lastRoute: null,
          retryAt: 0,
          edge: null,
          failed: false,
          recoveringRelay: this.#recentRelay.has(member.member),
          everConnected: false,
          unfinishedOffer: false,
          fastRecoveryUsed: false,
          fastRecoveryPending: false,
        });
      }
    }
    if (this.#deps.recoverV1Seat && snapshot.local_join === local) this.#applyRecoveryEpochs(snapshot, local);
  }

  #applyRecoveryEpochs(snapshot: MeetingSnapshot, local: string): void {
    if (!Array.isArray(snapshot.recovery_epochs)) return;
    const known = new Set([local, ...this.#peers.keys()]);
    for (const id of this.#recoveryEpochs.keys()) if (!known.has(id)) this.#recoveryEpochs.delete(id);
    const changed = new Set<string>();
    for (const value of snapshot.recovery_epochs) {
      if (!value || !known.has(value.join_id) || !Number.isSafeInteger(value.epoch) || value.epoch < 0) continue;
      const prior = this.#recoveryEpochs.get(value.join_id);
      if (prior === undefined) this.#recoveryEpochs.set(value.join_id, value.epoch);
      else if (value.epoch > prior) {
        this.#recoveryEpochs.set(value.join_id, value.epoch);
        changed.add(value.join_id);
      }
    }
    for (const peer of this.#peers.values()) {
      if (!changed.has(local) && !changed.has(peer.joinId)) continue;
      if (peer.everConnected && this.#recovering(peer)) peer.relayCheckUntil = this.#now() + 6000;
      if (!this.#isOfferer(peer) || !peer.everConnected || this.#checkingExit(peer) || peer.fastRecoveryUsed) continue;
      const entry = peer.edge;
      const pending = entry && entry.edge.state !== "connected" && !!entry.offerHash && !entry.answered;
      const backingOff = !entry && peer.failed && peer.unfinishedOffer && peer.retryAt > this.#now();
      if (!pending && !backingOff) continue;
      // Coalesce both endpoints' recovery epochs until this edge actually reconnects.
      // Invalidate the old negotiation before consuming answers from this renewal.
      peer.fastRecoveryUsed = true;
      peer.fastRecoveryPending = true;
      peer.edge = null;
      entry?.edge.close();
      peer.retryAt = this.#now();
    }
  }

  async #ensureIce(): Promise<void> {
    if (this.#ice && this.#ice.expiresAtMs - this.#now() > ICE_REFRESH_MARGIN_MS) return;
    this.#ice = await this.#deps.fetchIce().catch(() => this.#ice);
  }

  #isOfferer(peer: PeerEntry): boolean {
    return this.#localJoin !== null && this.#localJoin < peer.joinId;
  }

  #nextRoute(peer: PeerEntry): MeetingRoute | null {
    if (peer.lastRoute === null) return "direct";
    const relay = (this.#ice?.relay.length ?? 0) > 0;
    if (peer.lastRoute === "direct" && relay) return "relay";
    if (peer.lastRoute === "relay" && relay) return "relay";
    return "direct";
  }

  #newEdge(peer: PeerEntry, role: "offerer" | "answerer", route: MeetingRoute): EdgeEntry {
    const ice = this.#ice;
    const entry: EdgeEntry = {
      edge: null as unknown as MeetingEdgeLike,
      attempt: 0,
      nonce: "",
      offerHash: null,
      startedAt: this.#now(),
      answered: false,
      chat: false,
      tracks: {},
    };
    entry.edge = this.#deps.createEdge({
      role,
      route,
      iceServers: route === "relay" ? (ice?.relay ?? []) : (ice?.direct ?? []),
      localTrack: (source) => this.#deps.localTrack(source),
      events: {
        onState: (state: EdgeState) => {
          if (peer.edge !== entry) return;
          if (this.#deps.recoverV1Seat && !this.#checkingExit(peer) && this.#recentMedia.has(peer.member) &&
              (state === "connecting" || state === "failed")) {
            if (this.#recovery.interrupt(peer.member, this.#now())) this.#scheduleTick();
          }
          if (state === "failed") this.#failEdge(peer);
          if (state === "connected") {
            if (this.#deps.recoverV1Seat) this.#recentMedia.set(peer.member, this.#now());
            peer.leavingUntil = undefined;
            this.#recovery.connected(peer.member);
            peer.recoveringRelay = false;
            peer.everConnected = true;
            peer.relayCheckUntil = undefined;
            peer.fastRecoveryUsed = false;
            peer.fastRecoveryPending = false;
            peer.unfinishedOffer = false;
            if (route === "relay" && this.#deps.recoverV1Seat) this.#recentRelay.set(peer.member, this.#now());
            else this.#recentRelay.delete(peer.member);
            this.#clearTransientError();
          }
          this.#emit();
        },
        onTrack: (source, track) => {
          if (peer.edge !== entry) return;
          entry.tracks[source] = track;
          track.addEventListener("ended", () => {
            if (entry.tracks[source] === track) delete entry.tracks[source];
            this.#emit();
          });
          this.#emit();
        },
        onLeave: () => {
          if (peer.edge !== entry || !this.#deps.recoverV1Seat || peer.leavingUntil) return;
          // 离会提示仅触发短时核对。刷新、迟到消息均不能代替席位快照。
          peer.leavingUntil = this.#now() + 6500;
          this.#scheduleTick();
          this.#emit();
        },
        onChatOpen: () => {
          entry.chat = true;
          this.#emit();
        },
        onChat: (text) => {
          if (peer.edge === entry) this.#pushChat(peer.member, false, text);
        },
      },
    });
    return entry;
  }

  async #startOffers(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (!room || !joinId) return;
    for (const peer of this.#peers.values()) {
      if (!this.#meshActive() || this.#peers.get(peer.joinId) !== peer || !this.#isOfferer(peer) || peer.edge || this.#now() < peer.retryAt) continue;
      const route = this.#nextRoute(peer);
      if (!route) continue;
      const attempt = peer.lastAttempt + 1;
      const fastRecovery = peer.fastRecoveryPending;
      peer.fastRecoveryPending = false;
      let entry: EdgeEntry;
      try { entry = this.#newEdge(peer, "offerer", route); }
      catch (error) {
        if (!fastRecovery) throw error;
        peer.lastRoute = route;
        this.#failEdge(peer);
        continue;
      }
      peer.edge = entry;
      peer.lastAttempt = attempt;
      peer.lastRoute = route;
      peer.failed = false;
      peer.unfinishedOffer = false;
      try {
        const offer = await entry.edge.createOffer();
        if (peer.edge !== entry || this.#phase !== "live") return;
        entry.attempt = attempt;
        entry.nonce = this.#deps.randomId();
        entry.offerHash = await sha256Hex(offer);
        entry.startedAt = this.#now();
        if (!this.#meshActive() || peer.edge !== entry) return;
        await this.#deps.rpc.postOffer({
          room: room.id,
          joinId,
          peerJoinId: peer.joinId,
          attempt,
          nonce: entry.nonce,
          route,
          offer,
          offerHash: entry.offerHash,
        });
      } catch (error) {
        if (meetingErrorCode(error) === "rate_limited") {
          peer.lastAttempt = attempt - 1;
          if (fastRecovery) this.#failEdge(peer);
          else {
            peer.edge = null;
            entry.edge.close();
          }
          return;
        }
        this.#failEdge(peer);
      }
    }
  }

  async #pollOffers(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (!room || !joinId) return;
    // 快照捎带信令时零额外请求；旧服务端无该字段才回退独立轮询。
    const piggyback = this.#snapshot?.offers;
    const rows = piggyback ?? await this.#deps.rpc.pollOffers(room.id, joinId);
    for (const row of rows) {
      const peer = this.#peers.get(row.sender_join);
      if (!peer || row.recipient_join !== joinId || this.#isOfferer(peer) || row.answer) continue;
      if (row.attempt <= peer.lastAttempt) continue;
      if (row.route === "relay" && (this.#ice?.relay.length ?? 0) === 0) continue;
      if ((await sha256Hex(row.offer)) !== row.offer_hash || !this.#meshActive() || this.#peers.get(row.sender_join) !== peer) continue;
      const old = peer.edge;
      peer.edge = null;
      old?.edge.close();
      const entry = this.#newEdge(peer, "answerer", row.route);
      peer.edge = entry;
      peer.lastAttempt = row.attempt;
      peer.lastRoute = row.route;
      peer.failed = false;
      entry.attempt = row.attempt;
      entry.nonce = row.nonce;
      entry.offerHash = row.offer_hash;
      try {
        const answer = await entry.edge.acceptOffer(row.offer);
        if (peer.edge !== entry || this.#phase !== "live") return;
        await this.#deps.rpc.postAnswer({
          room: room.id,
          joinId,
          peerJoinId: peer.joinId,
          attempt: row.attempt,
          nonce: row.nonce,
          wireId: row.id,
          route: row.route,
          offerHash: row.offer_hash,
          answer,
          answerHash: await sha256Hex(answer),
        });
        entry.answered = true;
        entry.startedAt = this.#now();
      } catch {
        this.#failEdge(peer);
      }
    }
  }

  async #pollAnswers(): Promise<void> {
    const room = this.#snapshot?.room;
    const joinId = this.#localJoin;
    if (!room || !joinId) return;
    const pending = [...this.#peers.values()].some((p) => p.edge && p.edge.offerHash && !p.edge.answered && this.#isOfferer(p));
    if (!pending) return;
    const rows = this.#snapshot?.answers ?? await this.#deps.rpc.pollAnswers(room.id, joinId);
    for (const row of rows) await this.#acceptAnswer(row, joinId);
    if (this.#snapshot?.answers === undefined) this.#scheduleAnswerCheck(room.id, joinId);
  }

  // 恢复时第一轮查询可能略早于应答落库。仅补读应答，不提前续租或重发 offer。
  // 全会话共享预算，直连一次，中继允许下一轮再补一次，合计滚动 90 秒最多两次。
  #scheduleAnswerCheck(room: string, joinId: string): void {
    if (!this.#deps.recoverV1Seat || this.#deps.autoTick === false || this.#answerTimer ||
        this.#phase !== "live" || this.#ending) return;
    const now = this.#now();
    this.#answerChecks = this.#answerChecks.filter(at => now - at < 90_000);
    if (this.#answerChecks.length >= 2) return;
    const pending = new Set<EdgeEntry>();
    for (const peer of this.#peers.values()) {
      const entry = peer.edge;
      if (entry?.offerHash && !entry.answered && (this.#checkedOffers.get(entry) ?? 0) < (entry.edge.route === "relay" ? 2 : 1) &&
          this.#isOfferer(peer) && this.#recentMedia.has(peer.member) && this.#recovering(peer) &&
          (peer.fastRecoveryUsed || !peer.everConnected)) pending.add(entry);
    }
    if (!pending.size) return;
    const current = (peer: PeerEntry | undefined) => peer?.edge && pending.has(peer.edge) &&
      !peer.edge.answered && this.#recovering(peer) && this.#now() - peer.edge.startedAt < 6000;
    const active = () => this.#phase === "live" && !this.#ending && this.#meshActive() &&
      this.#localJoin === joinId && [...this.#peers.values()].some(current);
    this.#answerTimer = setTimeout(() => {
      this.#answerTimer = undefined;
      if (this.#ticking || !active()) return;
      this.#answerChecks.push(this.#now());
      for (const edge of pending) this.#checkedOffers.set(edge, (this.#checkedOffers.get(edge) ?? 0) + 1);
      void this.#deps.rpc.pollAnswers(room, joinId).then(async rows => {
        for (const row of rows) {
          if (active() && current(this.#peers.get(row.recipient_join))) await this.#acceptAnswer(row, joinId);
        }
      }).catch(() => {
        // 补查可能横跨下一次断网或换席，仍由常规续租和轮询处理错误及终态。
      }).finally(() => this.#emit());
    }, 350);
  }

  async #acceptAnswer(row: MeetingSdpRow, joinId: string): Promise<void> {
    const peer = this.#peers.get(row.recipient_join);
    const entry = peer?.edge;
    if (!peer || !entry || entry.answered || row.sender_join !== joinId) return;
    if (row.attempt !== entry.attempt || row.nonce !== entry.nonce || row.offer_hash !== entry.offerHash) return;
    if (!row.answer || !row.answer_hash || (await sha256Hex(row.answer)) !== row.answer_hash ||
        entry.answered || !this.#meshActive() || this.#localJoin !== joinId || this.#peers.get(peer.joinId) !== peer || peer.edge !== entry) return;
    entry.answered = true;
    try {
      await entry.edge.acceptAnswer(row.answer);
      if (!peer.recoveringRelay) entry.startedAt = this.#now();
    } catch {
      if (peer.edge === entry) this.#failEdge(peer);
    }
  }

  #expireAttempts(): void {
    for (const peer of this.#peers.values()) {
      const entry = peer.edge;
      if (!entry || entry.edge.state === "connected") continue;
      // 新席位必须先发直连。仅发起端在同一成员近期通过中继连通时缩短首次直连等待。
      const fast = peer.recoveringRelay && this.#isOfferer(peer) && peer.lastAttempt === 1 &&
        peer.lastRoute === "direct" && (this.#ice?.relay.length ?? 0) > 0;
      if (this.#now() - entry.startedAt >= (fast ? REJOIN_DIRECT_MS : ATTEMPT_TTL_MS)) this.#failEdge(peer);
    }
  }

  #failEdge(peer: PeerEntry): void {
    const entry = peer.edge;
    peer.unfinishedOffer = !!entry?.offerHash && entry.edge.role === "offerer" && !entry.answered;
    peer.edge = null;
    peer.failed = true;
    entry?.edge.close();
    const relayNext = peer.lastRoute === "direct" && (this.#ice?.relay.length ?? 0) > 0;
    // 首次中继失败可快速再试一次，之后恢复常规退避。
    const retryRelay = peer.recoveringRelay && peer.lastRoute === "relay" && peer.lastAttempt === 2;
    const immediate = relayNext && peer.recoveringRelay && peer.lastAttempt === 1;
    peer.retryAt = this.#now() + (immediate ? 0 : relayNext || retryRelay ? RELAY_RETRY_MS : EDGE_RETRY_MS);
  }

  #handleError(error: unknown): void {
    if (error === RENEW_INTERRUPTED) return;
    const code = meetingErrorCode(error);
    if (code === "not_found" || code === "expired") {
      this.#terminate(code === "expired" ? "ended" : "removed");
      return;
    }
    if (code === "denied" && this.#deps.authorizationLeaseMs) {
      this.#terminate("removed");
      return;
    }
    if (code === "rate_limited" || code === "conflict") return;
    this.#error = meetingErrorMessage(error);
    this.#errorTransient = true;
  }

  /** 轮询或媒体边恢复后撤下上一次瞬时信令错误；散会等操作错误保留。 */
  #clearTransientError(): void {
    if (!this.#errorTransient) return;
    this.#error = null;
    this.#errorTransient = false;
  }

  #terminate(phase: MeetingPhase): boolean {
    if (this.#phase === "left" || this.#phase === "ended" || this.#phase === "removed" || this.#phase === "failed") {
      return false;
    }
    // 主持人散会期间，房间失效 / 本端被移除都是散会本身的结果。
    clearTimeout(this.#answerTimer);
    this.#phase = this.#ending && phase === "removed" ? "ended" : phase;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#leaseTimer) clearTimeout(this.#leaseTimer);
    this.#leaseTimer = null;
    for (const peer of this.#peers.values()) peer.edge?.edge.close();
    this.#peers.clear();
    this.#recovery = new RecoveryWindow();
    this.#pendingRecovery = undefined;
    this.#recoveryEpochs.clear();
    this.#recentMedia.clear();
    this.#recentRelay.clear();
    this.#deps.onTerminated?.(this.#phase);
    this.#emit();
    return true;
  }

  #localMember(): string | null {
    const local = this.#localJoin;
    return this.#snapshot?.members.find((m) => m.join_id === local)?.member ?? null;
  }

  #pushChat(member: string, self: boolean, text: string): void {
    this.#chat = [...this.#chat, { id: ++this.#chatSeq, member, self, text, at: this.#now() }].slice(-MAX_CHAT_HISTORY);
    this.#emit();
  }

  #emit(): void {
    const view = this.view;
    for (const listener of this.#listeners) listener(view);
  }
}

function peerStatus(peer: PeerEntry): PeerStatus {
  const entry = peer.edge;
  if (!entry) return peer.failed ? "failed" : "waiting";
  if (entry.edge.state === "connected") return entry.edge.route === "relay" ? "relay" : "direct";
  return "connecting";
}

export function hasAnyTrack(view: MeetingPeerView): boolean {
  return MEETING_SOURCES.some((source) => view.tracks[source] !== undefined);
}
