import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { PADDLE_API_ORIGINS, type PaddleConfig, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";
import { paddleTimestamp } from "./paddle-api";
import { paddleCountryCode } from "./paddle-store";

const POLL_INTERVAL_MS = 60_000;
const BATCH_SIZE = 20;
const MAX_ATTEMPTS = 12;
const BASE_RETRY_MS = 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;

type Db = Pick<SurrealSession, "query">;
type Task = {
  id: RecordId<"billing_event">;
  event_id: string;
  occurred_at: DateTime;
  attempts?: number;
  transaction_id: string;
  customer_id?: string | null;
  address_id?: string | null;
  subscription_id?: string | null;
  embedded_country?: string | null;
};
type Outcome =
  | { kind: "country"; country: string }
  | { kind: "retry"; reason: string }
  | { kind: "skip"; reason: string };
export type BillingCountryDeps = {
  fetcher?: PaddleFetcher;
  getDb?: () => Promise<Db>;
  now?: () => number;
  log?: (message: string, details: Record<string, unknown>) => void;
};

const address = z.object({
  data: z.object({
    id: z.string(),
    customer_id: z.string(),
    country_code: paddleCountryCode,
    updated_at: paddleTimestamp,
  }),
});

const defaultLog = (message: string, details: Record<string, unknown>) => {
  console.error(`[paddle-billing-country] ${message}`, details);
};

function retryDelay(attempts: number) {
  return Math.min(BASE_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
}

async function lookupAddressCountry(config: PaddleConfig, task: Task, fetcher: PaddleFetcher, signal: AbortSignal): Promise<Outcome> {
  const { customer_id: customerId, address_id: addressId } = task;
  if (!customerId || !addressId) return { kind: "skip", reason: "通知缺少 customer_id 或 address_id" };
  const url = new URL(
    `/customers/${encodeURIComponent(customerId)}/addresses/${encodeURIComponent(addressId)}`,
    PADDLE_API_ORIGINS[config.environment],
  );
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Paddle-Version": "1" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
  } catch {
    signal.throwIfAborted();
    return { kind: "retry", reason: "请求失败或超时" };
  }
  if (response.status === 404) return { kind: "skip", reason: "Paddle 地址不存在" };
  if (!response.ok) return { kind: "retry", reason: `HTTP ${response.status}` };
  const parsed = address.safeParse(await response.json().catch(() => null));
  if (!parsed.success || parsed.data.data.id !== addressId || parsed.data.data.customer_id !== customerId) {
    return { kind: "retry", reason: "地址响应格式无效" };
  }
  // 地址在付款之后被修改时，当前国家不一定是结账时的账单国家，交给运营核对。
  if (parsed.data.data.updated_at.compare(task.occurred_at) > 0) {
    return { kind: "skip", reason: "地址在付款后被修改" };
  }
  return { kind: "country", country: parsed.data.data.country_code };
}

/** 处理一批到期的账单国家回填任务；返回本批处理的任务数。 */
export async function backfillPaddleBillingCountries(
  config: PaddleConfig,
  signal: AbortSignal,
  {
    fetcher = fetch,
    getDb = () => getRootDatabaseSession("_system"),
    now = Date.now,
    log = defaultLog,
  }: BillingCountryDeps = {},
) {
  let db = await getDb();
  const [tasks] = await db.query<[Task[]]>(`
    SELECT id, event_id, occurred_at, billing_country_lookup_attempts AS attempts,
      data.id AS transaction_id, data.customer_id AS customer_id, data.address_id AS address_id,
      data.subscription_id AS subscription_id,
      data.billing_details.address.country_code ?? data.address.country_code AS embedded_country
    FROM billing_event
    WHERE environment = $environment AND billing_country_lookup_at != NONE AND billing_country_lookup_at <= $now
    ORDER BY billing_country_lookup_at LIMIT $limit;
  `, { environment: config.environment, now: new DateTime(new Date(now())), limit: BATCH_SIZE })
    .signal(signal)
    .collect();

  for (const task of tasks) {
    signal.throwIfAborted();
    const embedded = paddleCountryCode.safeParse(task.embedded_country).data;
    const outcome = embedded ? { kind: "country", country: embedded } as const
      : await lookupAddressCountry(config, task, fetcher, signal);
    // 地址国家查询可能经过 Paddle 外部接口，写回前重新取得 root session。
    if (!embedded) db = await getDb();
    const transaction = new RecordId("billing_transaction", [config.environment, task.transaction_id]);
    const subscription = typeof task.subscription_id === "string"
      ? new RecordId("billing_subscription", [config.environment, task.subscription_id])
      : undefined;
    const details = { environment: config.environment, event_id: task.event_id };

    if (outcome.kind === "country") {
      // 只填空值：先到的国家不被覆盖，重复处理同一任务结果不变。
      await retryAtomicConflict(() => db.query(`
        BEGIN TRANSACTION;
        UPDATE $transaction SET billing_country = $country,
          subscription_id = subscription_id ?? $subscriptionId WHERE billing_country = NONE RETURN NONE;
        IF $subscription != NONE {
          UPDATE $subscription SET billing_country = $country WHERE billing_country = NONE RETURN NONE;
        };
        UPDATE $task SET billing_country_lookup_at = NONE, billing_country_lookup_attempts = NONE RETURN NONE;
        COMMIT TRANSACTION;
      `, {
        transaction, subscription, subscriptionId: task.subscription_id ?? undefined,
        country: outcome.country, task: task.id,
      }).signal(signal).collect(), undefined, 3);
      continue;
    }

    const attempts = (task.attempts ?? 0) + 1;
    const giveUp = outcome.kind === "skip" || attempts >= MAX_ATTEMPTS;
    if (giveUp) log("未能回填账单国家，需运营核对", { ...details, reason: outcome.reason, attempts });
    await retryAtomicConflict(() => db.query(
      "UPDATE $task SET billing_country_lookup_at = $next, billing_country_lookup_attempts = $attempts RETURN NONE;",
      {
        task: task.id,
        next: giveUp ? undefined : new DateTime(new Date(now() + retryDelay(attempts))),
        attempts: giveUp ? undefined : attempts,
      },
    ).signal(signal).collect(), undefined, 3);
  }
  return tasks.length;
}

let activeBackfill: { wake(): void } | undefined;

/** Webhook 入库后调用：只排一次后台处理，不等待 Paddle API。 */
export function requestPaddleBillingCountryBackfill() {
  activeBackfill?.wake();
}

export function startPaddleBillingCountryBackfill(
  config: { environment?: PaddleEnvironment; apiKey?: string },
  deps: BillingCountryDeps & { pollIntervalMs?: number } = {},
) {
  const { environment, apiKey } = config;
  if (!environment || !apiKey) return undefined;
  const { pollIntervalMs = POLL_INTERVAL_MS, log = defaultLog } = deps;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;

  const schedule = (delay: number) => {
    clearTimeout(timer);
    if (!controller.signal.aborted) timer = setTimeout(() => void run(), delay);
  };
  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    let full = false;
    try {
      const processed = await backfillPaddleBillingCountries(
        { environment, apiKey },
        AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        deps,
      );
      full = processed >= BATCH_SIZE;
    } catch {
      if (!controller.signal.aborted) log("回填批次失败", { environment, reason: "请求失败、超时或数据库不可用" });
    } finally {
      running = false;
      const again = pending || full;
      pending = false;
      schedule(again ? 0 : pollIntervalMs);
    }
  };

  const handle = {
    wake() {
      if (running) pending = true;
      else schedule(0);
    },
    stop() {
      controller.abort();
      clearTimeout(timer);
      if (activeBackfill === handle) activeBackfill = undefined;
    },
  };
  activeBackfill = handle;
  schedule(0);
  return handle;
}
