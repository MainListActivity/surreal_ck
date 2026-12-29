import { activityRuntime } from "./i18n/activity-runtime";
import { getSurreal, type LiveMessage, type SurrealConn } from "./surreal";
import {
  aggregateActivity,
  loadActivityRows,
  normalizeRow,
  type ActivityEventRow,
  type ActivityFeedItem,
} from "./activity-feed";

/**
 * Reactive 首页动态 store。读取 / 聚合逻辑在 activity-feed.ts（已单测）；这里只管
 * runes 响应式 + LIVE 订阅生命周期 + actor 显示名映射。
 *
 * 写入由引擎层 DEFINE EVENT 负责（HR-14/15），前端零写。LIVE 订阅把新事件插到行表头，
 * 重新聚合后镜像进 $state，动态 tab 即时刷新。
 */

type FeedState = {
  loading: boolean;
  failed: boolean;
  /** 原始行（created_at DESC），LIVE CREATE 插表头；聚合在 derived 里做。 */
  rows: ActivityEventRow[];
  /** actor user id → 显示名。 */
  users: Record<string, string | (() => string)>;
};

function createActivityFeed() {
  const state = $state<FeedState>({ loading: false, failed: false, rows: [], users: {} });
  let unsub: (() => void) | null = null;
  let lifetime: AbortController | undefined;
  let retryRows: (() => Promise<void>) | undefined;

  const items = $derived(aggregateActivity(state.rows));

  async function loadUsers(conn: SurrealConn, signal: AbortSignal): Promise<void> {
    try {
      const rows = await conn.query<Record<string, unknown>>(
        "SELECT id, display_name, email, kind FROM user",
      );
      const map: Record<string, string | (() => string)> = {};
      for (const r of rows) {
        const id = String(r.id);
        const name =
          (typeof r.display_name === "string" && r.display_name) ||
          (typeof r.email === "string" && r.email) ||
          (r.kind === "virtual" ? () => activityRuntime().assistant : () => activityRuntime().unknownUser);
        map[id] = name;
      }
      if (!signal.aborted) state.users = map;
    } catch {
      // 显示名解析失败不阻断动态：actorName 回退到 actorId。
    }
  }

  function applyMessage(rows: ActivityEventRow[], msg: LiveMessage): ActivityEventRow[] {
    if (msg.action === "CREATE") {
      const row = normalizeRow(msg.value);
      return [row, ...rows.filter((item) => item.id !== row.id)].slice(0, 50);
    }
    if (msg.action === "DELETE") {
      const id = String(msg.value?.id ?? "");
      return rows.filter((item) => item.id !== id);
    }
    return rows;
  }

  /** 初次进入「动态」tab 时调用：load 一次 + 起 LIVE 订阅（幂等，重复调用只起一次）。 */
  async function start(): Promise<void> {
    if (lifetime) return;
    let conn: SurrealConn;
    try { conn = getSurreal(); } catch {
      state.loading = false;
      state.failed = true;
      retryRows = async () => { await start(); };
      return;
    }
    const controller = new AbortController();
    lifetime = controller;
    const { signal } = controller;
    let pending: LiveMessage[] | undefined;
    let pendingRead: AbortController | undefined;
    state.rows = [];
    state.users = {};
    state.failed = false;

    async function loadRows() {
      pendingRead?.abort();
      const attempt = new AbortController();
      pendingRead = attempt;
      const buffer: LiveMessage[] = [];
      pending = buffer;
      state.loading = true;
      try {
        const readSignal = AbortSignal.any([signal, attempt.signal, AbortSignal.timeout(20_000)]);
        const rows = await loadActivityRows(conn, 50, readSignal);
        if (!signal.aborted && pending === buffer) {
          state.rows = buffer.reduce(applyMessage, rows);
          state.failed = false;
        }
      } catch {
        // 保留最后一次成功读取的动态，但失败不能冒充空列表。
        if (!signal.aborted && pending === buffer) state.failed = true;
      } finally {
        if (!signal.aborted && pending === buffer) {
          pending = undefined;
          pendingRead = undefined;
          state.loading = false;
        }
      }
    }

    retryRows = async () => {
      if (!signal.aborted && !state.loading) await loadRows();
    };
    void loadUsers(conn, signal);
    void loadRows();
    try {
      const stop = await conn.liveTable("activity_event", (msg) => {
        if (signal.aborted) return;
        pending?.push(msg);
        state.rows = applyMessage(state.rows, msg);
        if (msg.action === "CREATE") {
          const { actor } = normalizeRow(msg.value);
          if (actor && state.users[actor] === undefined) void loadUsers(conn, signal);
        }
      }, {
        signal,
        onPaused: () => {
          pending = undefined;
          pendingRead?.abort();
          pendingRead = undefined;
          state.loading = false;
          state.failed = true;
        },
        onSubscribed: () => void loadRows(),
      });
      if (signal.aborted) stop(); else unsub = stop;
    } catch {
      // LIVE 起不来不致命：load 已经有初始数据，只是不实时。
    }
  }

  /** 组件卸载时调用，退订 LIVE。 */
  function stop(): void {
    lifetime?.abort();
    lifetime = undefined;
    retryRows = undefined;
    state.rows = [];
    state.users = {};
    state.loading = false;
    state.failed = false;
    unsub?.();
    unsub = null;
  }

  function actorName(item: ActivityFeedItem): string {
    if (!item.actorId) return activityRuntime().system;
    const name = state.users[item.actorId];
    return typeof name === "function" ? name() : name ?? item.actorId;
  }

  return {
    get loading(): boolean { return state.loading; },
    get failed(): boolean { return state.failed; },
    retryRead: async () => { await retryRows?.(); },
    get items(): ActivityFeedItem[] { return items; },
    start,
    stop,
    actorName,
  };
}

export const activityFeed = createActivityFeed();
