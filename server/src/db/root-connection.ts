import { Surreal, type SurrealSession } from "surrealdb";
import { env } from "../env";
import { retryAtomicConflict } from "./atomic-conflict-retry";
import { instrumentSurrealQuery } from "./query-logging";
import { closeRootSessionBounded, createRootSessionPool, withScopedRootSessions } from "./root-session-pool";
import { closeSurrealBounded, createServerSurreal, RootDrainActivity } from "./surreal-close";

/**
 * root 连接状态机（生产 /health 假阴性卡死修复）。
 *
 * 历史缺陷（2026-10-11 生产事件）：checkRootConnection 在 connected=false 时
 * 早退不再实测，恢复完全依赖 connectRootOnce 新建连接成功；一旦新连接持续
 * 失败（握手/auth/连接上限，F4 间歇模式），即使旧连接对象仍存活并服务
 * root session pool 与 quotaWorker，标志也永远卡 down——/health 失去
 * 「当前真实状态」语义。另有无实例身份校验的事件处理器与可重叠的重连尝试，
 * 陈旧事件/迟到失败会翻转已健康的状态，重连循环还会制造连接风暴。
 *
 * 修复语义：
 * - 显式三态（disconnected/connecting/connected），健康探测先**实测现有连接**
 *   （半开探测）：成功即恢复 connected，不换连接、不清池；
 * - 单飞重连：同一时刻至多一个连接尝试，杜绝重连风暴；
 * - 事件处理器按实例身份隔离：被替换的旧实例事件不再影响状态；
 * - 退避含 jitter 且有尝试最小间隔，失败如实报 down，自治恢复后转 ok。
 */
export type RootConnectionState = "disconnected" | "connecting" | "connected";

export type RootConnectionManagerOptions = {
  /** 连接工厂（测试注入假连接；生产为 createServerSurreal）。 */
  createSurreal?: (activity: RootDrainActivity) => Surreal;
  drainTimeoutMs?: number;
  /** 日志/查询埋点标签（业务连接为 root，/health 专用探测连接为 health-probe）。 */
  label?: string;
  /** 单次 connect() 的超时（握手挂起时放弃并换尝试）。 */
  connectTimeoutMs?: number;
  /** 两次连接尝试之间的最小间隔（防止 /health 高频轮询变成连接风暴）。 */
  minReconnectIntervalMs?: number;
  /** 自治重连退避序列（秒→ms），末位封顶。 */
  backoffMs?: readonly number[];
  now?: () => number;
  random?: () => number;
};

export type RootConnectionSnapshot = {
  state: RootConnectionState;
  reconnectAttempts: number;
  poolSize: number;
};

/** 受控演练断连的结果：真实断开当前实例，或说明为何是幂等 no-op。 */
export type ExerciseDisconnectResult =
  | { exercised: true; holdMs: number; resumeAt: number }
  | {
      exercised: false;
      reason:
        | "closing"
        | "no_connection"
        | "already_disconnected"
        | "superseded";
    };

const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 15000] as const;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
const DEFAULT_MIN_RECONNECT_INTERVAL_MS = 1000;
const DRAIN_POLL_MS = 2000;
const ROOT_DRAIN_TIMEOUT_MS = 30_000;
/** worker 环路报错后的探针节流：真实查询一次根连接。 */
const WORKER_ERROR_PROBE_THROTTLE_MS = 10_000;
/** 退避 jitter 幅度（±20%），避免多实例同步重连。 */
const BACKOFF_JITTER_RATIO = 0.2;

type RootAuthentication = {
  username: string;
  password: string;
};

function rootAuthentication(): RootAuthentication {
  return {
    username: env.SURREAL_ROOT_USER,
    password: env.SURREAL_ROOT_PASS,
  };
}

const workspaceDatabaseOperations = new Map<string, Promise<void>>();

