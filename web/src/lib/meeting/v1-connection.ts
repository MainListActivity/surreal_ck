import type { ExitRequest } from "./exit-request";
import { getWebRuntimeConfig } from "../../runtime-config";
import { createApiClient } from "../api";
import { getToken, isAuthenticated, parseUserFromToken } from "../auth";
import { createSurrealClient, type SurrealConn } from "../surreal";
import { tokenMatchesWorkspaceScope } from "../switch-workspace";
import { MeetingRpcError } from "./rpc";
import { closeSurrealBounded } from "../surreal-close";

type QueryConn = Pick<SurrealConn, "query"> & Partial<Pick<SurrealConn, "subscribe">>;
type MemberConn = QueryConn & Pick<SurrealConn, "close">;

type SessionDeps = {
  currentToken(): string | null;
  exchange(dbName: string, sourceToken: string): Promise<{ accessToken: string; expiresIn: number | null }>;
  connect(dbName: string, token: string): Promise<MemberConn>;
};

type PendingConnection = { participant?: string; source: string; expiresAt: number; conn: Promise<MemberConn> };

const defaults: SessionDeps = {
  currentToken: () => isAuthenticated() ? getToken() : null,
  async exchange(dbName, sourceToken) {
    const { api } = createApiClient({ getToken: () => sourceToken });
    const response = await api.api.session["collaboration-scope"].$post(
      { json: { dbName } },
      { init: { cache: "no-store", signal: AbortSignal.timeout(10_000) } },
    );
    if (response.status === 403 || response.status === 409) throw new MeetingRpcError("denied");
    if (!response.ok) throw new MeetingRpcError("unavailable");
    return response.json();
  },
  connect: (dbName, rawToken) => createSurrealClient().connectSurreal({
    url: getWebRuntimeConfig()?.surrealUrl ?? "",
    namespace: "main",
    dbName,
    rawToken,
  }),
};

/** V1 必须以本人 user: RECORD 身份操作；管理员业务连接不参与会议 RPC。 */
export function createMeetingV1Connection(dbName: string, workspaceConn: QueryConn, deps = defaults) {
  const subject = parseUserFromToken(deps.currentToken())?.subject;
  let closed = false;
  let onReady: (() => void) | undefined;
  let watched: QueryConn | undefined;
  let unsubscribe: (() => void) | undefined;

  function watch(conn: QueryConn | undefined) {
    if (watched === conn) return;
    unsubscribe?.();
    watched = conn;
    unsubscribe = conn?.subscribe?.("connected", () => {
      if (!closed && watched === conn) onReady?.();
    });
  }
  let pending: PendingConnection | undefined;

  async function release(): Promise<void> {
    const previous = pending;
    pending = undefined;
    if (previous) await previous.conn.then((conn) => closeSurrealBounded(conn)).catch(() => undefined);
  }

  function isCurrent(token: string): boolean {
    return !closed && deps.currentToken() === token;
  }

  return {
    exitRequest(room: string, join: string, endpoint = getWebRuntimeConfig()?.surrealUrl): ExitRequest | undefined {
      const source = deps.currentToken();
      if (!endpoint || closed || !source || !subject || parseUserFromToken(source)?.subject !== subject) return;
      const token = tokenMatchesWorkspaceScope(source, { dbName, role: "participant" }) ? source
        : pending?.source === source && pending.expiresAt > Date.now() ? pending.participant : undefined;
      if (token) return { endpoint, db: dbName, token, room, join };
    },
    onReconnect(callback: () => void) {
      onReady = callback;
    },
    async query<T>(sql: string, bindings?: Record<string, unknown>): Promise<T[]> {
      const source = deps.currentToken();
      if (closed || !subject || !source || parseUserFromToken(source)?.subject !== subject) {
        void release();
        throw new MeetingRpcError("denied");
      }
      if (tokenMatchesWorkspaceScope(source, { dbName, role: "participant" })) {
        void release();
        watch(workspaceConn);
        return workspaceConn.query<T>(sql, bindings);
      }
      if (!tokenMatchesWorkspaceScope(source, { dbName, role: "admin" })) {
        void release();
        throw new MeetingRpcError("denied");
      }
      if (!pending || pending.source !== source || pending.expiresAt <= Date.now()) {
        void release();
        const entry: PendingConnection = {
          source,
          expiresAt: Number.POSITIVE_INFINITY,
          conn: deps.exchange(dbName, source).then(({ accessToken, expiresIn }) => {
            if (!isCurrent(source) || pending !== entry
              || !tokenMatchesWorkspaceScope(accessToken, { dbName, role: "participant" })
              || parseUserFromToken(accessToken)?.subject !== subject
              || (expiresIn !== null && expiresIn <= 0)) {
              throw new MeetingRpcError("denied");
            }
            if (expiresIn !== null) entry.expiresAt = Date.now() + expiresIn * 1000;
            entry.participant = accessToken;
            return deps.connect(dbName, accessToken);
          }),
        };
        pending = entry;
        void entry.conn.catch(() => {
          if (pending === entry) pending = undefined;
        });
      }
      const entry = pending;
      const conn = await entry.conn;
      if (!isCurrent(source) || pending !== entry) throw new MeetingRpcError("denied");
      watch(conn);
      return conn.query<T>(sql, bindings);
    },
    async close(): Promise<void> {
      closed = true;
      watch(undefined);
      onReady = undefined;
      await release();
    },
  };
}
