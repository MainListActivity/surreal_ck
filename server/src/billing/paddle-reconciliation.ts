import type { SurrealSession } from "surrealdb";
import { z } from "zod";
import { getRootDatabaseSession } from "../db/root-connection";
import { deliverCompanyOpsAlert, sendOpsAlert, type OpsAlert } from "../ops-alert/ops-alert";
import { PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";
import { PaddleApiError, paddlePages, type PaddleConfig, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";

const RECONCILE_INTERVAL_MS = 6 * 60 * 60_000;
const LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_GRACE_MS = 15 * 60_000;
const ALERT_SAMPLE_SIZE = 20;
type ReconcileFailure = "timeout" | "upstream_or_destination" | "request_or_storage";
const scanFailureTitles: Record<ReconcileFailure, string> = {
  timeout: "Paddle 通知对账未完成（超时）",
  upstream_or_destination: "Paddle 通知对账未完成（上游或通知目标）",
  request_or_storage: "Paddle 通知对账未完成（请求或存储）",
};
type MissingEvent = { event_id: string; notification_id: string };
type ReconcileDeps = {
  fetcher?: PaddleFetcher;
  now?: () => number;
  loadRecorded?: typeof loadRecordedPaddleEventIds;
  countStaleEntitlements?: typeof countStalePaidEntitlements;
  onMissing?: (environment: PaddleEnvironment, event: MissingEvent) => void;
  onError?: (reason: ReconcileFailure) => void;
  failureAlert?: (alert: OpsAlert) => Promise<void>;
  alert?: (alert: OpsAlert) => Promise<void>;
};

const stalePaidEntitlements = `
  FROM workspace
  WHERE status = "active"
    AND current_product_entitlement.base_source_kind = "subscription"
    AND current_product_entitlement.product_plan_revision != NONE
    AND IF current_product_entitlement.base_source_id != NONE {
      LET $workspace = id;
      LET $source = type::record(current_product_entitlement.base_source_id);
      (SELECT VALUE id FROM quota_subscription_item
        WHERE workspace = $workspace AND subscription = $source
          AND subscription.source = "provider"
          AND subscription.provider INSIDE ["paddle:sandbox", "paddle:production"]
        LIMIT 1) != []
    } ELSE { false }
    AND (SELECT VALUE id FROM quota_subscription_item
      WHERE active_workspace = $parent.id AND status = "active"
        AND product_plan_revision != NONE
        AND effective_from <= time::now()
        AND (effective_until = NONE OR effective_until > time::now())
        AND (subscription.status INSIDE ["active", "trialing"]
          OR (subscription.status = "past_due"
            AND product_plan_revision.plan.plan_key INSIDE ["hosted_team", "hosted_business"]))
      LIMIT 1) = []
`;

export async function countStalePaidEntitlements(
  signal: AbortSignal,
  getDb: () => Promise<Pick<SurrealSession, "query">> = () => getRootDatabaseSession("_system"),
) {
  const db = await getDb();
  const [rows] = await db.query<[{ count: number }[]]>(
    `SELECT count() AS count ${stalePaidEntitlements} GROUP ALL;`,
  ).signal(signal).collect();
  return rows[0]?.count ?? 0;
}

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
    throw new PaddleApiError("未能唯一识别启用的 Paddle webhook 通知目标");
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

export type ManualReconcileSummary = {
  environment: PaddleEnvironment;
  scannedAt: string;
  durationMs: number;
  notifications:
    | { status: "ok"; missing: MissingEvent[]; alerted: boolean }
    | { status: "failed"; reason: ReconcileFailure; alerted: boolean };
  entitlements:
    | { status: "ok"; stale: number; alerted: boolean }
    | { status: "failed"; alerted: boolean };
};

/**
 * 运维手动对账扫描（按需触发端点用）：与循环体同一语义——通知缺失按 event_id 比对、
 * 告警走同一 key/severity；差别在同步返回明细且由调用方控制频率。
 * 只读：扫描本身不写业务数据，副作用只有 ops_alert。
 */
export async function runManualPaddleReconciliation(
  config: { environment: PaddleEnvironment; apiKey: string },
  signal: AbortSignal,
  deps: ReconcileDeps = {},
): Promise<ManualReconcileSummary> {
  const started = Date.now();
  const summary: ManualReconcileSummary = {
    environment: config.environment,
    scannedAt: new Date(started).toISOString(),
    durationMs: 0,
    notifications: { status: "failed", reason: "request_or_storage", alerted: false },
    entitlements: { status: "failed", alerted: false },
  };
  const budget = AbortSignal.timeout(120_000);
  const scanSignal = AbortSignal.any([signal, budget]);
  await Promise.all([
    (async () => {
      try {
        const missing = await reconcilePaddleNotifications(config, scanSignal, deps);
        let alerted = false;
        if (missing.length > 0) {
          await (deps.alert ?? sendOpsAlert)(missingEventsAlert(config.environment, missing));
          alerted = true;
        }
        summary.notifications = { status: "ok", missing, alerted };
      } catch (error) {
        if (signal.aborted) throw error;
        const reason: ReconcileFailure = budget.aborted || (error instanceof Error && error.name === "TimeoutError")
          ? "timeout" : error instanceof PaddleApiError ? "upstream_or_destination" : "request_or_storage";
        let alerted = false;
        // 手动触发同样遵循「扫描失败绝不报成零漂移」：失败本身告警。
        try {
          await (deps.failureAlert ?? deliverCompanyOpsAlert)({
            key: `paddle-reconciliation:scan-failed:${config.environment}`,
            severity: config.environment === "production" ? "critical" : "warning",
            title: scanFailureTitles[reason],
            detail: { environment: config.environment, trigger: "manual" },
          });
          alerted = true;
        } catch {
          console.error("[paddle-reconciliation] 公司告警未送达", { environment: config.environment, reason });
        }
        summary.notifications = { status: "failed", reason, alerted };
      }
    })(),
    (async () => {
      try {
        const stale = await (deps.countStaleEntitlements ?? countStalePaidEntitlements)(scanSignal);
        let alerted = false;
        if (stale > 0) {
          await (deps.failureAlert ?? deliverCompanyOpsAlert)({
            key: "paddle-reconciliation:stale-entitlements",
            severity: "critical",
            title: "Paddle 对账发现无有效绑定的付费权益指针",
            detail: { count: stale, trigger: "manual" },
          });
          alerted = true;
        }
        summary.entitlements = { status: "ok", stale, alerted };
      } catch (error) {
        if (signal.aborted) throw error;
        let alerted = false;
        try {
          await (deps.failureAlert ?? deliverCompanyOpsAlert)({
            key: "paddle-reconciliation:entitlement-scan-failed",
            severity: "warning",
            title: "Paddle 权益指针对账未完成",
            detail: { trigger: "manual" },
          });
          alerted = true;
        } catch {
          console.error("[paddle-reconciliation] 公司权益对账告警未送达");
        }
        summary.entitlements = { status: "failed", alerted };
      }
    })(),
  ]);
  summary.durationMs = Date.now() - started;
  return summary;
}

export function startPaddleReconciliationLoop(
  config: { environment?: PaddleEnvironment; apiKey?: string; webhookSecret?: string },
  deps: ReconcileDeps = {},
) {
  const { environment, apiKey, webhookSecret } = config;
  if (!environment || !apiKey || !webhookSecret) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scanNotifications = async () => {
    const budget = AbortSignal.timeout(120_000);
    try {
      const missing = await reconcilePaddleNotifications(
        { environment, apiKey },
        AbortSignal.any([controller.signal, budget]),
        deps,
      );
      if (missing.length > 0) void (deps.alert ?? sendOpsAlert)(missingEventsAlert(environment, missing));
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason: ReconcileFailure = budget.aborted || (error instanceof Error && error.name === "TimeoutError")
          ? "timeout" : error instanceof PaddleApiError ? "upstream_or_destination" : "request_or_storage";
        if (deps.onError) deps.onError(reason);
        else console.error("[paddle-reconciliation] 对账失败", { environment, reason });
        // Reconciliation runs every six hours, so waiting for a second failed
        // scan can mask a whole shift. Never report a failed scan as zero drift.
        try {
          await (deps.failureAlert ?? deliverCompanyOpsAlert)({
            key: `paddle-reconciliation:scan-failed:${environment}`,
            severity: environment === "production" ? "critical" : "warning",
            title: scanFailureTitles[reason],
            detail: { environment },
          });
        } catch {
          console.error("[paddle-reconciliation] 公司告警未送达", { environment, reason });
        }
      }
    }
  };
  const scanEntitlements = async () => {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    let alert: OpsAlert | undefined;
    try {
      const count = await (deps.countStaleEntitlements ?? countStalePaidEntitlements)(signal);
      if (count > 0) alert = {
        key: "paddle-reconciliation:stale-entitlements",
        severity: "critical",
        title: "Paddle 对账发现无有效绑定的付费权益指针",
        detail: { count },
      };
    } catch {
      alert = {
        key: "paddle-reconciliation:entitlement-scan-failed",
        severity: "warning",
        title: "Paddle 权益指针对账未完成",
      };
    }
    if (alert && !controller.signal.aborted) {
      try {
        await (deps.failureAlert ?? deliverCompanyOpsAlert)(alert);
      } catch {
        console.error("[paddle-reconciliation] 公司权益对账告警未送达");
      }
    }
  };
  const run = async () => {
    try {
      await Promise.all([scanNotifications(), scanEntitlements()]);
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
