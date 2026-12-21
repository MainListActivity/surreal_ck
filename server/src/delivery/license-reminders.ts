import { randomUUID } from "node:crypto";
import { deliveryLicenseId, paddleCustomerId, paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { PaddleApiError, PADDLE_API_ORIGINS, paddlePages, type PaddleConfig, type PaddleFetcher } from "../billing/paddle-api";
import { CNY_SUPPORT_PLAN } from "../billing/paddle-license-renewal";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { createOpsAlertSendersFromEnv, sanitizeOpsAlert, type OpsAlertSender } from "../ops-alert/ops-alert";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const cnySupportPrice = z.object({
  id: z.string().regex(/^pri_[a-z0-9]{26}$/u),
  status: z.literal("active"),
  type: z.literal("standard"),
  billing_cycle: z.null(),
  unit_price: z.object({ currency_code: z.literal("CNY") }),
  custom_data: z.object({ plan_code: z.literal(CNY_SUPPORT_PLAN) }),
});
const checkoutResponse = z.object({
  data: z.object({
    id: paddleTransactionId,
    status: z.enum(["draft", "ready"]),
    customer_id: paddleCustomerId,
    checkout: z.object({ url: z.string() }),
  }),
});
const orderProjection = z.object({
  provider_order_id: paddleTransactionId,
  paddle_customer_id: paddleCustomerId,
  license_id: deliveryLicenseId,
  license_updates_until: z.iso.date(),
});
type ReminderOrder = z.infer<typeof orderProjection> & { id: RecordId };
type ReminderDeps = {
  fetcher?: PaddleFetcher;
  getDb?: () => Promise<Pick<SurrealSession, "query">>;
  now?: () => number;
  sender?: OpsAlertSender;
  onError?: (reason: string) => void;
};

async function cnySupportPriceId(config: PaddleConfig, fetcher: PaddleFetcher, signal: AbortSignal) {
  const ids: string[] = [];
  for await (const prices of paddlePages(config, "/prices", { recurring: "false", status: "active" }, z.unknown(), fetcher, signal)) {
    for (const raw of prices) {
      const price = cnySupportPrice.safeParse(raw).data;
      if (price) ids.push(price.id);
    }
  }
  const [id] = ids;
  if (!id || ids.length !== 1) throw new PaddleApiError("未能唯一识别 CNY 年度支持价格");
  return id;
}

async function createCheckoutLink(
  config: PaddleConfig, order: ReminderOrder, priceId: string, fetcher: PaddleFetcher, signal: AbortSignal,
) {
  const response = await fetcher(new URL("/transactions", PADDLE_API_ORIGINS[config.environment]), {
    method: "POST",
    headers: { Authorization: `Bearer ${config.apiKey}`, "Paddle-Version": "1", "Content-Type": "application/json" },
    body: JSON.stringify({
      collection_mode: "automatic",
      currency_code: "CNY",
      customer_id: order.paddle_customer_id,
      items: [{ price_id: priceId, quantity: 1 }],
      custom_data: {
        plan_code: CNY_SUPPORT_PLAN,
        delivery_order_id: order.provider_order_id,
        license_id: order.license_id,
        renewal_for_updates_until: order.license_updates_until,
      },
    }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (!response.ok) throw new PaddleApiError(`/transactions HTTP ${response.status}`);
  const transaction = checkoutResponse.safeParse(await response.json()).data?.data;
  const url = transaction && URL.parse(transaction.checkout.url);
  if (!url || url.protocol !== "https:" || url.username || url.password
    || transaction.customer_id !== order.paddle_customer_id || url.searchParams.get("_ptxn") !== transaction.id) {
    throw new PaddleApiError("续费交易未返回与原客户匹配的结账链接");
  }
  return url.href;
}

const orderStillDue = `
  $order.payment_status = "paid" AND $order.license_updates_until = $until
  AND (SELECT VALUE id FROM delivery_license_renewal WHERE order = $order AND status = "pending"
    AND reversed_at = NONE LIMIT 1) = []
`;

export async function sendDueLicenseReminders(config: PaddleConfig, signal: AbortSignal, {
  fetcher = fetch, getDb = () => getRootDatabaseSession("_system"),
  now = Date.now, sender,
  onError = (reason) => console.error("[delivery-license-reminder] 本轮续费提醒处理失败", { reason }),
}: ReminderDeps = {}) {
  const current = now();
  const dateIn = (days: number) => new Date(current + days * DAY_MS).toISOString().slice(0, 10);
  const [today, sevenDays, thirtyDays] = [dateIn(0), dateIn(7), dateIn(30)];
  let db = await getDb();
  const [orders] = await db.query<[ReminderOrder[]]>(`
    SELECT id, provider_order_id, paddle_customer_id, license_id, license_updates_until FROM delivery_order
      WHERE environment = $environment AND plan_code = "pc_license_cny" AND payment_status = "paid"
        AND license_updates_until >= $today AND license_updates_until <= $thirtyDays
      ORDER BY license_updates_until; /* redact */
  `, { environment: config.environment, today, thirtyDays }).signal(signal).collect();
  let priceId: Promise<string> | undefined;
  for (const order of orders) {
    signal.throwIfAborted();
    if (!orderProjection.safeParse(order).success) continue;
    const until = order.license_updates_until;
    const days = until <= sevenDays ? 7 : 30;
    const notifiedField = days === 7 ? "notified_7_at" : "notified_30_at";
    const id = new RecordId("delivery_license_reminder", [config.environment, order.provider_order_id, until]);
    const leaseId = randomUUID();
    const params = { id, order: order.id, until, leaseId };
    try {
      const [reserved] = await db.query<[{ checkout_url?: string } | undefined]>(`
        IF ${orderStillDue} {
          INSERT INTO delivery_license_reminder { id: $id, order: $order, updates_until: $until }
            ON DUPLICATE KEY UPDATE updates_until = updates_until RETURN NONE;
          LET $leased = UPDATE $id SET lease_id = $leaseId, lease_until = time::now() + 2m
            WHERE ${notifiedField} = NONE AND (lease_until = NONE OR lease_until <= time::now()) RETURN AFTER;
          $leased[0];
        }; /* redact */
      `, params).signal(signal).retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict }).collect();
      if (!reserved) continue;

      const checkoutUrl = reserved.checkout_url ?? await createCheckoutLink(
        config, order, await (priceId ??= cnySupportPriceId(config, fetcher, signal)), fetcher, signal,
      );
      if (!reserved.checkout_url) db = await getDb();
      const [saved] = await db.query<[RecordId[]]>(`
        UPDATE $id SET checkout_url = $checkoutUrl
          WHERE lease_id = $leaseId AND ${orderStillDue} RETURN VALUE id; /* redact */
      `, { ...params, checkoutUrl }).signal(signal).collect();
      if (!sender || !saved.length) continue;
      await sender.send(sanitizeOpsAlert({
        key: `delivery-license-renewal:${config.environment}:${order.provider_order_id}:${until}:${days}`,
        severity: "info",
        title: `私有云 CNY 许可证续费提醒（到期前 ${days} 天）`,
        detail: {
          environment: config.environment, delivery_order_id: order.provider_order_id,
          license_id: order.license_id, updates_until: until, days_before: days, checkout_url: checkoutUrl,
        },
      }), new Date(current));
      db = await getDb();
      await db.query(`
        UPDATE $id SET ${notifiedField} = time::now(), lease_id = NONE, lease_until = NONE
          WHERE lease_id = $leaseId RETURN NONE; /* redact */
      `, params).signal(signal).collect();
    } catch (error) {
      signal.throwIfAborted();
      onError(error instanceof PaddleApiError ? error.message : "续费链接或公司系统告警暂不可用");
    }
  }
}

export function startPaddleLicenseReminders() {
  const { PADDLE_ENVIRONMENT: environment, PADDLE_API_KEY: apiKey } = env;
  if (!environment || !apiKey) return;
  const sender = createOpsAlertSendersFromEnv(env).find((candidate) => candidate.name === "company");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void>;
  const tick = () => {
    running = sendDueLicenseReminders({ environment, apiKey }, controller.signal, { sender }).catch(() => {
      if (!controller.signal.aborted) console.error("[delivery-license-reminder] 扫描待续费订单失败");
    }).finally(() => {
      if (!controller.signal.aborted) timer = setTimeout(tick, HOUR_MS);
    });
  };
  tick();
  return {
    async stop() {
      controller.abort();
      clearTimeout(timer);
      await running;
    },
  };
}
