import { RecordId, type DateTime, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { withPinnedRootDatabaseSession } from "../db/root-connection";
import { env, type ServerEnv } from "../env";
import { deliverCompanyOpsAlert } from "../ops-alert/ops-alert";
import { startQuotaLoop } from "../quota/sweeps";
import { PADDLE_WEBHOOK_PATH } from "../routes/paddle-webhook";
import { paddleHostedEnvironment, type PaddleConfig, type PaddleEnvironment, type PaddleFetcher } from "./paddle-api";
import { directTransactionId } from "./paddle-checkout-provider";
import { readPaddleRecoveryEntity, recoverPaddleFirstPaymentOrder } from "./paddle-first-payment-recovery";

type Db = Pick<SurrealSession, "query" | "beginTransaction">;
type ReturnProbeConfig = PaddleConfig & { destination: string; webhookUrl: string };
type ProbeConfigEnv = Partial<Pick<ServerEnv, "PADDLE_ENVIRONMENT" | "PADDLE_API_KEY" | "PADDLE_WEBHOOK_SECRET"
  | "PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL" | "PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID"
  | "PADDLE_LIVE_AUTO_PROVISION">>;
const settingId = z.string().regex(/^ntfset_[a-z0-9]{26}$/u);
const platformTarget = z.object({ id: settingId, type: z.literal("url"), active: z.literal(true),
  traffic_source: z.literal("platform"), destination: z.string(),
});
const retry = { attempts: 3, retryDelay: 20, retryable: isAtomicConflict };

export function checkoutReturnProbeConfig(options: ProbeConfigEnv): ReturnProbeConfig | undefined {
  if (!options.PADDLE_ENVIRONMENT) return;
  const environment = paddleHostedEnvironment(options.PADDLE_ENVIRONMENT, options.PADDLE_LIVE_AUTO_PROVISION ?? "off");
  const apiKey = options.PADDLE_API_KEY;
  const destination = settingId.safeParse(options.PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID).data;
  const url = URL.parse(options.PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL ?? "");
  if (!environment || !apiKey || !options.PADDLE_WEBHOOK_SECRET || !destination || url?.protocol !== "https:"
    || url.pathname !== PADDLE_WEBHOOK_PATH || url.username || url.password || url.search || url.hash) return;
  return { environment, apiKey, destination, webhookUrl: url.href };
}

/** Called only after the authenticated return has matched an actual captured payment with this checkout. */
export async function queueCheckoutReturnProbe(db: Pick<SurrealSession, "query">, input: {
  attempt: RecordId; subject: string; workspace: RecordId; environment: PaddleEnvironment; order: string; capturedAt: DateTime;
}, signal?: AbortSignal) {
  await db.query(`
    LET $row = SELECT * FROM ONLY $attempt WHERE environment = $environment AND workspace = $workspace
      AND subject = $subject AND transaction_id = $order AND state INSIDE ["open", "canceling", "paid"];
    LET $owner = IF $row != NONE { SELECT * FROM ONLY $row.claim };
    IF $owner != NONE AND $owner.checkout_attempt = $row.id AND $owner.consumed_by = NONE
        AND $owner.workspace = $workspace AND $owner.environment = $environment AND $owner.subject = $subject
        AND $owner.customer_id = $row.customer AND $owner.billing_account = $row.billing_account
        AND $owner.issued_at <= $capturedAt AND $capturedAt < $owner.expires_at
        AND $workspace.hosted_purge_started_at = NONE AND $workspace.status = "active"
        AND type::record("paddle_checkout_slot", record::id($workspace)).attempt = $row.id {
      LET $now = time::now();
      LET $check = $capturedAt + 2m;
      INSERT IGNORE INTO paddle_checkout_return_probe {
        id: type::record("paddle_checkout_return_probe", record::id($attempt)),
        environment: $environment, attempt: $row.id, state: "watching", tries: 0,
        deadline: $now + 10m, next_at: IF $check > $now { $check } ELSE { $now }
      } RETURN NONE;
    }; /* redact */
  `, input).signal(signal).retry(retry).collect();
}

type Probe = { id: RecordId; attempt: RecordId; state: "watching" | "done" | "review"; deadline: DateTime; tries: number };
type Order = { transaction_id: string; issued_at: DateTime };

export async function runCheckoutReturnProbe(db: Db, config: ReturnProbeConfig, fetcher: PaddleFetcher = fetch,
  alert = deliverCompanyOpsAlert, now = Date.now) {
  const [candidate] = await db.query<[Probe | undefined]>(`
    SELECT * FROM ONLY paddle_checkout_return_probe WITH INDEX paddle_checkout_return_probe_due
      WHERE environment = $environment AND next_at != NONE AND next_at <= time::now()
      ORDER BY next_at LIMIT 1;
  `, { environment: config.environment }).collect();
  if (!candidate) return "idle" as const;
  // Set the next minute before any request; a crash, refresh, or second worker cannot repeat this remote poll.
  const [job] = await db.query<[Probe | undefined]>(`
    UPDATE ONLY $id SET next_at = time::now() + 1m, tries += 1
      WHERE tries = $tries AND next_at != NONE AND next_at <= time::now()
      RETURN AFTER; /* redact */
  `, { id: candidate.id, tries: candidate.tries }).retry(retry).collect();
  if (!job) return "idle" as const;

  const finish = async (state: "done" | "review" = "done") => {
    await db.query(`
      UPDATE ONLY $id SET state = $state, next_at = NONE WHERE tries = $tries RETURN NONE; /* redact */
    `, { id: job.id, tries: job.tries, state }).retry(retry).collect();
  };
  const [order] = await db.query<[Order | undefined]>(`
    SELECT transaction_id, issued_at FROM ONLY $attempt
      WHERE environment = $environment AND transaction_id != NONE
      AND state INSIDE ["open", "canceling", "paid"]
      AND workspace.status = "active" AND workspace.hosted_purge_started_at = NONE
      AND type::record("paddle_checkout_slot", record::id(workspace)).attempt = id
      AND claim.checkout_attempt = id AND claim.consumed_by = NONE; /* redact */
  `, { attempt: job.attempt, environment: config.environment }).collect();
  if (!order || !directTransactionId.safeParse(order.transaction_id).success) {
    await finish();
    return "processed" as const;
  }
  if (job.state === "review" || now() >= job.deadline.toDate().getTime()) {
    try {
      await alert({
        key: "paddle-first-payment-return-unresolved:" + config.environment + ":" + String(job.attempt.id),
        severity: config.environment === "production" ? "critical" : "warning",
        title: "Paddle 已核查实扣但首购开通仍未确认",
        detail: { environment: config.environment },
      });
      await finish("review");
    } catch {
      console.error("[paddle-reconciliation] 首购等待告警尚未送达，将重试", { environment: config.environment });
      await db.query(`
        UPDATE ONLY $id SET state = "review" WHERE tries = $tries RETURN NONE; /* redact */
      `, { id: job.id, tries: job.tries }).retry(retry).collect();
    }
    return "processed" as const;
  }

  try {
    const signal = AbortSignal.timeout(30_000);
    const destination = platformTarget.parse(await readPaddleRecoveryEntity(
      config, "/notification-settings/" + config.destination, fetcher, signal));
    if (destination.id !== config.destination || URL.parse(destination.destination)?.href !== config.webhookUrl) {
      throw new Error("paddle-first-payment-return-destination");
    }
    const end = now();
    const { complete } = await recoverPaddleFirstPaymentOrder(config, destination.id, order.transaction_id,
      { from: order.issued_at.toDate().getTime(), through: end, to: end }, fetcher, signal, async ids => {
        const [recorded] = await db.query<[string[]]>(`
          SELECT VALUE event_id FROM billing_event WHERE environment = $environment AND event_id IN $ids; /* redact */
        `, { environment: config.environment, ids }).signal(signal).collect();
        return new Set(ids.filter(id => !recorded.includes(id)));
      }, async () => db);
    if (complete) await finish();
  } catch {
    // The next minute and the sweep deadline are durable; no payment data in application logs.
    console.warn("[paddle-reconciliation] 首购单笔补录本轮未完成", { environment: config.environment });
  }
  return "processed" as const;
}

export function startPaddleCheckoutReturnProbeLoop() {
  const config = checkoutReturnProbeConfig(env);
  if (!config) return;
  return startQuotaLoop({ name: "paddle-checkout-return-probe", intervalMs: 15_000,
    runOnce: () => withPinnedRootDatabaseSession("_system", env.SURREAL_NS, db => runCheckoutReturnProbe(db, config)),
    onError: () => console.error("[paddle-reconciliation] 单笔复核队列暂不可用", { environment: config.environment }),
  });
}