async function serializeWorkspaceDatabaseOperation<T>(database: string, run: () => Promise<T>): Promise<T> {
  const operation = (workspaceDatabaseOperations.get(database) ?? Promise.resolve()).then(run);
  const settled = operation.then(() => undefined, () => undefined);
  workspaceDatabaseOperations.set(database, settled);
  try {
    return await operation;
  } finally {
    if (workspaceDatabaseOperations.get(database) === settled) workspaceDatabaseOperations.delete(database);
  }
}

async function workspaceDatabaseExists(connection: Surreal, database: string): Promise<boolean> {
  const [catalog] = await connection.query<[{ databases: Record<string, unknown> }]>("INFO FOR NS;");
  if (!catalog?.databases || typeof catalog.databases !== "object") {
    throw new Error("workspace database catalog is unavailable");
  }
  return Object.hasOwn(catalog.databases, database);
}

export async function removeRootWorkspaceDatabase(database: string, getConnection = getRootConnection): Promise<void> {
  if (!/^[a-z0-9_]+$/.test(database)) throw new Error("invalid workspace database name");
  await serializeWorkspaceDatabaseOperation(database, async () => {
    const connection = getConnection();
    await retryAtomicConflict(() => connection.query(`REMOVE DATABASE IF EXISTS ${database};`));
    if (await workspaceDatabaseExists(connection, database)) {
      throw new Error("workspace database is still present after removal");
    }
  });
}

export function createRootSessionSource(
  getConnection?: () => Surreal,
  getPrototype?: () => SurrealSession,
) {
  if (!getConnection || !getPrototype) return { newSession: (signal?: AbortSignal) => manager.borrowSession(signal) };
  return {
    async newSession(signal?: AbortSignal) {
      // fork 的原型必须是未选择 namespace/database 的会话。SDK forkSession 恢复克隆
      // 状态时先回放 USE 再恢复认证；若原型已选库，--deny-guests 会把这次未认证 USE
      // 拒为 Method not allowed。原型在 root 连接认证后、root 自己选库前派生，
      // 因此这里的 fork 只恢复认证态；目标库由下方显式 use() 在认证后选择。
      const connection = getConnection();
      const session = await getPrototype().forkSession();
      const use = session.use.bind(session);
      session.use = async (scope) => {
        signal?.throwIfAborted();
        const database = scope?.database;
        if (scope?.namespace !== env.SURREAL_NS || !database?.startsWith("ws_")) return use(scope);
        // Root RPC USE can create a missing database. Check the catalog under the same lock as removal.
        return serializeWorkspaceDatabaseOperation(database, async () => {
          signal?.throwIfAborted();
          if (!await workspaceDatabaseExists(connection, database)) {
            throw new Error("workspace database does not exist");
          }
          signal?.throwIfAborted();
          return use(scope);
        });
      };
      return instrumentSurrealQuery(session, { source: "server:root-session" });
    },
  };
}

