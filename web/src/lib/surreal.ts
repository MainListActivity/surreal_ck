import { parseRecordIdentity } from "./record-id";
import { notifyDatabase } from "./quota/rejection";
import { isRollbackConflict, retryConflictedTransaction, retryUnit, rolledBackBatch } from "./quota/transaction-retry";
import { WORKSPACE_MEMBER_RECHECK } from "@surreal-ck/shared/workspace-member-recheck";
import {
  createSurrealQueryLogger,
  shouldLogSurrealQueries,
  type SurrealQueryLogger,
  type SurrealQueryLogScope,
} from "@surreal-ck/shared/surreal-query-log";
import { eq, RecordId, StringRecordId, Surreal, Table } from "surrealdb";
import { createWorkspaceConnection, dialOptions, type ReconnectEnvironment } from "./surreal-reconnect";
import { closeSurrealBounded } from "./surreal-close";

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "reconnecting"
  | "connected";

export type SurrealConnectInput = {
  url: string;
  rawToken: string;
  renewRejectedToken?: (previous: string) => Promise<void>;
  namespace: string;
  dbName: string;
};

/** LIVE SELECT 推送给订阅者的单条变更。`action` 决定如何处理 `value`。 */
export type LiveAction = "CREATE" | "UPDATE" | "DELETE" | "KILLED";

export type LiveMessage = {
  action: LiveAction;
  value: Record<string, unknown>;
  eventId?: string;
};

export type StopLiveTable = () => void | Promise<unknown>;

export type LiveTableOptions = {
  /** 仅成员变更信号：由 SDK 绑定当前主体，服务端只返回本人的记录标识。 */
  memberSubject?: string;
  /** Current workbook lifecycle only; one record and two fields, not business data. */
  workbookLifecycleId?: string;
  signal?: AbortSignal;
  onSubscribed?: (resumed: boolean) => void;
  onPaused?: () => void;
};

