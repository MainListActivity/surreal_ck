import { InvalidSessionError, NotFoundError } from "surrealdb";
import { withDeadline } from "./operation-deadline";

export type RootDatabaseSession = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  closeSession(): Promise<unknown>;
};

export type RootSessionSource<TSession extends RootDatabaseSession = RootDatabaseSession> = {
  newSession(signal?: AbortSignal): Promise<TSession>;
};

type RootSessionGetter<TSession> = (database: string, namespace: string) => Promise<TSession>;

const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;
type SessionTimeouts = { openTimeoutMs?: number; closeTimeoutMs?: number };

export class RootSessionOpenTimeout extends Error {
  constructor() {
    super("root database session opening timed out");
  }
}

export function closeRootSessionBounded(session: RootDatabaseSession, timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS): Promise<void> {
  return withDeadline(timeoutMs,
    new Error("root database session closing timed out"), () => session.closeSession()).then(() => undefined, () => undefined);
}

function closeSession(session: RootDatabaseSession, options: SessionTimeouts) {
  return closeRootSessionBounded(session, options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
}

function openSession<TSession extends RootDatabaseSession>(
  source: RootSessionSource<TSession>, database: string, namespace: string, options: SessionTimeouts,
) {
  return withDeadline(options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS, new RootSessionOpenTimeout(), async signal => {
    const session = await source.newSession(signal);
    let closedOnAbort = false;
    const close = () => {
      closedOnAbort = true;
      void closeSession(session, options);
    };
    signal.addEventListener("abort", close, { once: true });
    try {
      signal.throwIfAborted();
      await session.use({ namespace, database });
      signal.throwIfAborted();
      return session;
    } catch (error) {
      if (signal.aborted) {
        if (!closedOnAbort) close();
      } else {
        await closeSession(session, options);
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", close);
    }
  });
}

export async function withScopedRootSessions<TSession extends RootDatabaseSession, TResult>(
  source: RootSessionSource<TSession>,
  run: (get: RootSessionGetter<TSession>) => Promise<TResult>,
  options: SessionTimeouts = {},
): Promise<TResult> {
  const sessions: Promise<TSession>[] = [];
  try {
    return await run(async (database, namespace) => {
      const opening = openSession(source, database, namespace, options);
      sessions.push(opening);
      return opening;
    });
  } finally {
    await Promise.allSettled(sessions.map(async (opening) => {
      const session = await opening;
      await closeSession(session, options);
    }));
  }
}

export type RootSessionPool<TSession extends RootDatabaseSession = RootDatabaseSession> = {
  get(database: string, namespace: string): Promise<TSession>;
  withPinned<TResult>(database: string, namespace: string, run: (session: TSession) => Promise<TResult>): Promise<TResult>;
  closeAll(): Promise<void>;
  size(): number;
};

export type RootSessionPoolOptions = SessionTimeouts & {
  maxSessions?: number;
  onEvict?: (event: { database: string; namespace: string; poolSize: number; inUse: boolean }) => void;
};

const DEFAULT_MAX_SESSIONS = 20;

function sessionKey(namespace: string, database: string): string {
  return `${namespace}/${database}`;
}

type PoolEntry<TSession extends RootDatabaseSession> = {
  promise: Promise<TSession>;
  pins: number;
  activeOps: number;
  database: string;
  namespace: string;
  invalidated?: boolean;
  closeStarted?: boolean;
};

type QueryShaped = Record<PropertyKey, unknown>;

function isQueryShaped(value: unknown): value is QueryShaped {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as QueryShaped).then === "function"
  );
}

function isInUse<TSession extends RootDatabaseSession>(entry: PoolEntry<TSession>): boolean {
  return entry.pins > 0 || entry.activeOps > 0;
}

