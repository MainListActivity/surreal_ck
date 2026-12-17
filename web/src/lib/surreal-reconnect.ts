import { AuthenticationError, NotAllowedError } from "surrealdb";
import type { ConnectionStatus, LiveMessage, LiveTableOptions, StopLiveTable, SurrealConn, SurrealConnectInput } from "./surreal";
import {
  assertWorkspaceConnectionWritable, cancelPendingWriteRetries, inheritWorkspaceWriteState, setWorkspaceWriteLocked,
} from "./surreal";
import { closeSurrealBounded } from "./surreal-close";
import { WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";

const MAX_DELAY = 60_000;
const FAST_RECONNECT_MS = 180_000;
const RENEW_SPREAD_MS = 4_000;
const LIVE_SPACING = 100;
const LIVE_RECOVERY_SPACING = 24;
const FAST_HANDSHAKE_TIMEOUT = 4_000;
const FIRST_REDIAL_MS = [70, 620] as const;
const REDIAL_BACKOFF_MS = [[630, 920], [780, 1_120], [1_200, 2_000], [2_400, 4_000]] as const;
const QUICK_RECOVERY_BUDGET = 2_350; // leave time for scoped auth, subscriptions and readback
const MIN_BUDGETED_GAP = 160;
const DRAIN_POLL = 2_000;
const MAX_OVERLAP_EVENTS = 4_096;
const BULK_PAUSE_LIMIT_MS = 12_000;
const WORKSPACE_WRITE_STATE = "workspace_write_state";

export function reconnectDelay(attempt: number, random: () => number): number {
  const base = Math.min(MAX_DELAY, 1_000 * 2 ** attempt);
  return Math.min(MAX_DELAY, Math.round(base * (0.8 + 0.4 * random())));
}

function spread(from: number, to: number, random: () => number): number {
  return Math.round(from + (to - from) * random());
}

// Connection and individual LIVE retries have independent budgets.
export function redialDelay(attempt: number, elapsed: number, random: () => number): number {
  if (elapsed >= FAST_RECONNECT_MS) return spread(48_000, MAX_DELAY, random);
  if (attempt === 0) return spread(...FIRST_REDIAL_MS, random);
  const [min, max] = REDIAL_BACKOFF_MS[attempt - 1] ?? [6_000, 10_000];
  const remaining = QUICK_RECOVERY_BUDGET - elapsed;
  if (remaining > MIN_BUDGETED_GAP && remaining < max) {
    // Pick from an interval, never clamp all clients to the same instant.
    return spread(Math.min(min, Math.round(remaining * 0.6)), remaining, random);
  }
  return spread(min, max, random);
}

export type ReconnectEnvironment = {
  network?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  page?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  now: () => number;
  random: () => number;
  schedule: (callback: () => void, delay: number) => () => void;
};

function browserEnvironment(): ReconnectEnvironment {
  return {
    network: typeof window === "undefined" ? undefined : window,
    page: typeof document === "undefined" ? undefined : document,
    now: Date.now,
    random: Math.random,
    schedule(callback, delay) {
      const timer = setTimeout(callback, delay);
      return () => clearTimeout(timer);
    },
  };
}

type BulkLivePause = { depth: number; ready: Promise<void> };

type Transport = {
  conn: SurrealConn;
  off: () => void;
  operations: Set<Promise<unknown>>;
  liveTasks: Set<Promise<void>>;
  failedLiveStop?: boolean;
  renewalPending?: boolean;
  closing?: Promise<true>;
};

type LiveEntry = {
  table: string;
  receive: (message: LiveMessage) => void;
  options: LiveTableOptions;
  attempts: number;
  due: number;
  active?: AbortController;
  stop?: StopLiveTable;
  transport?: Transport;
  overlap?: { seen: Set<string>; count: number };
  established: boolean;
  restoringTransport?: boolean;
  resolve: (stop: () => void) => void;
  reject: (error: unknown) => void;
  remove: () => void;
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return decoded && typeof decoded === "object" ? (decoded as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 连接级防线：dbe 实测同一 WSS 用另一库有效票 authenticate 会成功且**静默切库**，
 * 引擎不拦。任何票在进入引擎前必须自证 db/ac 与本连接的 scope 一致；
 * 缺 db、缺 ac、db 不匹配一律拒用——宁可断连，不写错库。
 * 返回违规描述（不含票本身），null 表示一致。
 */
export function tokenScopeViolation(
  token: string,
  scope: { namespace: string; database: string },
): string | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return "token 不是可解析的 JWT";
  const ns = payload.ns;
  if (typeof ns !== "string" || ns.length === 0) return "token 缺少 ns 声明";
  if (ns !== scope.namespace) return "token 的 ns 与连接目标命名空间不一致";
  const db = payload.db;
  if (typeof db !== "string" || db.length === 0) return "token 缺少 db 声明";
  if (db !== scope.database) return `token 的 db 与连接目标库不一致`;
  const ac = payload.ac;
  if (typeof ac !== "string" || ac.length === 0) return "token 缺少 ac 声明";
  return null;
}

/** 不含票、不含声明值之外的错误——进入日志与抛给调用方都安全。 */
function scopeViolationError(detail: string, scope: { namespace: string; database: string }): Error {
  return new Error(`拒绝使用与连接 scope 不符的票据（${detail}；目标 ${scope.namespace}/${scope.database}）`);
}

function rejectedCredentials(error: unknown): boolean {
  if (error instanceof AuthenticationError || error instanceof NotAllowedError) return true;
  return error instanceof Error &&
    /(?:invalid|expired|rejected).{0,24}(?:authenticat|credentials|token|jwt)|(?:authenticat|token|jwt).{0,24}(?:invalid|expired|rejected)|problem with authentication|not authenticated/i.test(error.message);
}

export function createWorkspaceConnection(
  input: SurrealConnectInput,
  factory: () => SurrealConn,
  env = browserEnvironment(),
) {
  const scope = { namespace: input.namespace, database: input.dbName };
  // token 会被 IdP silent refresh 轮换：重连必须用最新 token，否则 session 过期后
  // 任何断线重连都会拿着已失效快照被拒、进入 terminal 断连。proxy 的 authenticate()
  // 是唯一更新入口——外层（App refresh 循环）调它即同时完成在线重签与快照更新。
  let activeToken = input.rawToken;
  const listeners = new Map<string, Set<(...payload: unknown[]) => void>>();
  const entries = new Set<LiveEntry>();
  let status: ConnectionStatus = "connecting";
  let current: Transport | undefined;
  let dialing: Transport | undefined;
  let migrating: Transport | undefined;
  let liveMigration: Promise<void> | undefined;
  let bulk: BulkLivePause | undefined;
  let cancelDrainPoll: (() => void) | undefined;
  let closed = false;
  let terminal = false;
  let started = false;
  let recovering: Transport | undefined;
  let disconnectedAt = 0;
  let reconnectAttempts = 0;
  let reconnectDue = 0;
  let cancelReconnect: (() => void) | undefined;
  let cancelLive: (() => void) | undefined;
  let registering: AbortController | undefined;
  let nextLive = 0;
  let closing: Promise<true> | undefined;
  const unavailable = () => new Error("SurrealDB connection is not available");
  const cancelled = () => new DOMException("SurrealDB connection closed", "AbortError");
  const visible = () => env.page?.visibilityState !== "hidden";
  // Keep just the already scoped, tiny authority hint while hidden; ordinary
  // business LIVE still pauses, and a hidden tab never dials a new transport.
  const isMemberSignal = (entry: LiveEntry) => entry.table === WORKSPACE_MEMBER_RECHECK && !!entry.options.memberSubject;
  const canReceiveLive = (entry: LiveEntry) => visible() || isMemberSignal(entry);
  const transport = () => {
    if (!current) throw unavailable();
    return current.conn;
  };
  function operation<T>(run: (connection: SurrealConn) => Promise<T>): Promise<T> {
    const attempt = current;
    if (!attempt) return Promise.reject(unavailable());
    const result = run(attempt.conn);
    attempt.operations.add(result);
    void result.then(() => attempt.operations.delete(result), () => attempt.operations.delete(result));
    return result;
  }
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function publish(event: string, ...payload: unknown[]) {
    for (const listener of listeners.get(event) ?? []) listener(...payload);
  }

  function changeStatus(next: ConnectionStatus) {
    if (status === next) return;
    status = next;
    publish(next);
  }

  function retire(attempt: Transport): Promise<true> {
    attempt.off();
    attempt.closing ??= closeSurrealBounded(attempt.conn).then(() => true as const);
    return attempt.closing;
  }

  function scheduleReconnect() {
    if (closed || terminal || current || dialing || cancelReconnect || !visible()) return;
    cancelReconnect = env.schedule(() => {
      cancelReconnect = undefined;
      if (!closed && !terminal && visible() && !current && !dialing) void dial();
    }, Math.max(0, reconnectDue - env.now()));
  }

  function backoff() {
    const now = env.now();
    reconnectDue = now + redialDelay(reconnectAttempts++, now - disconnectedAt, env.random);
  }

  function resumeReconnect() {
    if (!visible() || closed || terminal || current || dialing) return;
    const now = env.now();
    if (cancelReconnect && reconnectDue - now <= FIRST_REDIAL_MS[1]) return;
    cancelReconnect?.();
    cancelReconnect = undefined;
    // Online/focus is also a herd event; never turn it into an immediate dial.
    const wakeDelay = spread(...FIRST_REDIAL_MS, env.random);
    reconnectDue = Math.min(reconnectDue > now ? reconnectDue : Infinity, now + wakeDelay);
    scheduleReconnect();
  }

  async function reconnectHandshake<T>(attempt: Transport, work: Promise<T>): Promise<T> {
    if (!started) return work;
    let expired = false;
    let cancel = () => {};
    const elapsed = env.now() - disconnectedAt;
    const timeout = elapsed < FAST_HANDSHAKE_TIMEOUT ? FAST_HANDSHAKE_TIMEOUT : elapsed < 20_000 ? 8_000 : 20_000;
    const guarded = work.finally(() => {
      // Some transports can finish opening after their first close. Never leave
      // that late socket running, even though it can no longer be promoted.
      if (expired) void closeSurrealBounded(attempt.conn);
    });
    try {
      return await Promise.race([guarded, new Promise<never>((_, reject) => {
        cancel = env.schedule(() => {
          expired = true;
          reject(new DOMException("SurrealDB reconnect handshake timed out", "TimeoutError"));
        }, timeout);
      })]);
    } finally {
      cancel();
    }
  }

  function loseConnection(attempt: Transport) {
    if (current !== attempt) return;
    cancelPendingWriteRetries(attempt.conn);
    current = undefined;
    cancelDrainPoll?.();
    cancelDrainPoll = undefined;
    if (migrating) void retire(migrating);
    void retire(attempt);
    pauseLives();
    for (const entry of entries) {
      entry.restoringTransport = entry.established;
      // A failed registration belonged to the retired socket. Give the
      // replacement one attempt now, then keep the per-table failure backoff.
      entry.due = 0;
    }
    nextLive = 0;
    disconnectedAt = env.now();
    backoff();
    changeStatus("reconnecting");
    scheduleReconnect();
  }

  async function dial() {
    const conn = factory();
    inheritWorkspaceWriteState(conn, workspaceConnection);
    const attempt: Transport = { conn, operations: new Set(), liveTasks: new Set(), off: conn.subscribe("disconnected", () => loseConnection(attempt)) };
    dialing = attempt;
    let authenticating = false;
    const stillDialing = () => dialing === attempt && !closed && visible();
    try {
      await reconnectHandshake(attempt, conn.connect(input.url, { reconnect: false, pingInterval: 30_000, pongTimeout: 30_000 }));
      if (!stillDialing()) return;
      // token 自带 ns/db scope；不做认证前 use()——guest 被禁用时 USE RPC 不可认证前调用。
      // 下方 scope 防线仍逐票核对 db/ac，防异库票静默切库。
      const violation = tokenScopeViolation(activeToken, scope);
      if (violation) throw scopeViolationError(violation, scope);
      authenticating = true;
      try {
        await reconnectHandshake(attempt, conn.authenticate(activeToken));
      } catch (error) {
        if (!started || !stillDialing() || !rejectedCredentials(error) || !input.renewRejectedToken) throw error;
        // 仅在新连接上验证续票。原票被拒时不能向业务开放连接。
        // online 同时唤醒多个页面时，只有旧票被拒才分散发起续期。
        await new Promise<void>((resolve) => env.schedule(resolve, Math.round(env.random() * RENEW_SPREAD_MS)));
        if (!stillDialing()) return;
        const previous = activeToken;
        recovering = attempt;
        try { await input.renewRejectedToken(previous); }
        finally { if (recovering === attempt) recovering = undefined; }
        if (previous === activeToken) throw error;
      }
      if (!stillDialing()) return;
      if (conn.status !== "connected") throw unavailable();
    } catch (error) {
      if (!stillDialing()) return;
      dialing = undefined;
      if (!started || (authenticating && rejectedCredentials(error))) {
        terminal = true;
        for (const entry of entries) entry.remove();
        rejectReady(error);
        changeStatus("disconnected");
      } else {
        backoff();
        scheduleReconnect();
      }
      return;
    } finally {
      if (!stillDialing()) {
        if (attempt.closing) void attempt.closing.then(() => closeSurrealBounded(attempt.conn)).catch(() => undefined);
        else void retire(attempt);
      }
    }
    dialing = undefined;
    current = attempt;
    reconnectAttempts = 0;
    started = true;
    resolveReady();
    changeStatus("connected");
    scheduleLives();
    scheduleDrainPoll();
  }

  function scheduleDrainPoll() {
    if (cancelDrainPoll || closed || !current?.conn.isDraining || !visible()) return;
    cancelDrainPoll = env.schedule(() => {
      cancelDrainPoll = undefined;
      const old = current;
      if (!old || !visible()) return;
      void (async () => {
        try {
          if (!bulk && await old.conn.isDraining?.() && current === old && !old.renewalPending && !migrating && !bulk) {
            liveMigration = migrate(old);
            try { await liveMigration; } finally { liveMigration = undefined; }
          }
        } catch {
          // The existing socket stays usable until a full replacement is ready.
        } finally {
          scheduleDrainPoll();
        }
      })();
    }, DRAIN_POLL);
  }

  function receiveLive(entry: LiveEntry, message: LiveMessage) {
    const overlap = entry.overlap;
    if (message.action !== "KILLED" && overlap && ++overlap.count <= MAX_OVERLAP_EVENTS) {
      if (message.eventId) overlap.seen.add(message.eventId);
    }
    entry.receive(message);
    if (message.action === "KILLED") {
      stopLive(entry);
      entry.options.onPaused?.();
      entry.due = env.now() + reconnectDelay(entry.attempts++, env.random);
      scheduleLives();
    }
  }

  async function migrate(old: Transport) {
    const conn = factory();
    inheritWorkspaceWriteState(conn, workspaceConnection);
    const candidate: Transport = { conn, operations: new Set(), liveTasks: new Set(), off: conn.subscribe("disconnected", () => loseConnection(candidate)) };
    migrating = candidate;
    const token = activeToken;
    const lives = new Map<LiveEntry, { active: AbortController; stop?: StopLiveTable; messages: LiveMessage[]; overlap: NonNullable<LiveEntry["overlap"]> }>();
    let promoted = false;
    const valid = () => !closed && !bulk && current === old && visible() && activeToken === token && !old.renewalPending && !candidate.closing;
    try {
      await conn.connect(input.url, { reconnect: false, pingInterval: 30_000, pongTimeout: 30_000 });
      if (!valid()) return;
      await conn.authenticate(token);
      if (!valid() || await conn.isDraining?.()) return;
      for (const entry of entries) {
        if (!valid()) return;
        if (!entry.stop) continue;
        const overlap = { seen: new Set<string>(), count: 0 };
        const next = { active: new AbortController(), stop: undefined as StopLiveTable | undefined, messages: [] as LiveMessage[], overlap };
        entry.overlap = overlap;
        lives.set(entry, next);
        next.stop = await conn.liveTable(entry.table, (message) => {
          if (promoted && current === candidate && entry.active === next.active && canReceiveLive(entry)) {
            if (!message.eventId || !overlap.seen.delete(message.eventId)) receiveLive(entry, message);
          } else if (!promoted && next.messages.length <= MAX_OVERLAP_EVENTS) {
            next.messages.push(message);
          }
        }, { signal: next.active.signal, memberSubject: entry.options.memberSubject });
      }
      if (!valid() || conn.status !== "connected" ||
        [...entries].some((entry) => entry.stop && !lives.has(entry)) ||
        [...lives.values()].some(({ messages, overlap }) =>
          overlap.count > MAX_OVERLAP_EVENTS || messages.length > MAX_OVERLAP_EVENTS || messages.some((message) => message.action === "KILLED"))) return;
      const fromOld = [...old.operations];
      cancelPendingWriteRetries(old.conn);
      current = candidate;
      promoted = true;
      for (const [entry, next] of lives) {
        entry.overlap = undefined;
        if (!entries.has(entry)) {
          next.active.abort();
          stopOnTransport(candidate, next.stop);
          continue;
        }
        stopLive(entry);
        entry.active = next.active;
        entry.stop = next.stop;
        entry.transport = candidate;
        for (const message of next.messages) {
          if (!message.eventId || !next.overlap.seen.delete(message.eventId)) receiveLive(entry, message);
        }
        if (isMemberSignal(entry)) entry.options.onSubscribed?.(true);
      }
      await Promise.allSettled(fromOld);
      await retire(old);
      scheduleLives();
    } finally {
      migrating = undefined;
      if (!promoted) {
        for (const [entry, next] of lives) {
          entry.overlap = undefined;
          next.active.abort();
          stopOnTransport(candidate, next.stop);
        }
        await retire(candidate);
      }
    }
  }

  function trackLiveTask(attempt: Transport, work: Promise<unknown>) {
    const tracked = work.then(() => {}, () => { attempt.failedLiveStop = true; });
    attempt.liveTasks.add(tracked);
    void tracked.then(() => attempt.liveTasks.delete(tracked));
    return tracked;
  }

  function stopOnTransport(attempt: Transport | undefined, stop: StopLiveTable | undefined) {
    if (!attempt || !stop) return;
    try { return trackLiveTask(attempt, Promise.resolve(stop())); }
    catch (error) { return trackLiveTask(attempt, Promise.reject(error)); }
  }

  function stopLive(entry: LiveEntry) {
    const { active, stop, transport } = entry;
    entry.active = entry.stop = entry.transport = undefined;
    // If LIVE is still registering, let register() obtain its ID and await KILL itself.
    // Aborting before that ID exists can resolve kill() before the server creates the subscription.
    if (stop) void stopOnTransport(transport, stop)?.then(() => active?.abort());
  }

  const muted = (entry: LiveEntry) => !!bulk && entry.table !== WORKSPACE_WRITE_STATE && !entry.options.memberSubject;

  async function prepareBulk(lease: BulkLivePause) {
    const attempt = current;
    if (!attempt) throw unavailable();
    // A drain handoff can temporarily own a second set of LIVE queries.
    if (liveMigration) await liveMigration.catch(() => undefined);
    if (bulk !== lease || current !== attempt) throw unavailable();

    for (const entry of entries) {
      if (!muted(entry)) continue;
      const wasActive = !!entry.stop;
      stopLive(entry);
      if (wasActive) entry.options.onPaused?.();
    }
    scheduleLives();
    // Includes registration or disposal started just before entering bulk mode.
    while (attempt.liveTasks.size) await Promise.all(attempt.liveTasks);
    if (bulk !== lease || current !== attempt) throw unavailable();
    if (attempt.failedLiveStop) {
      loseConnection(attempt);
      throw new Error("bulk-live-not-quiet");
    }
  }

  async function withBulkWrites<T>(run: () => Promise<T>): Promise<T> {
    assertWorkspaceConnectionWritable(workspaceConnection);
    if (!bulk) {
      const lease: BulkLivePause = { depth: 0, ready: Promise.resolve() };
      bulk = lease;
      const attempt = current;
      let cancelTimeout!: () => void;
      const deadline = new Promise<never>((_, reject) => {
        cancelTimeout = env.schedule(() => {
          // A lost KILL ACK means LIVE may still be active. Never send the bulk write.
          if (attempt && current === attempt) loseConnection(attempt);
          reject(new Error("bulk-live-not-quiet"));
        }, BULK_PAUSE_LIMIT_MS);
      });
      lease.ready = Promise.race([Promise.resolve().then(() => prepareBulk(lease)), deadline]).finally(cancelTimeout);
    }
    const lease = bulk;
    lease.depth++;
    try {
      await lease.ready;
      assertWorkspaceConnectionWritable(workspaceConnection);
      if (!current) throw unavailable();
      return await run();
    } finally {
      if (--lease.depth === 0 && bulk === lease) {
        bulk = undefined;
        scheduleLives();
      }
    }
  }

  function pauseLives(notify = true, retainMemberSignal = false) {
    cancelLive?.();
    cancelLive = undefined;
    for (const entry of entries) {
      if (retainMemberSignal && isMemberSignal(entry)) continue;
      const wasActive = !!entry.stop;
      if (registering && registering === entry.active) registering = undefined;
      stopLive(entry);
      if (notify && wasActive) entry.options.onPaused?.();
    }
    if (!retainMemberSignal) registering = undefined;
  }

  function scheduleLives() {
    cancelLive?.();
    cancelLive = undefined;
    if (!current || registering) return;
    let next: LiveEntry | undefined;
    const earliest = Math.max(env.now(), nextLive);
    const time = (entry: LiveEntry) => Math.max(earliest, entry.due);
    // Reconfirm write rights and the per-member revocation hint before ordinary
    // datasets. Only reorder recovered entries that are already due.
    const priority = (entry: LiveEntry) => !entry.restoringTransport ? 2
      : entry.table === WORKSPACE_WRITE_STATE ? 0 : isMemberSignal(entry) ? 1 : 2;
    for (const entry of entries) {
      if (!canReceiveLive(entry) || muted(entry) || entry.active) continue;
      if (!next || time(entry) < time(next) || (time(entry) === time(next) && priority(entry) < priority(next))) next = entry;
    }
    if (!next) return;
    const entry = next;
    cancelLive = env.schedule(() => {
      cancelLive = undefined;
      const attempt = current;
      if (attempt && canReceiveLive(entry) && entries.has(entry) && !muted(entry)) {
        trackLiveTask(attempt, register(entry, attempt));
      }
    }, Math.max(0, Math.max(entry.due, nextLive) - env.now()));
  }

  async function register(entry: LiveEntry, attempt: Transport) {
    const active = new AbortController();
    const restoring = entry.restoringTransport;
    const isCurrent = () => current === attempt && entry.active === active && !active.signal.aborted && canReceiveLive(entry) && !muted(entry);
    entry.active = registering = active;
    try {
      let stop: StopLiveTable;
      try {
        stop = await attempt.conn.liveTable(entry.table, (message) => {
          if (!isCurrent()) return;
          receiveLive(entry, message);
        }, { signal: active.signal, memberSubject: entry.options.memberSubject });
      } catch {
        if (isCurrent()) {
          entry.active = undefined;
          entry.due = env.now() + reconnectDelay(entry.attempts++, env.random);
        }
        active.abort();
        return;
      }
      if (!isCurrent()) {
        // A completed in-flight registration must be removed before any bulk write.
        try { await stop(); } finally { active.abort(); }
        return;
      }
      entry.stop = stop;
      entry.transport = attempt;
      entry.attempts = 0;
      entry.due = 0;
      const resumed = entry.established;
      entry.established = true;
      entry.restoringTransport = false;
      entry.resolve(entry.remove);
      entry.options.onSubscribed?.(resumed);
    } finally {
      if (registering === active) {
        registering = undefined;
        nextLive = env.now() + (restoring ? LIVE_RECOVERY_SPACING : LIVE_SPACING) * (1 + env.random());
        scheduleLives();
      }
    }
  }

  function visibilityChanged() {
    if (visible()) {
      resumeReconnect();
      scheduleLives();
      scheduleDrainPoll();
    } else {
      cancelDrainPoll?.();
      cancelDrainPoll = undefined;
      cancelReconnect?.();
      cancelReconnect = undefined;
      if (dialing) {
        const attempt = dialing;
        dialing = undefined;
        void retire(attempt);
      }
      pauseLives(true, true);
      scheduleLives();
    }
  }

  const workspaceConnection: SurrealConn = {
    get status() { return status; },
    isAuthenticatedWith(token) {
      return !closed && !terminal && status === "connected" && current?.conn.status === "connected" && !current.renewalPending && activeToken === token;
    },
    async connect() { throw new Error("Use connectSurreal to connect a workspace"); },
    async use(what) {
      cancelPendingWriteRetries(workspaceConnection);
      return transport().use(what);
    },
    pinRenewal() {
      const pinned = current ?? recovering;
      let staged: string | undefined;
      const live = () => !!pinned && !closed && !terminal && (current === pinned || (recovering === pinned && dialing === pinned));
      return {
        current: live,
        finish(commit) {
          if (staged !== undefined && pinned && live()) {
            pinned.renewalPending = false;
            if (commit) activeToken = staged;
            else loseConnection(pinned);
          }
          staged = undefined;
        },
        async authenticate(token, valid) {
          if (!pinned || pinned.renewalPending || !live() || !valid()) throw cancelled();
          const violation = tokenScopeViolation(token, scope);
          if (violation) throw scopeViolationError(violation, scope);
          // During engine authentication and until commit, neither ticket is proof of a safe no-op.
          cancelPendingWriteRetries(pinned.conn);
          pinned.renewalPending = true;
          try {
            await pinned.conn.authenticate(token);
            if (!live() || !valid()) throw cancelled();
            staged = token;
          } catch (error) {
            // An interrupted ACK leaves the engine session unknown. Only retire this transport.
            loseConnection(pinned);
            throw error;
          }
        },
      };
    },
    async authenticate(token) {
      // 先验后换：scope 不符的票不更新快照、不发给引擎。
      const violation = tokenScopeViolation(token, scope);
      if (violation) {
        console.error("[surreal] 轮换票据 scope 校验失败，已拦截未发引擎", {
          detail: violation, namespace: scope.namespace, database: scope.database,
        });
        throw scopeViolationError(violation, scope);
      }
      // activeToken 只在引擎认证成功后更新——未验证通过的票不进快照。
      const pinned = current;
      if (!pinned) throw unavailable();
      cancelPendingWriteRetries(pinned.conn);
      const result = await pinned.conn.authenticate(token);
      if (closed || current !== pinned || pinned.conn.status !== "connected") throw cancelled();
      activeToken = token;
      return result;
    },
    close() {
      if (closing) return closing;
      closed = true;
      cancelPendingWriteRetries(workspaceConnection);
      env.page?.removeEventListener("visibilitychange", visibilityChanged);
      env.network?.removeEventListener("online", resumeReconnect);
      cancelReconnect?.();
      cancelDrainPoll?.();
      const attempts = [current, dialing, migrating];
      current = dialing = undefined;
      pauseLives(false);
      for (const entry of entries) entry.remove();
      rejectReady(cancelled());
      changeStatus("disconnected");
      listeners.clear();
      closing = Promise.all(attempts.map((attempt) => attempt && retire(attempt))).then(() => true as const);
      return closing;
    },
    subscribe(event, listener) {
      const group = listeners.get(event) ?? new Set();
      listeners.set(event, group);
      group.add(listener);
      return () => { group.delete(listener); };
    },
    withBulkWrites,
    query: async (sql, bindings) => operation((conn) => conn.query(sql, bindings)),
    queryRaw: async (sql) => {
      assertWorkspaceConnectionWritable(workspaceConnection);
      return operation((conn) => conn.queryRaw(sql));
    },
    transaction: async (run, options) => {
      assertWorkspaceConnectionWritable(workspaceConnection);
      return operation((conn) => conn.transaction(run, options));
    },
    readTransaction: async (run) => operation((conn) => conn.readTransaction(run)),
    updateRecord: async (id, patch) => {
      assertWorkspaceConnectionWritable(workspaceConnection);
      return operation((conn) => conn.updateRecord(id, patch));
    },
    createRecord: async (table, data, recordKey) => {
      assertWorkspaceConnectionWritable(workspaceConnection);
      return operation((conn) => conn.createRecord(table, data, recordKey));
    },
    deleteRecord: async (id) => {
      assertWorkspaceConnectionWritable(workspaceConnection);
      return operation((conn) => conn.deleteRecord(id));
    },
    liveTable(table, receive, options = {}) {
      if (closed || terminal || options.signal?.aborted) return Promise.reject(cancelled());
      return new Promise((resolve, reject) => {
        const entry: LiveEntry = {
          table, receive: receive as LiveEntry["receive"], options, resolve, reject,
          attempts: 0, due: 0, established: false,
          remove() {
            if (!entries.delete(entry)) return;
            options.signal?.removeEventListener("abort", entry.remove);
            stopLive(entry);
            entry.reject(cancelled());
            scheduleLives();
          },
        };
        entries.add(entry);
        options.signal?.addEventListener("abort", entry.remove, { once: true });
        scheduleLives();
      });
    },
  };
  setWorkspaceWriteLocked(workspaceConnection, true);
  return {
    conn: workspaceConnection,
    async open() {
      env.page?.addEventListener("visibilitychange", visibilityChanged);
      env.network?.addEventListener("online", resumeReconnect);
      if (visible()) void dial();
      await ready;
    },
  };
}
