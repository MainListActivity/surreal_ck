import { onWorkspaceRemoval } from "./workspace-removal";
import { env } from "../env";
import { createRootSessionSource } from "./root-connection";
import { closeRootSessionBounded } from "./root-session-pool";

type SweepSession = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string): Promise<unknown>;
};

const SWEEP_INTERVAL_MS = 30_000;
const MAX_BATCHES_PER_WORKSPACE = 8;
const MEETING_DATA_PROBE_CACHE_MS = 60_000;
const MEETING_DATA_PROBE = `
  SELECT VALUE id FROM roster_meeting LIMIT 1;
  SELECT VALUE id FROM native_meeting_room LIMIT 1;
  SELECT VALUE id FROM meeting_v2_room LIMIT 1;
`;
const SWEEP_WORKSPACE = `
  RETURN IF (SELECT VALUE version FROM ONLY schema_version:current) >= 64 {
    fn::meeting_gc()
  } ELSE { false };
`;

export function createNativeMeetingBatchRunner(
  surrealUrl: string,
  getAccessToken: () => string | undefined,
  fetcher = fetch,
) {
  const url = new URL(surrealUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported SurrealDB URL protocol");
  }
  url.pathname = url.pathname.replace(/\/rpc\/?$/, "/").replace(/\/?$/, "/sql");
  url.search = "";
  url.hash = "";

  return async (namespace: string, database: string, cancel?: AbortSignal): Promise<boolean> => {
    const token = getAccessToken();
    if (!token) throw new Error("Missing root session access token");

    // RPC 和 SurrealQL 的 USE 都可能重新建出已删除的库；HTTP scope 只为本次查询选库。
    const response = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(SWEEP_INTERVAL_MS)]) : AbortSignal.timeout(SWEEP_INTERVAL_MS),
      headers: {
        authorization: `Bearer ${token}`,
        "surreal-ns": namespace,
        "surreal-db": database,
        "content-type": "text/plain",
        accept: "application/json",
      },
      body: SWEEP_WORKSPACE,
    });
    if (!response.ok) throw new Error(`Meeting sweep HTTP status ${response.status}`);
    const rows: unknown = await response.json();
    const statement = Array.isArray(rows) ? rows[0] : undefined;
    if (statement?.status !== "OK" || typeof statement.result !== "boolean") {
      throw new Error("Meeting sweep statement failed");
    }
    return statement.result;
  };
}

/**
 * 只探测会议表是否有数据，不执行 meeting_gc。空库结果会缓存 60 秒，避免
 * 每个 30 秒 sweep 都对没有会议的工作区发起 GC 调用。探测失败按“有数据”处理，
 * 不能因为探针异常而跳过清理。
 */
export function createNativeMeetingDataProbeRunner(
  surrealUrl: string,
  getAccessToken: () => string | undefined,
  fetcher = fetch,
) {
  const url = new URL(surrealUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported SurrealDB URL protocol");
  }
  url.pathname = url.pathname.replace(/\/rpc\/?$/, "/").replace(/\/?$/, "/sql");
  url.search = "";
  url.hash = "";

  return async (namespace: string, database: string, cancel?: AbortSignal): Promise<boolean> => {
    const token = getAccessToken();
    if (!token) throw new Error("Missing root session access token");
    const response = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
      headers: {
        authorization: `Bearer ${token}`,
        "surreal-ns": namespace,
        "surreal-db": database,
        "content-type": "text/plain",
        accept: "application/json",
      },
      body: MEETING_DATA_PROBE,
    });
    if (!response.ok) throw new Error(`Meeting data probe HTTP status ${response.status}`);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || rows.length !== 3) throw new Error("Meeting data probe response invalid");
    for (const statement of rows) {
      if (typeof statement !== "object" || statement === null || !("status" in statement) || statement.status !== "OK") {
        throw new Error("Meeting data probe statement failed");
      }
      if (!("result" in statement) || !Array.isArray(statement.result)) {
        throw new Error("Meeting data probe result invalid");
      }
      if (statement.result.length > 0) return true;
    }
    return false;
  };
}