export type SurrealWriter = {
  /** MERGE 更新单条记录；`id` 是 RecordId 字符串，内部包成 StringRecordId。 */
  updateRecord<T = Record<string, unknown>>(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<T>;
  /** 默认由数据库生成 ID；可固定记录键，以便断线后只读核对原次新增。 */
  createRecord<T = Record<string, unknown>>(
    table: string,
    data: Record<string, unknown>,
    recordKey?: string,
  ): Promise<T>;
  /** 删除单条记录；`id` 是 RecordId 字符串，内部包成 StringRecordId。 */
  deleteRecord(id: string): Promise<unknown>;
};

/** 事务内除记录写入外还允许执行 DDL / 预检查询；仅数据表运行时等深 Module 消费。 */
export type SurrealTransactionWriter = SurrealWriter & {
  query<T = unknown>(sql: string, bindings?: Record<string, unknown>): Promise<T[]>;
};

/**
 * The slice of the official `surrealdb` driver this module depends on.
 * Kept narrow so the connection lifecycle and data layer can be unit-tested
 * with a fake. `query` / `liveTable` 把 driver 的链式/Promise API
 *（`query().collect()`、`await live()` 后 `subscribe()`）收敛成一次性原语。
 */
export type SurrealConn = SurrealWriter & {
  readonly status: ConnectionStatus;
  connect(url: string, opts?: unknown): Promise<true>;
  authenticate(token: string): Promise<unknown>;
  isDraining?(): Promise<boolean>;
  /** Equality only: never expose the accepted credential. */
  isAuthenticatedWith?(token: string): boolean;
  pinRenewal?(): { current(): boolean; finish(commit: boolean): void; authenticate(token: string, valid: () => boolean): Promise<void> };
  use(what?: { namespace?: string; database?: string }): Promise<unknown>;
  close(): Promise<true>;
  /** Explicit session end, not a graceful workspace handoff. */
  retireSession?(): Promise<true>;
  subscribe(event: string, listener: (...payload: unknown[]) => void): () => void;
  /** 执行 SurrealQL，返回**首个**语句的结果集；可取消只读核对。 */
  query<T = unknown>(sql: string, bindings?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<T[]>;
  /** 执行原始 SurrealQL，返回每条语句的结果；仅供管理员 SQL 控制台使用。 */
  queryRaw(sql: string): Promise<unknown[]>;
  /** 订阅整张表的 LIVE 变更；返回取消订阅函数。 */
  liveTable<T extends Record<string, unknown> = Record<string, unknown>>(
    table: string,
    onMessage: (message: LiveMessage & { value: T }) => void,
    options?: LiveTableOptions,
  ): Promise<StopLiveTable>;
  /** Pause this browser session’s non-control-plane LIVE before a burst of writes. */
  withBulkWrites?<T>(run: () => Promise<T>): Promise<T>;
  /** 仅纯数据库回调可声明 retryConflicts：读写只走 tx；禁止 HTTP、UI、副作用和外部计数。 */
  transaction<T>(
    run: (tx: SurrealTransactionWriter) => Promise<T>,
    options?: { retryConflicts: true },
  ): Promise<T>;
  readTransaction<T>(run: (tx: Pick<SurrealConn, "query">) => Promise<T>): Promise<T>;
};

/** driver 上 query / live / update / create 的最小形状，仅用于浏览器 adapter 内部桥接。 */
type RawWriter = {
  update(id: unknown): { merge(patch: Record<string, unknown>): Promise<unknown> };
  create(what: unknown): { content(data: Record<string, unknown>): Promise<unknown> };
  delete(id: unknown): Promise<unknown>;
};

type RawTransaction = RawWriter & {
  query<R extends unknown[] = unknown[]>(
    sql: string,
    bindings?: Record<string, unknown>,
  ): { collect(): Promise<R> };
  commit(): Promise<void>;
  cancel(): Promise<void>;
};

type LiveResult = PromiseLike<{
  subscribe(handler: (message: { action: LiveAction; value: unknown }) => void): () => void;
  kill?(): Promise<unknown>;
}>;

type RawLive = {
  live(what: Table): LiveResult & {
    fields(...fields: string[]): LiveResult & { where(filter: ReturnType<typeof eq>): LiveResult };
  };
};

type RawQuery = {
  query(sql: string, bindings?: Record<string, unknown>): {
    collect(): Promise<unknown[]>;
    responses?(): Promise<Array<{ success: true; result: unknown } | { success: false; error: Error }>>;
  };
};
type RawDriver = RawLive & RawQuery & {
  withSignal?(signal: AbortSignal): RawLive & RawQuery;
  beginTransaction(): Promise<RawTransaction>;
} & RawWriter;

type BrowserQueryLogOptions = {
  enabled?: boolean;
  logger?: Pick<Console, "info" | "warn">;
};

type BrowserQueryLogController = {
  setQueryLogScope(scope: SurrealQueryLogScope): void;
};

function browserQueryLogDefaultEnabled(): boolean {
  return shouldLogSurrealQueries(import.meta.env?.VITE_SURREAL_LOG_QUERIES, import.meta.env?.DEV === true);
}

function createBrowserQueryLogger(
  options: BrowserQueryLogOptions,
  getScope: () => SurrealQueryLogScope | undefined,
): SurrealQueryLogger {
  return createSurrealQueryLogger({
    enabled: options.enabled ?? browserQueryLogDefaultEnabled(),
    source: "browser",
    getScope,
    logger: options.logger,
  });
}

const writeStates = new WeakMap<object, { locked: boolean; until?: number }>();
const connectionOwners = new WeakMap<object, object>();
const epochs = new WeakMap<object, AbortController>();

/** 换票、换连接、关库及写锁只取消等待；绝不中止已经发往数据库的写入。 */
export function cancelPendingWriteRetries(connection: object): void {
  const owner = connectionOwners.get(connection) ?? connection;
  epochs.get(owner)?.abort();
  epochs.delete(owner);
}

function runWrite<T>(connection: SurrealConn, run: () => Promise<T>, replayable = () => true) {
  const owner = connectionOwners.get(connection) ?? connection;
  let epoch = epochs.get(owner);
  if (!epoch) epochs.set(owner, epoch = new AbortController());
  return retryConflictedTransaction(run, {
    signal: epoch.signal,
    canRetry: () => replayable() && connection.status === "connected" && !isWorkspaceConnectionWriteLocked(connection),
  });
}

export function setWorkspaceWriteLocked(connection: SurrealConn, locked: boolean, until?: number): void {
  if (locked) cancelPendingWriteRetries(connection);
  writeStates.set(connection, { locked, until });
}

export function inheritWorkspaceWriteState(transport: SurrealConn, owner: SurrealConn): void {
  connectionOwners.set(transport, owner);
}

export function isWorkspaceConnectionWriteLocked(connection: object): boolean {
  const state = writeStates.get(connectionOwners.get(connection) ?? connection);
  return !!state && (state.locked || (state.until !== undefined && state.until <= Date.now()));
}

export function assertWorkspaceConnectionWritable(connection: object): void {
  if (isWorkspaceConnectionWriteLocked(connection)) throw new Error("workspace-read-only");
}

/** Raw adapters without a workspace LIVE manager (isolated clients) have no LIVE to suspend. */
export const BULK_WRITE_MIN_ROWS = 16;

export function withBulkWrites<T>(conn: SurrealConn, run: () => Promise<T>): Promise<T> {
  return conn.withBulkWrites ? conn.withBulkWrites(run) : run();
}

export async function queryWorkspaceWrite<T = unknown>(
  conn: SurrealConn, sql: string, bindings?: Record<string, unknown>,
): Promise<T[]> {
  assertWorkspaceConnectionWritable(conn);
  return await conn.query<T>(sql, bindings);
}

function createWriter(raw: RawWriter, queryLogger: SurrealQueryLogger, connection: object): SurrealWriter {
  const rawUpdate = raw.update;
  const rawCreate = raw.create;
  const rawDelete = raw.delete;
  return {
    async updateRecord<T = Record<string, unknown>>(
      id: string,
      patch: Record<string, unknown>,
    ): Promise<T> {
      assertWorkspaceConnectionWritable(connection);
      return await queryLogger("UPDATE $id MERGE $patch", { id, patch }, async () => {
        return (await rawUpdate.call(raw, new StringRecordId(id)).merge(patch)) as T;
      });
    },
    async createRecord<T = Record<string, unknown>>(
      table: string,
      data: Record<string, unknown>,
      recordKey?: string,
    ): Promise<T> {
      assertWorkspaceConnectionWritable(connection);
      return await queryLogger("CREATE type::table($table) CONTENT $data", { table, data }, async () => {
        const records = await rawCreate.call(raw, recordKey === undefined ? new Table(table) : new RecordId(table, recordKey)).content(data);
        return (Array.isArray(records) ? records[0] : records) as T;
      });
    },
    async deleteRecord(id: string): Promise<unknown> {
      assertWorkspaceConnectionWritable(connection);
      return await queryLogger("DELETE $id", { id }, async () => {
        return await rawDelete.call(raw, new StringRecordId(id));
      });
    },
  };
}

/**
 * 把官方 `Surreal` 实例适配成本模块的窄 {@link SurrealConn}：
 * `query().collect()` 取首个结果集；`live()` 返回订阅对象后再转交回调。
 */
export function createBrowserConn(raw: RawDriver, logOptions: BrowserQueryLogOptions = {}): SurrealConn {
  // 捕获原始链式方法后再扩展：conn 与 raw 是同一对象，若覆盖后再调用
  // raw.query 会命中新 query（自指），故先取出原实现引用。
  const rawQuery = raw.query;
  const rawLive = raw.live;
  const rawBeginTransaction = raw.beginTransaction;
  const conn = raw as unknown as SurrealConn;
  const rawConnect = conn.connect;
  if (rawConnect) {
    conn.connect = (endpoint, options) => {
      if (!/^wss?:/i.test(endpoint)) return rawConnect.call(raw, endpoint, options);
      const url = new URL(endpoint);
      url.searchParams.set("live_event_ids", "1");
      return rawConnect.call(raw, url.toString(), options);
    };
  }
  let logScope: SurrealQueryLogScope | undefined;
  const logQuery = createBrowserQueryLogger(logOptions, () => logScope);
  // query / queryRaw、SDK CRUD 和事务内语句都经过这里。提交时也可能才触发配额。
  const queryLogger: SurrealQueryLogger = async (sql, params, run) => {
    try {
      return await logQuery(sql, params, run);
    } catch (error) {
      notifyDatabase(error, logScope?.database);
      throw error;
    }
  };
  // 只包独立的记录操作，不包事务内语句。SDK 本身默认不启用 retry。
  const writer = createWriter(raw, (sql, bindings, run) =>
    queryLogger(sql, bindings, () => runWrite(conn, run)), conn);
  return Object.assign(conn, {
    async isDraining(): Promise<boolean> {
      const driver = raw as RawDriver & { version?: () => Promise<{ version: string }> };
      return /[+. ]draining$/.test((await driver.version?.())?.version ?? "");
    },
    setQueryLogScope(scope: SurrealQueryLogScope): void {
      logScope = { ...scope };
    },
    async query<T = unknown>(sql: string, bindings?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<T[]> {
      const unit = retryUnit(sql);
      let replayable = false;
      const execute = async () => {
        replayable = unit === "statement";
        options?.signal?.throwIfAborted();
        const scoped = options?.signal && raw.withSignal?.(options.signal);
        const query = scoped ? scoped.query(sql, bindings) : rawQuery.call(raw, sql, bindings);
        // 显式多语句事务失败时，SDK collect() 只抛第一个错误；它可能只是
        // 回滚占位提示。保留引擎真正拒绝的语句错误，让权限/类型提示可读。
        if (/^\s*BEGIN\s+TRANSACTION\b/i.test(sql) && query.responses) {
          const responses = await query.responses();
          const failures = responses.filter((response) => !response.success);
          if (failures.length) {
            replayable = unit === "transaction" && rolledBackBatch(responses);
            const causes = failures.filter((response) => (
              !/not executed due to a (?:failed|cancelled) transaction/i.test(response.error.message)
            ));
            // 出现非冲突错误（尤其超时）时，不得被另一条冲突掩盖。
            const cause = causes.find(response => !isRollbackConflict(response.error));
            throw (cause ?? causes[0] ?? failures[0])!.error;
          }
          const first = responses[0];
          return (first?.success ? first.result ?? [] : []) as T[];
        }
        const collected = await query.collect();
        return (collected[0] ?? []) as T[];
      };
      return await queryLogger(sql, bindings, unit ? () => runWrite(conn, execute, () => replayable) : execute);
    },
    async queryRaw(sql: string): Promise<unknown[]> {
      if (!writeStates.has(connectionOwners.get(conn) ?? conn)) throw new Error("workspace-read-only");
      assertWorkspaceConnectionWritable(conn);
      return await queryLogger(sql, undefined, async () => {
        return await rawQuery.call(raw, sql).collect();
      });
    },
    async liveTable<T extends Record<string, unknown> = Record<string, unknown>>(
      table: string,
      onMessage: (message: LiveMessage & { value: T }) => void,
      options?: LiveTableOptions,
    ): Promise<StopLiveTable> {
      const subject = options?.memberSubject;
      const workbook = options?.workbookLifecycleId;
      const workbookRecord = workbook === undefined ? null : parseRecordIdentity(workbook);
      if (workbook !== undefined && (table !== "workbook" || subject !== undefined || workbookRecord?.table.name !== "workbook")) {
        throw new Error("invalid-workbook-lifecycle-watch");
      }
      if ((subject !== undefined && (!subject.trim() || (table !== "user" && table !== WORKSPACE_MEMBER_RECHECK))) ||
          (table === WORKSPACE_MEMBER_RECHECK && !subject)) throw new Error("invalid-member-watch");
      const signalOnly = table === WORKSPACE_MEMBER_RECHECK;
      const label = signalOnly ? "LIVE SELECT revision FROM workspace_member_recheck WHERE id = $record"
        : workbook ? "LIVE SELECT id, lifecycle FROM $record"
        : subject ? "LIVE SELECT id FROM user WHERE subject = $subject" : "LIVE SELECT * FROM type::table($table)";
      return await queryLogger(label, { table }, async () => {
        const scoped = options?.signal && raw.withSignal?.(options.signal);
        const target = new Table(table);
        const pending = scoped ? scoped.live(target) : rawLive.call(raw, target);
        const subscription = await (workbook
          ? pending.fields("id", "lifecycle").where(eq("id", workbookRecord!))
          : signalOnly && subject
          ? pending.fields("revision").where(eq("id", new RecordId(WORKSPACE_MEMBER_RECHECK, subject)))
          : subject ? pending.fields("id").where(eq("subject", subject)) : pending);
        const unsubscribe = subscription.subscribe((message) => {
          const payload = message.value;
          // SDK 2.2 只把 LIVE 帧的 result 交给订阅回调。
          if (Array.isArray(payload) && payload.length === 2 && typeof payload[0] === "string") {
            onMessage({ ...message, eventId: payload[0], value: payload[1] as T });
          } else {
            onMessage({ ...message, value: payload as T });
          }
        });
        return () => {
          unsubscribe();
          // subscribe() 返回值只摘除本 handler；必须 kill 托管订阅，否则它在
          // 之后每次重连时仍静默重注册 LIVE，泄漏服务器查询与分发通道。
          const killed = subscription.kill?.();
          // Most cleanup sites need not wait. A bulk writer must wait for the server's KILL ACK.
          void killed?.catch(() => undefined);
          return killed;
        };
      });
    },
    updateRecord: writer.updateRecord,
    createRecord: writer.createRecord,
    deleteRecord: writer.deleteRecord,
    async transaction<T>(run: (tx: SurrealTransactionWriter) => Promise<T>, options?: { retryConflicts: true }): Promise<T> {
      let replayable = false;
      const execute = async () => {
        replayable = false;
        const checkWrite = () => assertWorkspaceConnectionWritable(conn);
        checkWrite();
        const tx = await rawBeginTransaction.call(raw);
        let committing = false;
        let statementError: unknown;
        const logStatement: SurrealQueryLogger = async (sql, bindings, operation) => {
          try {
            return await queryLogger(sql, bindings, operation);
          } catch (error) {
            statementError = error;
            throw error;
          }
        };
        try {
          const txQuery = tx.query;
          const transactionWriter: SurrealTransactionWriter = Object.assign(
            createWriter(tx, logStatement, conn),
            {
              async query<TValue = unknown>(
                sql: string,
                bindings?: Record<string, unknown>,
              ): Promise<TValue[]> {
                checkWrite();
                return await logStatement(sql, bindings, async () => {
                  const collected = await txQuery.call(tx, sql, bindings).collect();
                  return (collected[0] ?? []) as TValue[];
                });
              },
            },
          );
          const result = await run(transactionWriter);
          checkWrite();
          committing = true;
          await tx.commit();
          return result;
        } catch (err) {
          // COMMIT 的结构化冲突已确认整笔回滚。执行中报错则还要拿到
          // CANCEL 成功回执，并确认错误直接来自 tx，而不是业务回调。
          if (committing) {
            replayable = true;
            notifyDatabase(err, logScope?.database);
          }
          try {
            await tx.cancel();
            if (!committing) replayable = err === statementError;
          } catch {
            // 保留原错误；无取消回执不重放执行中的事务。
          }
          throw err;
        }
      };
      return options?.retryConflicts ? runWrite(conn, execute, () => replayable) : execute();
    },
    async readTransaction<T>(run: (tx: Pick<SurrealConn, "query">) => Promise<T>): Promise<T> {
      const tx = await rawBeginTransaction.call(raw);
      try {
        return await run({
          async query<R>(sql: string, bindings?: Record<string, unknown>): Promise<R[]> {
            return await queryLogger(sql, bindings, async () => {
              const results = await tx.query(sql, bindings).collect();
              return (results[0] ?? []) as R[];
            });
          },
        });
      } finally {
        await tx.cancel();
      }
    },
  });
}

export type SurrealClientOptions = {
  factory?: () => SurrealConn;
  environment?: ReconnectEnvironment;
};

export type SurrealClient = {
  prepareTransport(url: string): () => void;
  connectSurreal(input: SurrealConnectInput): Promise<SurrealConn>;
  getSurreal(): SurrealConn;
  closeSurreal(): Promise<void>;
};

function browserFactory(): SurrealConn {
  return createBrowserConn(new Surreal() as unknown as RawDriver);
}

export function createSurrealClient(options: SurrealClientOptions = {}): SurrealClient {
  const factory = options.factory ?? browserFactory;
  let db: SurrealConn | null = null;
  let opening: SurrealConn | null = null;
  let generation = 0;
  let closing = Promise.resolve();
  let warm: { url: string; conn: SurrealConn; release: () => void } | undefined;
  let cancelWarm: (() => void) | undefined;

  function retire(immediate = false): Promise<void> {
    const previous = opening ?? db;
    opening = db = null;
    if (previous) {
      closing = closeSurrealBounded({
        close: () => immediate && previous.retireSession ? previous.retireSession() : previous.close(),
      });
    }
    return closing;
  }

  return {
    // 列表与换票期间只握手，不认证、不选库、不向业务暴露。未就绪时走正常拨号。
    prepareTransport(url) {
      cancelWarm?.();
      if (!/^wss?:\/\//i.test(url) || globalThis.document?.hidden) return () => {};
      const conn = factory();
      let cancelled = false;
      const release = () => {
        clearTimeout(timer);
        globalThis.document?.removeEventListener("visibilitychange", cancel);
        globalThis.window?.removeEventListener("pagehide", cancel);
        if (warm?.conn === conn) warm = undefined;
        if (cancelWarm === cancel) cancelWarm = undefined;
      };
      const cancel = () => {
        if (cancelWarm !== cancel) return;
        cancelled = true;
        release();
        void closeSurrealBounded(conn);
      };
      const timer = setTimeout(cancel, 12_000);
      cancelWarm = cancel;
      globalThis.document?.addEventListener("visibilitychange", cancel);
      globalThis.window?.addEventListener("pagehide", cancel);
      void (async () => {
        await conn.connect(url, dialOptions);
        if (cancelled) await closeSurrealBounded(conn);
        else warm = { url, conn, release };
      })().catch(cancel);
      return cancel;
    },
    async connectSurreal(input) {
      // Fail fast with an actionable message: when VITE_SURREAL_URL is missing,
      // input.url is undefined/"" and surrealdb's parseEndpoint throws an opaque
      // "Cannot read properties of undefined (reading 'href')" deep in its driver.
      if (!input.url) {
        throw new Error(
          "SurrealDB 连接地址为空：请配置 VITE_SURREAL_URL（仓库根 .env，见 .env.example）。",
        );
      }

      const revision = ++generation;
      await retire();
      const superseded = () => new DOMException("Workspace connection superseded", "AbortError");
      if (revision !== generation) throw superseded();
      const scoped = (next: SurrealConn) => {
        (next as SurrealConn & Partial<BrowserQueryLogController>).setQueryLogScope?.({
          namespace: input.namespace,
          database: input.dbName,
        });
        return next;
      };
      const workspace = createWorkspaceConnection(input, () => scoped(factory()), options.environment, () => {
        if (!warm || warm.url !== input.url || warm.conn.status !== "connected") {
          cancelWarm?.();
          return;
        }
        const prepared = warm;
        prepared.release();
        return scoped(prepared.conn);
      });
      opening = workspace.conn;
      try {
        await workspace.open();
        if (revision !== generation) throw superseded();
      } catch (error) {
        await closeSurrealBounded(workspace.conn);
        if (opening === workspace.conn) opening = null;
        throw error;
      }
      opening = null;
      db = workspace.conn;
      return db;
    },
    getSurreal() {
      if (!db) throw new Error("Surreal not connected");
      return db;
    },
    async closeSurreal() {
      cancelWarm?.();
      generation++;
      await retire(true);
    },
  };
}

const defaultClient = createSurrealClient();

export const prepareWorkspaceTransport = defaultClient.prepareTransport;

export function connectSurreal(input: SurrealConnectInput): Promise<SurrealConn> {
  return defaultClient.connectSurreal(input);
}

export function getSurreal(): SurrealConn {
  return defaultClient.getSurreal();
}

/** Retire both an established connection and any connection still opening. */
export function closeSurreal(): Promise<void> {
  return defaultClient.closeSurreal();
}
