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
  closeAll(): Promise<void>;
  size(): number;
};

export type RootSessionPoolOptions = SessionTimeouts & {
  maxSessions?: number;
};

const DEFAULT_MAX_SESSIONS = 20;

function sessionKey(namespace: string, database: string): string {
  return `${namespace}/${database}`;
}

export function createRootSessionPool<TSession extends RootDatabaseSession>(
  source: RootSessionSource<TSession>,
  options: RootSessionPoolOptions = {},
): RootSessionPool<TSession> {
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessions = new Map<string, Promise<TSession>>();

  function evictIfNeeded(): void {
    while (sessions.size > maxSessions) {
      const oldest = sessions.entries().next().value;
      if (!oldest) return;

      const [key, sessionPromise] = oldest;
      sessions.delete(key);
      void sessionPromise.then(session => closeSession(session, options), () => undefined);
    }
  }

  return {
    async get(database, namespace) {
      const key = sessionKey(namespace, database);
      const existing = sessions.get(key);
      if (existing) {
        sessions.delete(key);
        sessions.set(key, existing);
        return existing;
      }

      const creating = openSession(source, database, namespace, options);

      sessions.set(key, creating);
      try {
        const session = await creating;
        evictIfNeeded();
        return session;
      } catch (error) {
        if (sessions.get(key) === creating) {
          sessions.delete(key);
        }
        throw error;
      }
    },

    async closeAll() {
      const pending = [...sessions.values()];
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
