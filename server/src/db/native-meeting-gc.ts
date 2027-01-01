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
function meetingDataProbeSql(allowMeeting: boolean): string {
  // 只读工作区只检查127控制数据；旧会议探测/清理保持禁用。
  const meeting = allowMeeting ? `
    SELECT VALUE id FROM roster_meeting LIMIT 1;
    SELECT VALUE id FROM native_meeting_room LIMIT 1;
    SELECT VALUE id FROM meeting_v2_room LIMIT 1;
  ` : "RETURN []; RETURN []; RETURN [];";
  return `${meeting}
    RETURN IF (SELECT VALUE version FROM ONLY schema_version:current) >= 127 {
      fn::group_control_has_data()
    } ELSE { false };
  `;
}
type SweepData = { meeting: boolean; group: boolean };

function sweepWorkspaceSql(data: SweepData): string {
  return `
    RETURN IF true {
      LET $meeting_more = IF ${data.meeting ? "true" : "false"} AND (SELECT VALUE version FROM ONLY schema_version:current) >= 64 {
        fn::meeting_gc()
      } ELSE { false };
      LET $group_more = IF ${data.group ? "true" : "false"} AND (SELECT VALUE version FROM ONLY schema_version:current) >= 127 {
        fn::group_control_gc()
      } ELSE { false };
      $meeting_more OR $group_more;
    } ELSE { false };
  `;
}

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

  return async (namespace: string, database: string, cancel?: AbortSignal, data: SweepData = { meeting: true, group: true }): Promise<boolean> => {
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
      body: sweepWorkspaceSql(data),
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
 * 同一个 HTTP 探测分别记录原会议和127群控的是否有数据，不执行 GC。
 * 空数据结果缓存60秒，群控有数据也不会额外调用空的 meeting_gc。
 * 探测失败按“有数据”处理，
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

  return async (namespace: string, database: string, cancel?: AbortSignal, allowMeeting = true): Promise<SweepData> => {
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
      body: meetingDataProbeSql(allowMeeting),
    });
    if (!response.ok) throw new Error(`Meeting data probe HTTP status ${response.status}`);
    const rows: unknown = await response.json();
    if (!Array.isArray(rows) || rows.length !== 4) throw new Error("Meeting data probe response invalid");
    const group = rows[3];
    if (group?.status !== "OK" || typeof group.result !== "boolean") {
      throw new Error("Group control data probe statement failed");
    }
    let meeting = false;
    for (const statement of rows.slice(0, 3)) {
      if (typeof statement !== "object" || statement === null || !("status" in statement) || statement.status !== "OK") {
        throw new Error("Meeting data probe statement failed");
      }
      if (!("result" in statement) || !Array.isArray(statement.result)) {
        throw new Error("Meeting data probe result invalid");
      }
      if (statement.result.length > 0) meeting = true;
    }
    return { meeting, group: group.result };
  };
}

export async function sweepNativeMeetingWorkspaces(
  session: SweepSession,
  namespace: string,
  runBatch: ReturnType<typeof createNativeMeetingBatchRunner>,
  onError: (database: string) => void,
  shouldContinue = () => true,
  hasMeetingData?: (namespace: string, database: string, cancel?: AbortSignal, allowMeeting?: boolean) => Promise<SweepData>,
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
    // 保留原前两个目录结果（可写库名、物理库名）。同一请求追加127目录；
    // 旧会议只有两个目录均确认可写才运行，读态翻转时保守只清群控。
    const result = await session.query(`SELECT VALUE db_name FROM workspace
      WHERE status IN ['active', 'archived'] AND !fn::hosted_workspace_write_state(id).read_only;
      RETURN object::keys((INFO FOR NS).databases);
      SELECT db_name, fn::hosted_workspace_write_state(id).read_only AS read_only FROM workspace
      WHERE status IN ['active', 'archived'];`);
    const writable = Array.isArray(result) ? result[0] : undefined;
    if (!Array.isArray(result) || !Array.isArray(writable) || !Array.isArray(result[1]) || !Array.isArray(result[2])) {
      throw new Error("invalid meeting sweep catalog");
    }
    const physical = new Set<unknown>(result[1]);
    const writableNames = new Set<unknown>(writable);
    const directory = new Map<string, boolean | undefined>();
    for (const entry of result[2]) {
      if (!entry || typeof entry.db_name !== "string") continue;
      const state = typeof entry.read_only === "boolean" ? entry.read_only : undefined;
      // 重复且冲突的状态不能作为可写证据。
      directory.set(entry.db_name, directory.has(entry.db_name) && directory.get(entry.db_name) !== state ? undefined : state);
    }
    const databases = new Set<unknown>([...writable, ...directory.keys()]);
    let swept = 0;
    for (const database of databases) {
      if (!shouldContinue()) return;
      if (typeof database !== "string" || removed.has(database) || !physical.has(database)) continue;
      const readOnly = directory.get(database);
      if (readOnly === undefined) {
        onError(database);
        continue; // 不把缺失/未知权益当可写，也不阻塞其他库。
      }
      const allowMeeting = readOnly === false && writableNames.has(database);
      current = { database, controller: new AbortController() };
      try {
        const probed = hasMeetingData ? await hasMeetingData(namespace, database, current.controller.signal, allowMeeting) : { meeting: allowMeeting, group: true };
        const data = { meeting: probed.meeting && allowMeeting, group: probed.group };
        if (!data.meeting && !data.group) continue;
        for (let i = 0; i < MAX_BATCHES_PER_WORKSPACE && shouldContinue(); i += 1) {
          if (removed.has(database) || !await runBatch(namespace, database, current.controller.signal, data)) break;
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
  const meetingDataProbeCache = new Map<string, { checkedAt: number; allowMeeting: boolean; data: SweepData }>();
  const tick = () => {
    if (stopped || running) return;
    running = (async () => {
      const session = await createRootSessionSource().newSession();
      try {
        const runBatch = createNativeMeetingBatchRunner(env.SURREAL_URL, () => session.accessToken);
        const probe = createNativeMeetingDataProbeRunner(env.SURREAL_URL, () => session.accessToken);
        await sweepNativeMeetingWorkspaces(session, env.SURREAL_NS, runBatch, (database) => {
          console.warn("[native-meeting-gc] workspace sweep failed; will retry", { database });
        }, () => !stopped, async (namespace, database, cancel, allowMeeting = true) => {
          const cached = meetingDataProbeCache.get(database);
          const now = Date.now();
          if (cached && cached.allowMeeting === allowMeeting && now - cached.checkedAt < MEETING_DATA_PROBE_CACHE_MS) return cached.data;
          let data = { meeting: allowMeeting, group: true };
          try {
            data = await probe(namespace, database, cancel, allowMeeting);
          } catch {
            // 探针失败不能阻止 GC，下一轮仍会重试探针。
          }
          meetingDataProbeCache.set(database, { checkedAt: now, allowMeeting, data });
          return data;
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