/** 退避序列第 attempt 档的延迟（含 ±20% jitter，末位封顶）。 */
export function nextBackoffDelayMs(
  attempt: number,
  backoffMs: readonly number[] = DEFAULT_BACKOFF_MS,
  random: () => number = Math.random,
): number {
  const base = backoffMs[Math.min(Math.max(attempt, 0), backoffMs.length - 1)]!;
  const jitter = base * BACKOFF_JITTER_RATIO * (random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

export class RootConnectionManager {
  private readonly createSurreal: (activity: RootDrainActivity) => Surreal;
  private readonly label: string;
  private readonly connectTimeoutMs: number;
  private readonly minReconnectIntervalMs: number;
  private readonly backoffMs: readonly number[];
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly drainTimeoutMs: number;
  private generation?: {
    activity: RootDrainActivity;
    source: ReturnType<typeof createRootSessionSource>;
    pool: ReturnType<typeof createRootSessionPool<SurrealSession>>;
  };

  private connection: Surreal | null = null;
  private sessionPrototype: SurrealSession | null = null;
  private state: RootConnectionState = "disconnected";
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  /** 单飞：同一时刻至多一个进行中的连接尝试。 */
  private inFlight: Promise<boolean> | null = null;
  private connectAbort: AbortController | null = null;
  /** close 后递增：旧生命周期的异步结果不能影响重新 init 的管理器。 */
  private lifecycle = 0;
  private lastAttemptAt = 0;
  private lastWorkerErrorProbeAt = 0;
  /** 受控演练的重连抑制窗口：此前任何路径都不允许发起连接尝试。 */
  private reconnectNotBefore = 0;
  private closing = false;
  private pendingSessionPrototype: SurrealSession | null = null;

  constructor(options: RootConnectionManagerOptions = {}) {
    this.createSurreal = options.createSurreal ?? createServerSurreal;
    this.label = options.label ?? "root";
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.drainTimeoutMs = options.drainTimeoutMs ?? ROOT_DRAIN_TIMEOUT_MS;
    this.minReconnectIntervalMs =
      options.minReconnectIntervalMs ?? DEFAULT_MIN_RECONNECT_INTERVAL_MS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
  }

  snapshot(): RootConnectionSnapshot {
    return {
      state: this.state,
      reconnectAttempts: this.reconnectAttempts,
      poolSize: this.generation?.pool.size() ?? 0,
    };
  }

  async init(): Promise<void> {
    this.closing = false;
    this.reconnectNotBefore = 0;
    await this.ensureConnected();
  }

  getConnection(): Surreal {
    if (!this.connection) {
      throw new Error("SurrealDB root connection is not initialized");
    }
    return this.connection;
  }

  getSessionPrototype(): SurrealSession {
    if (!this.sessionPrototype) {
      throw new Error("SurrealDB root session prototype is not initialized");
    }
    return this.sessionPrototype;
  }

  /**
   * 长生命周期消费者的稳定根连接引用：每次调用都转发到**当前**连接实例。
   *
   * startNativeQuotaRuntime 等启动期捕获连接对象的消费方，若直接持有实例，
   * 断线重连（connection 被替换、旧实例 close）后它们会永远打到已关闭的
   * 旧连接上——HTTP /health 走实时查找仍显示正常，控制面 worker 全部静默失活。
   * 稳定引用按调用时刻解析，重连后下一 tick 即恢复。
   */
  getStableConnection(): Surreal {
    const resolve = () => this.getConnection() as unknown as Record<PropertyKey, unknown>;
    return new Proxy({} as Surreal, {
      get(_target, prop) {
        const current = resolve();
        const value = current[prop];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const latest = resolve();
          const fn = latest[prop] as (...a: unknown[]) => unknown;
          return fn.apply(latest, args);
        };
      },
    });
  }

  async getDatabaseSession(database: string, namespace = env.SURREAL_NS) {
    const generation = this.currentGeneration();
    return generation.activity.run(() => generation.pool.get(database, namespace));
  }

  async withPinnedDatabaseSession<TResult>(
    database: string,
    namespace: string,
    run: (session: SurrealSession) => Promise<TResult>,
  ): Promise<TResult> {
    const generation = this.currentGeneration();
    return generation.activity.run(() => generation.pool.withPinned(database, namespace, run));
  }

  private currentGeneration() {
    if (!this.generation) throw new Error("SurrealDB root connection is not initialized");
    return this.generation;
  }

  async borrowSession(signal?: AbortSignal): Promise<SurrealSession> {
    const { activity, source } = this.currentGeneration();
    const release = activity.borrow();
    try {
      const session = await source.newSession(signal);
      const close = session.closeSession.bind(session);
      session.closeSession = async () => {
        try {
          await close();
        } finally {
          release();
        }
      };
      return session;
    } catch (error) {
      release();
      throw error;
    }
  }

  withDatabaseSessions<TResult>(
    run: (get: (database: string, namespace: string) => Promise<SurrealSession>) => Promise<TResult>,
  ): Promise<TResult> {
    const { activity, source } = this.currentGeneration();
    return activity.run(() => withScopedRootSessions(source, run));
  }

  /**
   * 健康探测（/health 与 worker 报错兜底共用）：
   * 1. 有连接实例就先**实测**它（半开探测：SDK 不发事件的静默断链只有真实
   *    往返才会暴露）；探测成功即视为当前真实状态为 up——瞬断/旧连接仍存活
   *    时直接恢复，不重建连接；
   * 2. 探测失败或无实例时，单飞发起一次连接尝试（受最小间隔约束），按结果
   *    如实返回。任何路径都不会「常 ok」。
   */
  async checkConnection(timeoutMs = 5000): Promise<boolean> {
    if (this.closing) {
      return false;
    }

    const lifecycle = this.lifecycle;
    const current = this.connection;
    if (current) {
      const alive = await this.probe(current, timeoutMs);
      if (this.closing || this.lifecycle !== lifecycle) return false;
      if (this.connection !== current) {
        // 成功与失败都可能来自已替换的实例；重新实测当前连接，不能用旧结果改状态。
        return this.checkConnection(timeoutMs);
      }
      if (alive) {
        if (this.state !== "connected") {
          this.state = "connected";
          this.reconnectAttempts = 0;
          // 实测旧连接已恢复：不让并行的候选握手再替换它、清空仍可用的池。
          this.connectAbort?.abort(new Error(`SurrealDB ${this.label} connection recovered via probe`));
          console.info(`[surrealdb] ${this.label} connection recovered via probe`, {
            url: env.SURREAL_URL,
          });
        }
        return true;
      }
      this.markDisconnected("health probe failed");
    }

    return this.ensureConnected();
  }

  /**
   * worker 环路报错后的节流探针：真实查询一次根连接。
   * 连接实际健康时仅复位状态（不重建）；确有问题时走重连。
   */
  probeAfterWorkerError(): void {
    const now = this.now();
    if (now - this.lastWorkerErrorProbeAt < WORKER_ERROR_PROBE_THROTTLE_MS) return;
    this.lastWorkerErrorProbeAt = now;
    void this.checkConnection(3_000).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.lifecycle += 1;
    const pending = this.inFlight;
    this.connectAbort?.abort();
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const db = this.connection;
    const prototype = this.sessionPrototype;
    const generation = this.generation;
    this.generation = undefined;
    this.connection = null;
    this.sessionPrototype = null;
    this.state = "disconnected";

    // SDK 的 closeSession 会派发 detach RPC；必须先结束会话，再关底层 socket。
    // 并行关闭会让已派发的 detach 永远等不到响应，卡住整个 shutdown。
    await generation?.pool.closeAll();
    if (prototype) await closeRootSessionBounded(prototype);
    if (db) await closeSurrealBounded(db);
    await pending;
  }

  /** 对指定连接实例做一次真实查询（有界）。只读探测，不改状态。 */
  private async probe(connection: Surreal, timeoutMs: number): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connection.query("RETURN 1"),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("SurrealDB health timeout")), timeoutMs);
        }),
      ]);
      return true;
    } catch (error) {
      console.warn(`[surrealdb] ${this.label} health probe failed`, {
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  private markDisconnected(reason: string): void {
    if (this.state !== "disconnected") {
      this.state = "disconnected";
      console.warn(`[surrealdb] ${this.label} connection marked disconnected`, { reason });
    }
    // 无论此前是否已 disconnected，都要保证有自治重试计划：
    // 被最小间隔 gate 挡住的探测失败不能变成「谁都不再重试」。
    this.scheduleReconnect();
  }

  /**
   * 受控演练断连（ops 健康演练端点）：主动关闭本管理器当前持有的连接实例，
   * 并在 holdMs 窗口内抑制一切重连（含 /health 轮询驱动的单飞尝试），使
   * 依赖本连接的探测呈现真实 down→up 过渡；窗口结束由既有
   * scheduleReconnect → ensureConnected → connectOnce 自动恢复。
   * - 幂等/并发保护：closing、无实例、已断开时 no-op 返回 false；
   *   进行中的候选握手被中止（其 finally 仍保证重连排程存在）；
   * - 实例身份隔离不变式保持：close 期间连接被新候选替换时不误伤新实例，
   *   该情况按 superseded 如实返回 false。
   */
  async exerciseDisconnect(holdMs: number): Promise<ExerciseDisconnectResult> {
    if (this.closing) return { exercised: false, reason: "closing" };
    const current = this.connection;
    if (!current) return { exercised: false, reason: "no_connection" };
    if (this.state === "disconnected") {
      return { exercised: false, reason: "already_disconnected" };
    }

    const hold = Math.max(0, holdMs);
    const resumeAt = this.now() + hold;
    this.reconnectNotBefore = Math.max(this.reconnectNotBefore, resumeAt);
    this.connectAbort?.abort(new Error(`${this.label} connection exercise disconnect`));

    // 先落状态与日志：演练断开必须在日志里可辨识（否则 SDK 的
    // disconnected 事件会以通用 reason 抢先落第一行）。事件处理器的
    // 重复标记幂等；实例被并发候选替换时不误标。
    if (this.connection === current) {
      this.markDisconnected(`ops exercise disconnect, resume in ${hold}ms`);
    }

    try {
      // close() 理论上有界；挂起也不能让演练端点无界等待——超时也按已断开处理。
      await closeSurrealBounded(current, 2_000);
    } catch {
      // close 失败不阻塞演练：连接对象被丢弃，重连换新实例。
    } finally {
      if (this.connection === current) {
        this.markDisconnected(`ops exercise disconnect, resume in ${hold}ms`);
      }
    }
    if (this.connection !== current) {
      return { exercised: false, reason: "superseded" };
    }
    // 统一到窗口结束再重连：覆盖 markDisconnected/候选 finally 排的更早定时。
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.scheduleReconnect(Math.max(0, this.reconnectNotBefore - this.now()));
    return { exercised: true, holdMs: hold, resumeAt };
  }

  /** 单飞入口：已连接直接 true；有进行中尝试则搭载其 promise；否则按最小间隔发起新尝试。 */
  private ensureConnected(): Promise<boolean> {
    if (this.closing) {
      return Promise.resolve(false);
    }
    if (this.state === "connected" && this.connection) {
      return Promise.resolve(true);
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    const now = this.now();
    const earliestAttemptAt = Math.max(
      this.lastAttemptAt > 0 ? this.lastAttemptAt + this.minReconnectIntervalMs : 0,
      this.reconnectNotBefore,
    );
    if (now < earliestAttemptAt) {
      // 刚刚尝试失败（最小间隔）或处于演练抑制窗口：如实 down，不加速重试；
      // 但要保证 gate 窗口结束后有人再试（自治恢复不依赖轮询节奏）。
      this.scheduleReconnect(earliestAttemptAt - now);
      return Promise.resolve(false);
    }
    this.inFlight = this.connectOnce(this.connectTimeoutMs);
    return this.inFlight;
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.closing || this.reconnectTimer) {
      return;
    }

    const delay =
      delayMs ?? nextBackoffDelayMs(this.reconnectAttempts, this.backoffMs, this.random);
    if (delayMs === undefined) {
      this.reconnectAttempts += 1;
    }
    console.warn(`[surrealdb] ${this.label} reconnect scheduled`, {
      delayMs: delay,
      attempt: this.reconnectAttempts,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureConnected().catch(() => undefined);
    }, delay);
  }

  private scheduleDrainProbe(): void {
    if (this.closing || this.drainTimer || typeof this.connection?.version !== "function") return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      const current = this.connection;
      void (async () => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          if (!current || this.closing || this.inFlight || this.state !== "connected") return;
          const { version } = await Promise.race([
            current.version(),
            new Promise<{ version: string }>((resolve) => {
              timeout = setTimeout(() => resolve({ version: "" }), DRAIN_POLL_MS);
            }),
          ]);
          if (/[+.]draining$/.test(version) && this.connection === current && !this.inFlight && !this.closing) {
            this.inFlight = this.connectOnce(this.connectTimeoutMs, current);
            await this.inFlight;
          }
        } catch {
          // A failed drain probe is not a failed application query.
        } finally {
          clearTimeout(timeout);
          this.scheduleDrainProbe();
        }
      })();
    }, DRAIN_POLL_MS);
    this.drainTimer.unref?.();
  }

  private async connectOnce(timeoutMs: number, draining?: Surreal): Promise<boolean> {
    this.lastAttemptAt = this.now();
    if (!draining) this.state = "connecting";
    const activity = new RootDrainActivity();
    const db = this.createSurreal(activity);
    const lifecycle = this.lifecycle;
    const abort = new AbortController();
    this.connectAbort = abort;
    const timeout = setTimeout(
      () => abort.abort(new Error(`SurrealDB ${this.label} connection timeout`)),
      timeoutMs,
    );
    const invalidated = () =>
      abort.signal.aborted || this.closing || this.lifecycle !== lifecycle;
    const closeCandidate = async () => {
      await closeSurrealBounded(db);
    };
    let onAbort = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(abort.signal.reason);
      abort.signal.addEventListener("abort", onAbort, { once: true });
    });

    // 事件处理器按实例身份隔离：只有「当前连接实例」的事件才允许改状态。
    // 被替换的旧实例（已 close 或握手迟到失败）不能再把健康的连接标成 down。
    db.subscribe("disconnected", () => {
      if (this.connection !== db) return;
      this.markDisconnected("connection disconnected");
    });
    db.subscribe("error", (error: Error) => {
      if (this.connection !== db) return;
      this.markDisconnected(
        `connection error: ${error instanceof Error ? error.message : String(error)}`,
      );
    });

    try {
      await Promise.race([
        (async () => {
          try {
            await db.connect(env.SURREAL_URL, {
              reconnect: false,
              authentication: rootAuthentication,
            });
            if (invalidated()) throw new Error(`SurrealDB ${this.label} connection attempt cancelled`);
            if (draining && /[+.]draining$/.test((await db.version()).version)) {
              throw new Error("SurrealDB replacement is also draining");
            }
            // 在 root 默认会话选库前派生未 scoped 的原型。之后所有库会话都从该原型 fork，
            // 避免 SDK 在 fork 恢复阶段先以未认证身份回放 USE（--deny-guests 下必失败）。
            const sessionPrototype = await db.forkSession();
            if (invalidated()) throw new Error(`SurrealDB ${this.label} connection attempt cancelled`);
            await db.use({ namespace: env.SURREAL_NS, database: "_system" });
            if (invalidated()) throw new Error(`SurrealDB ${this.label} connection attempt cancelled`);
            this.pendingSessionPrototype = sessionPrototype;
          } finally {
            // SDK 握手可能在超时/close 后迟到完成，再次关闭以免留下活连接。
            if (invalidated()) await closeCandidate();
          }
        })(),
        cancelled,
      ]);
      if (invalidated()) {
        await closeCandidate();
        return false;
      }
      clearTimeout(timeout);

      const previousConnection = this.connection;
      const previousPrototype = this.sessionPrototype;
      const previousGeneration = this.generation;
      // 先切换引用再关闭旧连接：旧实例 close() 会发布 disconnected，
      // 此时身份已不等于当前连接，处理器会忽略（陈旧事件隔离）。
      this.connection = instrumentSurrealQuery(db, {
        source: `server:${this.label}`,
        initialScope: { namespace: env.SURREAL_NS, database: "_system" },
      });
      this.sessionPrototype = this.pendingSessionPrototype;
      const prototype = this.getSessionPrototype();
      const source = createRootSessionSource(() => db, () => prototype);
      this.generation = {
        activity,
        source,
        pool: createRootSessionPool(source, {
          onEvict: event => console.warn("[surrealdb] root session pool evicted", {
            database: event.database,
            namespace: event.namespace,
            poolSize: event.poolSize,
            inUse: event.inUse,
          }),
        }),
      };
      this.pendingSessionPrototype = null;
      this.state = "connected";
      this.reconnectAttempts = 0;
      this.scheduleDrainProbe();
      console.info(`[surrealdb] ${this.label} connected`, { url: env.SURREAL_URL, namespace: env.SURREAL_NS });

      if (previousConnection && previousConnection !== db && previousGeneration) {
        const timer = setTimeout(() => {
          console.warn(`[surrealdb] ${this.label} root drain timed out; retaining active sessions and RPCs`);
        }, this.drainTimeoutMs);
        timer.unref?.();
        void previousGeneration.activity.waitForIdle().then(async () => {
          clearTimeout(timer);
          await previousGeneration.pool.closeAll();
          if (previousPrototype) await closeRootSessionBounded(previousPrototype);
          await closeSurrealBounded(previousConnection);
        });
      }
      return !this.closing && this.lifecycle === lifecycle && this.connection === db;
    } catch (error) {
      await closeCandidate();

      console.warn(`[surrealdb] ${this.label} connection failed`, {
        message: error instanceof Error ? error.message : String(error),
      });
      // 尝试失败即断开；除非探测自愈在尝试期间已把旧连接修回 connected
      // （此时旧连接经过真实查询验证，保持现状更 truthful）。
      if (this.lifecycle === lifecycle && this.state === "connecting") {
        this.state = "disconnected";
      }
      // 另一探测已实测旧连接恢复时，这次候选失败/取消不代表当前连接 down。
      return !this.closing && this.lifecycle === lifecycle &&
        this.state === "connected" && this.connection !== null;
    } finally {
      clearTimeout(timeout);
      abort.signal.removeEventListener("abort", onAbort);
      if (this.connectAbort === abort) this.connectAbort = null;
      this.inFlight = null;
      // 尝试结束（成功或失败）后，未连接且未关闭时必须保证有重连计划。
      // 探测自愈把状态修回 connected 时无需再排。
      if (this.state !== "connected" && !this.closing) {
        this.scheduleReconnect();
      }
    }
  }
}

