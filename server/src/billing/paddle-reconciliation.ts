import type { SurrealSession } from "surrealdb";
import { z } from "zod";
import { getRootDatabaseSession } from "../db/root-connection";
import { sendOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";
import { PADDLE_API_ORIGINS, type PaddleConfig, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";

const RECONCILE_INTERVAL_MS = 6 * 60 * 60_000;
const LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_GRACE_MS = 15 * 60_000;
const ALERT_SAMPLE_SIZE = 20;
type MissingEvent = { event_id: string; notification_id: string };
type ReconcileDeps = {
  fetcher?: PaddleFetcher;
  now?: () => number;
  loadRecorded?: typeof loadRecordedPaddleEventIds;
  onMissing?: (environment: PaddleEnvironment, event: MissingEvent) => void;
  onError?: (reason: string) => void;
  alert?: (alert: OpsAlert) => Promise<void>;
};

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{26}$`, "u"));
const settingId = id("ntfset");
const setting = z.object({
  id: settingId,
  type: z.enum(["url", "email"]),
  active: z.boolean(),
  destination: z.string(),
  traffic_source: z.enum(["platform", "simulation", "all"]).optional(),
});
const notification = z.object({
  id: id("ntf"),
  notification_setting_id: settingId,
  payload: z.object({
    event_id: id("evt"),
    occurred_at: z.iso.datetime({ offset: true }),
  }),
});
const pagination = z.object({
  meta: z.object({ pagination: z.object({ has_more: z.boolean(), next: z.string().nullish() }) }),
});

class PaddleReconcileError extends Error {}

async function* paddlePages<T>(
  config: PaddleConfig,
  path: "/notification-settings" | "/notifications",
  filters: Record<string, string>,
  item: z.ZodType<T>,
  fetcher: PaddleFetcher,
  signal: AbortSignal,
): AsyncGenerator<T[]> {
  const url = new URL(path, PADDLE_API_ORIGINS[config.environment]);
  url.search = new URLSearchParams({ ...filters, per_page: "200" }).toString();
  const cursors = new Set<string>();
  const schema = pagination.extend({ data: z.array(item) });
  for (;;) {
    const response = await fetcher(new URL(url), {
      method: "GET",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Paddle-Version": "1", "Skip-Count": "true" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new PaddleReconcileError(`${path} HTTP ${response.status}`);
    const page = schema.safeParse(await response.json());
    if (!page.success) throw new PaddleReconcileError(`${path} 响应格式无效`);
    yield page.data.data;

    const { has_more, next } = page.data.meta.pagination;
    if (!has_more) return;
    const nextUrl = next ? URL.parse(next, url.href) : null;
    const cursor = nextUrl?.searchParams.get("after");
    if (!nextUrl || nextUrl.origin !== url.origin || nextUrl.pathname !== path || !cursor || cursors.has(cursor)) {
      throw new PaddleReconcileError(`${path} 分页游标无效`);
    }
    cursors.add(cursor);
    url.searchParams.set("after", cursor);
  }
}

export async function loadRecordedPaddleEventIds(
  environment: PaddleEnvironment,
  eventIds: readonly string[],
  signal: AbortSignal,
  getDb: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
) {
  const db = await getDb();
  const [recorded] = await db.query<[string[]]>(
    "SELECT VALUE event_id FROM billing_event WHERE event_id IN $eventIds AND environment = $environment;",
    { eventIds, environment },
  ).signal(signal).collect();
  return recorded;
}

function reportMissing(environment: PaddleEnvironment, event: MissingEvent) {
  console.error("[paddle-reconciliation] 本地缺少 Paddle 事件", { environment, ...event });
}

export async function reconcilePaddleNotifications(
  config: PaddleConfig,
  signal: AbortSignal,
  { fetcher = fetch, now = Date.now, loadRecorded = loadRecordedPaddleEventIds, onMissing = reportMissing }: ReconcileDeps = {},
) {
  const end = now();
  const start = end - LOOKBACK_MS;
  const cutoff = end - DELIVERY_GRACE_MS;
  const destinations = new Set<string>();
  for await (const page of paddlePages(config, "/notification-settings", {}, setting, fetcher, signal)) {
    for (const entry of page) {
      if (entry.active && entry.type === "url" && entry.traffic_source !== "simulation"
          && URL.parse(entry.destination)?.pathname === PADDLE_WEBHOOK_PATH) {
        destinations.add(entry.id);
      }
    }
  }
  const [destination] = destinations;
  if (!destination || destinations.size !== 1) {
    throw new PaddleReconcileError("未能唯一识别启用的 Paddle webhook 通知目标");
  }

  const seen = new Set<string>();
  const missing: MissingEvent[] = [];
  const filters = {
    notification_setting_id: destination,
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
  };
  for await (const page of paddlePages(config, "/notifications", filters, notification, fetcher, signal)) {
    const candidates = new Map<string, string>();
    for (const entry of page) {
      const occurred = Date.parse(entry.payload.occurred_at);
      const eventId = entry.payload.event_id;
      if (entry.notification_setting_id !== destination || occurred < start || occurred > cutoff || seen.has(eventId)) continue;
      seen.add(eventId);
      candidates.set(eventId, entry.id);
    }
    if (candidates.size === 0) continue;
    const recorded = new Set(await loadRecorded(config.environment, [...candidates.keys()], signal));
    signal.throwIfAborted();
    for (const [event_id, notification_id] of candidates) {
      if (recorded.has(event_id)) continue;
      missing.push({ event_id, notification_id });
      onMissing(config.environment, { event_id, notification_id });
    }
  }
  return missing;
}

function missingEventsAlert(environment: PaddleEnvironment, missing: readonly MissingEvent[]): OpsAlert {
  const sample = missing.slice(0, ALERT_SAMPLE_SIZE);
  return {
    key: `paddle-reconciliation:missing-events:${environment}`,
    severity: "critical",
    title: "Paddle 对账发现本地缺少事件",
    detail: {
      environment,
      count: missing.length,
      event_ids: sample.map((event) => event.event_id),
      notification_ids: sample.map((event) => event.notification_id),
    },
  };
}

export function startPaddleReconciliationLoop(
  config: { environment?: PaddleEnvironment; apiKey?: string; webhookSecret?: string },
  deps: ReconcileDeps = {},
) {
  const { environment, apiKey, webhookSecret } = config;
  if (!environment || !apiKey || !webhookSecret) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      const missing = await reconcilePaddleNotifications(
        { environment, apiKey },
        AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        deps,
      );
      if (missing.length > 0) void (deps.alert ?? sendOpsAlert)(missingEventsAlert(environment, missing));
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error instanceof PaddleReconcileError ? error.message : "请求失败、超时或数据库不可用";
        if (deps.onError) deps.onError(reason);
        else console.error("[paddle-reconciliation] 对账失败", { environment, reason });
      }
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(() => void run(), RECONCILE_INTERVAL_MS);
    }
  };
  void run();
  return {
    stop() {
      controller.abort();
      clearTimeout(timer);
    },
  };
}