function wrapQueryForInUse(
  query: unknown,
  acquireOp: () => void,
  releaseOp: () => void,
  onQueryError: (error: unknown) => void,
): unknown {
  if (query === null || (typeof query !== "object" && typeof query !== "function")) {
    return query;
  }
  const target = query as QueryShaped;
  const observe = (execute: () => unknown): Promise<unknown> => {
    acquireOp();
    try {
      return Promise.resolve(execute()).catch(error => {
        onQueryError(error);
        throw error;
      }).finally(releaseOp);
    } catch (error) {
      onQueryError(error);
      releaseOp();
      throw error;
    }
  };
  return new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop);
      if (typeof value !== "function") return value;
      if (prop === "then" || prop === "catch" || prop === "finally") {
        // Observe the query itself before user callbacks consume any error.
        return (...args: unknown[]) => {
          const settled = observe(() => t);
          return Reflect.apply(settled[prop], settled, args);
        };
      }
      if (prop === "collect" || prop === "responses") {
        return (...args: unknown[]) => observe(() => Reflect.apply(value, t, args));
      }
      if (prop === "stream" || prop === "rows" || prop === "statements") {
        return (...args: unknown[]) => {
          const iterable = Reflect.apply(value, t, args) as AsyncIterable<unknown>;
          if (!iterable || typeof iterable[Symbol.asyncIterator] !== "function") {
            return iterable;
          }
          return {
            async *[Symbol.asyncIterator]() {
              acquireOp();
              try {
                yield* iterable;
              } catch (error) {
                onQueryError(error);
                throw error;
              } finally {
                releaseOp();
              }
            },
          };
        };
      }
      return (...args: unknown[]) => {
        const result = Reflect.apply(value, t, args);
        return isQueryShaped(result) ? wrapQueryForInUse(result, acquireOp, releaseOp, onQueryError) : result;
      };
    },
  });
}

function wrapTransactionForInUse<TTx>(tx: TTx, release: () => void): TTx {
  if (tx === null || (typeof tx !== "object" && typeof tx !== "function")) {
    return tx;
  }
  const target = tx as Record<PropertyKey, unknown>;
  const wrapFinisher = (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    try {
      const result = Reflect.apply(fn, target, args);
      return Promise.resolve(result).finally(release);
    } catch (error) {
      release();
      throw error;
    }
  };
  const wrappedMethods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
  for (const method of ["commit", "cancel"] as const) {
    const original = Reflect.get(target, method);
    if (typeof original === "function") {
      wrappedMethods.set(method, wrapFinisher(original as (...args: unknown[]) => unknown));
    }
  }
  if (wrappedMethods.size === 0) {
    release();
    return tx;
  }
  let useProxy = false;
  for (const [method, wrapped] of wrappedMethods) {
    try {
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value: wrapped,
      });
    } catch {
      useProxy = true;
    }
  }
  if (!useProxy) return tx;
  return new Proxy(target, {
    get(t, prop, receiver) {
      const wrapped = wrappedMethods.get(prop);
      if (wrapped) return wrapped;
      const value = Reflect.get(t, prop, receiver);
      return typeof value === "function" ? value.bind(t) : value;
    },
  }) as TTx;
}

const trackedSessions = new WeakSet<object>();

function trackSessionInUse<TSession extends RootDatabaseSession>(
  session: TSession,
  entry: PoolEntry<TSession>,
  onRelease: () => void,
  onQueryError: (error: unknown) => void,
): TSession {
  if (session === null || typeof session !== "object" || trackedSessions.has(session)) {
    return session;
  }
  trackedSessions.add(session);
  const target = session as unknown as Record<PropertyKey, unknown>;
  const rawQuery = Reflect.get(target, "query");
  const rawBeginTransaction = Reflect.get(target, "beginTransaction");

  const wrappedQuery = typeof rawQuery === "function"
    ? (...args: unknown[]) => {
        let started = false;
        let released = false;
        const acquireOp = () => {
          if (started) return;
          started = true;
          entry.activeOps += 1;
        };
        const releaseOp = () => {
          if (!started || released) return;
          released = true;
          entry.activeOps -= 1;
          onRelease();
        };
        try {
          const realQuery = Reflect.apply(rawQuery as (...a: unknown[]) => unknown, session, args);
          return wrapQueryForInUse(realQuery, acquireOp, releaseOp, onQueryError);
        } catch (error) {
          onQueryError(error);
          throw error;
        }
      }
    : undefined;

  const wrappedBeginTransaction = typeof rawBeginTransaction === "function"
    ? (...args: unknown[]) => {
        entry.activeOps += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          entry.activeOps -= 1;
          onRelease();
        };
        let pending: Promise<unknown>;
        try {
          pending = Promise.resolve(
            Reflect.apply(rawBeginTransaction as (...a: unknown[]) => unknown, session, args),
          );
        } catch (error) {
          release();
          throw error;
        }
        return pending.then(
          tx => wrapTransactionForInUse(tx, release),
          error => {
            release();
            throw error;
          },
        );
      }
    : undefined;

  let useProxy = false;
  if (wrappedQuery) {
    try {
      Object.defineProperty(target, "query", {
        configurable: true,
        writable: true,
        value: wrappedQuery,
      });
    } catch {
      useProxy = true;
    }
  }
  if (wrappedBeginTransaction) {
    try {
      Object.defineProperty(target, "beginTransaction", {
        configurable: true,
        writable: true,
        value: wrappedBeginTransaction,
      });
    } catch {
      useProxy = true;
    }
  }
  if (!useProxy) return session;
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "query" && wrappedQuery) return wrappedQuery;
      if (prop === "beginTransaction" && wrappedBeginTransaction) return wrappedBeginTransaction;
      return Reflect.get(t, prop, receiver);
    },
  }) as unknown as TSession;
}