const manager = new RootConnectionManager();

/** 管理器工厂：生产用单例，测试/未来 DI 用独立实例。 */
export function createRootConnectionManager(
  options: RootConnectionManagerOptions = {},
): RootConnectionManager {
  return new RootConnectionManager(options);
}

export function initRootConnection(): Promise<void> {
  return manager.init();
}

export function getRootConnection(): Surreal {
  return manager.getConnection();
}

export function getRootSessionPrototype(): SurrealSession {
  return manager.getSessionPrototype();
}

export function getStableRootConnection(): Surreal {
  return manager.getStableConnection();
}

export function getRootDatabaseSession(database: string, namespace = env.SURREAL_NS) {
  return manager.getDatabaseSession(database, namespace);
}

export function withPinnedRootDatabaseSession<TResult>(
  database: string,
  namespace: string,
  run: (session: SurrealSession) => Promise<TResult>,
): Promise<TResult> {
  return manager.withPinnedDatabaseSession(database, namespace, run);
}

export function withRootDatabaseSessions<TResult>(
  run: (get: (database: string, namespace: string) => Promise<SurrealSession>) => Promise<TResult>,
): Promise<TResult> {
  return manager.withDatabaseSessions(run);
}

export function checkRootConnection(timeoutMs = 5000): Promise<boolean> {
  return manager.checkConnection(timeoutMs);
}

export function probeRootConnectionAfterWorkerError(): void {
  manager.probeAfterWorkerError();
}

export function closeRootConnection(): Promise<void> {
  return manager.close();
}