export async function sweepNativeMeetingWorkspaces(
  session: SweepSession,
  namespace: string,
  runBatch: ReturnType<typeof createNativeMeetingBatchRunner>,
  onError: (database: string) => void,
  shouldContinue = () => true,
  hasMeetingData?: (namespace: string, database: string, cancel?: AbortSignal) => Promise<boolean>,
): Promise<void> {
  // 先监听再取快照，覆盖列举期间已完成的删除。每轮结束即释放，不保留历史库名。
  const removed = new Set<string>();
  let current: { database: string; controller: AbortController } | undefined;
  const unsubscribe = onWorkspaceRemoval(database => {
    removed.add(database);
    if (current?.database === database) current.controller.abort();
  });
  try {
    await session.use({ namespace, database: "_system" });
    // 保留失效工作区的会议记录；清理仅在恢复可写后继续。
    const result = await session.query(`SELECT VALUE db_name FROM workspace
      WHERE status IN ['active', 'archived'] AND !fn::hosted_workspace_write_state(id).read_only;
      RETURN object::keys((INFO FOR NS).databases);`);
    const databases = Array.isArray(result) ? result[0] : undefined;
    if (!Array.isArray(result) || !Array.isArray(databases) || !Array.isArray(result[1])) throw new Error("invalid meeting sweep catalog");
    const physical = new Set<unknown>(result[1]);
    let swept = 0;
    for (const database of databases) {
      if (!shouldContinue()) return;
      if (typeof database !== "string" || removed.has(database) || !physical.has(database)) continue;
      current = { database, controller: new AbortController() };
      try {
        if (hasMeetingData && !await hasMeetingData(namespace, database, current.controller.signal)) continue;
        for (let i = 0; i < MAX_BATCHES_PER_WORKSPACE && shouldContinue(); i += 1) {
          if (removed.has(database) || !await runBatch(namespace, database, current.controller.signal)) break;
        }
      } catch {
        if (!removed.has(database)) onError(database);
      } finally {
        current = undefined;
      }
      swept += 1;
      if (swept % 16 === 0) Bun.gc(true); // 首轮全量 sweep 的短命对象按批释放，避免随工作区数叠峰。
    }
  } finally {
    unsubscribe();
  }
}

export function startNativeMeetingGc(): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> | undefined;
  const meetingDataProbeCache = new Map<string, { checkedAt: number; hasData: boolean }>();
  const tick = () => {
    if (stopped || running) return;
    running = (async () => {
      const session = await createRootSessionSource().newSession();
      try {
        const runBatch = createNativeMeetingBatchRunner(env.SURREAL_URL, () => session.accessToken);
        const probe = createNativeMeetingDataProbeRunner(env.SURREAL_URL, () => session.accessToken);
        await sweepNativeMeetingWorkspaces(session, env.SURREAL_NS, runBatch, (database) => {
          console.warn("[native-meeting-gc] workspace sweep failed; will retry", { database });
        }, () => !stopped, async (namespace, database, cancel) => {
          const cached = meetingDataProbeCache.get(database);
          const now = Date.now();
          if (cached && now - cached.checkedAt < MEETING_DATA_PROBE_CACHE_MS) return cached.hasData;
          let hasData = true;
          try {
            hasData = await probe(namespace, database, cancel);
          } catch {
            // 探针失败不能阻止 GC，下一轮仍会重试探针。
            hasData = true;
          }
          meetingDataProbeCache.set(database, { checkedAt: now, hasData });
          return hasData;
        });
      } finally {
        await closeRootSessionBounded(session);
      }
    })().catch(() => {
      console.warn("[native-meeting-gc] sweep failed; will retry");
    }).finally(() => { running = undefined; });
  };
  tick();
  const timer = setInterval(tick, SWEEP_INTERVAL_MS);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