export function isMissingRootSession(error: unknown): boolean {
  return error instanceof InvalidSessionError
    || (error instanceof NotFoundError && error.details?.kind === "Session");
}

export function createRootSessionPool<TSession extends RootDatabaseSession>(
  source: RootSessionSource<TSession>,
  options: RootSessionPoolOptions = {},
): RootSessionPool<TSession> {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessions = new Map<string, PoolEntry<TSession>>();

  function closeInvalidatedEntry(entry: PoolEntry<TSession>): void {
    if (!entry.invalidated || entry.closeStarted || isInUse(entry)) return;
    entry.closeStarted = true;
    void entry.promise.then(session => closeSession(session, options), () => undefined);
  }

  function invalidate(key: string, entry: PoolEntry<TSession>): void {
    // Late failures from the retired entry must never evict its replacement.
    if (sessions.get(key) !== entry) return;
    sessions.delete(key);
    entry.invalidated = true;
    closeInvalidatedEntry(entry);
  }

  function evictIfNeeded(): void {
    while (sessions.size > maxSessions) {
      const oldest = [...sessions.entries()].find(([, entry]) => !isInUse(entry));
      if (!oldest) return;

      const [key, entry] = oldest;
      const poolSize = sessions.size;
      sessions.delete(key);
      options.onEvict?.({
        database: entry.database,
        namespace: entry.namespace,
        poolSize,
        inUse: isInUse(entry),
      });
      void entry.promise.then(session => closeSession(session, options), () => undefined);
    }
  }

  function createEntry(key: string, database: string, namespace: string): PoolEntry<TSession> {
    const entry: PoolEntry<TSession> = {
      promise: undefined as unknown as Promise<TSession>,
      pins: 0,
      activeOps: 0,
      database,
      namespace,
    };
    entry.promise = openSession(source, database, namespace, options).then(session =>
      trackSessionInUse(session, entry, () => {
        closeInvalidatedEntry(entry);
        evictIfNeeded();
      }, error => {
        if (isMissingRootSession(error)) {
          invalidate(key, entry);
        }
      }),
    );
    sessions.set(key, entry);
    return entry;
  }

  return {
    async get(database, namespace) {
      const key = sessionKey(namespace, database);
      const existing = sessions.get(key);
      if (existing) {
        sessions.delete(key);
        sessions.set(key, existing);
        return existing.promise;
      }

      const entry = createEntry(key, database, namespace);
      try {
        const session = await entry.promise;
        evictIfNeeded();
        return session;
      } catch (error) {
        if (sessions.get(key) === entry) {
          sessions.delete(key);
        }
        throw error;
      }
    },

    async withPinned(database, namespace, run) {
      const key = sessionKey(namespace, database);
      let entry = sessions.get(key);
      if (!entry) {
        entry = createEntry(key, database, namespace);
      } else {
        sessions.delete(key);
        sessions.set(key, entry);
      }
      entry.pins += 1;
      try {
        let session: TSession;
        try {
          session = await entry.promise;
        } catch (error) {
          if (sessions.get(key) === entry) sessions.delete(key);
          throw error;
        }
        evictIfNeeded();
        return await run(session);
      } finally {
        entry.pins -= 1;
        closeInvalidatedEntry(entry);
        evictIfNeeded();
      }
    },

    async closeAll() {
      const pending = [...sessions.values()].map(entry => entry.promise);
      sessions.clear();
      await Promise.all(
        pending.map(async (sessionPromise) => {
          try {
            const session = await sessionPromise;
            await closeSession(session, options);
          } catch {
            // Closing is best-effort during shutdown.
          }
        }),
      );
    },

    size() {
      return sessions.size;
    },
  };
}
