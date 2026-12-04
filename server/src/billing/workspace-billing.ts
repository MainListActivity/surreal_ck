import type { DateTime, RecordId, SurrealSession } from "surrealdb";
import { toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import type { PaddleEnvironment } from "./paddle-store";

type BillingSession = Pick<SurrealSession, "query">;
export type BillingSessionFactory = (database: string) => Promise<BillingSession>;

export async function authorizeWorkspaceBilling(getDb: BillingSessionFactory, slug: string, subject: string) {
  const system = await getDb("_system");
  const [workspace] = await system.query<[{ id: RecordId; db_name: string } | undefined]>(`
    SELECT workspace AS id, db_name FROM ONLY user_workspace_index
    WHERE subject = $subject AND role = "admin" AND disabled_at = NONE
      AND workspace IN (SELECT VALUE id FROM workspace WHERE slug = $slug AND status = "active")
      AND db_name = workspace.db_name LIMIT 1;
  `, { slug, subject }).collect();
  const denied = () => new HttpError(403, "workspace-billing-forbidden", "Workspace billing requires an active workspace admin");
  if (!workspace) throw denied();

  // 账单用于续费和付款恢复，沿用工作区成员管理的实时管理员检查，不依赖配额服务模式。
  const workspaceDb = await getDb(workspace.db_name);
  const [admins] = await workspaceDb.query<[RecordId[]]>(`
    SELECT VALUE id FROM user
    WHERE subject = $subject AND kind = "human" AND is_admin = true AND disabled_at = NONE LIMIT 1;
  `, { subject }).collect();
  if (!admins.length) throw denied();
  return { system, workspace: workspace.id };
}

type BillingSubscription = {
  subscription_id: string;
  customer_id?: string;
  claimed_customer_id: string;
  status: string;
  hosted_price_code?: string;
  seat_quantity?: number;
  current_period_start?: DateTime;
  current_period_end?: DateTime;
  latest_event_id?: string;
  occurred_at: DateTime;
};

export async function findWorkspaceSubscription(
  db: BillingSession,
  workspace: RecordId,
  environment: PaddleEnvironment | undefined,
) {
  if (!environment) return undefined;
  const [subscription] = await db.query<[BillingSubscription | undefined]>(`
    SELECT subscription_id, customer_id, quota_claim.customer_id AS claimed_customer_id, status,
      hosted_price_code, seat_quantity, current_period_start, current_period_end, latest_event_id,
      occurred_at, (status != "canceled") AS ongoing
    FROM ONLY billing_subscription
    WHERE environment = $environment AND quota_claim.workspace = $workspace
    ORDER BY ongoing DESC, occurred_at DESC, subscription_id DESC LIMIT 1;
  `, { environment, workspace }).collect();
  return subscription;
}

// 以验签通知确认交易归属。同一快照版本若有冲突，按归属不明处理。
const classifyCustomerTransactions = `
  LET $events = SELECT data.id AS transaction_id, data.subscription_id AS subscription_id, occurred_at
    FROM billing_event
    WHERE environment = $environment AND data.customer_id = $customerId
      AND string::starts_with(event_type, "transaction.");
  LET $linked = array::filter($events, |$event| $event.subscription_id INSIDE $subscriptions);
  LET $other = array::filter($events, |$event| $event.subscription_id NOTINSIDE $subscriptions);
  LET $linkedVersions = array::map($linked, |$event| [$event.transaction_id, $event.occurred_at]);
  LET $otherVersions = array::map($other, |$event| [$event.transaction_id, $event.occurred_at]);
`;

type BillingTransaction = {
  transaction_id: string;
  status: string;
  occurred_at: DateTime;
  currency?: string;
  grand_total?: unknown;
  grand_total_tax?: unknown;
  total?: unknown;
  tax?: unknown;
};

function minorAmount(value: unknown): string | null {
  return typeof value === "string" && /^-?\d+$/u.test(value) ? value : null;
}

export async function readWorkspaceBilling(
  db: BillingSession,
  environment: PaddleEnvironment | undefined,
  subscription: BillingSubscription | undefined,
) {
  if (!subscription || !environment) return { subscription: null, transactions: [] };
  const { subscription_id: subscriptionId, customer_id: customerId } = subscription;
  const [details] = await db.query<[{ next_billed_at?: unknown; scheduled_action?: unknown } | undefined]>(`
    SELECT data.next_billed_at AS next_billed_at, data.scheduled_change.action AS scheduled_action
    FROM ONLY billing_event
    WHERE event_id = $eventId AND environment = $environment AND data.id = $subscriptionId
      AND occurred_at = $occurredAt AND string::starts_with(event_type, "subscription.")
    LIMIT 1;
  `, { eventId: subscription.latest_event_id, environment, subscriptionId, occurredAt: subscription.occurred_at })
    .collect();

  const transactions = customerId && customerId === subscription.claimed_customer_id
    ? await readTransactions(db, environment, customerId, subscriptionId)
    : [];
  return {
    subscription: {
      planCode: subscription.hosted_price_code ?? null,
      seats: subscription.seat_quantity ?? null,
      status: subscription.status,
      currentPeriodStart: toIsoDateTimeString(subscription.current_period_start),
      currentPeriodEnd: toIsoDateTimeString(subscription.current_period_end),
      nextBilledAt: toIsoDateTimeString(details?.next_billed_at),
      scheduledCancellation: details ? details.scheduled_action === "cancel" : null,
    },
    transactions,
  };
}

async function readTransactions(db: BillingSession, environment: PaddleEnvironment, customerId: string, subscriptionId: string) {
  const [transactions] = await db.query<[BillingTransaction[]]>(`
    RETURN {
      LET $subscriptions = [$subscriptionId];
      ${classifyCustomerTransactions}
      LET $transactions = array::distinct(array::map($linked,
        |$event| type::record("billing_transaction", [$environment, $event.transaction_id])));
      RETURN SELECT transaction_id, status, occurred_at, currency,
        totals.grand_total AS grand_total, totals.grand_total_tax AS grand_total_tax,
        totals.total AS total, totals.tax AS tax
      FROM $transactions
      WHERE customer_id = $customerId AND [transaction_id, occurred_at] INSIDE $linkedVersions
        AND [transaction_id, occurred_at] NOTINSIDE $otherVersions
      ORDER BY occurred_at DESC, transaction_id DESC LIMIT 20;
    };
  `, { environment, customerId, subscriptionId }).collect();

  return transactions.map((row) => {
    const grandTotal = minorAmount(row.grand_total);
    return {
      id: row.transaction_id,
      status: row.status,
      occurredAt: toIsoDateTimeString(row.occurred_at),
      currency: row.currency ?? null,
      amountMinor: grandTotal ?? minorAmount(row.total),
      taxMinor: (grandTotal === null ? null : minorAmount(row.grand_total_tax)) ?? minorAmount(row.tax),
    };
  });
}

export async function workspacePortalCustomer(
  db: BillingSession,
  workspace: RecordId,
  environment: PaddleEnvironment,
  subscription: BillingSubscription,
): Promise<string | null> {
  const { customer_id: customerId, claimed_customer_id: claimedCustomer } = subscription;
  if (!customerId || customerId !== claimedCustomer) return null;

  // Paddle 门户的权限覆盖整个客户账户。发现其他工作区或尚未绑定的账单时拒绝生成链接。
  const [eligible] = await db.query<[boolean]>(`
    RETURN {
      LET $subscriptions = SELECT VALUE subscription_id FROM billing_subscription
        WHERE environment = $environment AND customer_id = $customerId
          AND quota_claim.workspace = $workspace AND quota_claim.customer_id = $customerId;
      LET $otherSubscriptions = SELECT VALUE id FROM billing_subscription
        WHERE environment = $environment AND (customer_id = $customerId OR quota_claim.customer_id = $customerId)
          AND subscription_id NOTINSIDE $subscriptions LIMIT 1;
      IF $subscriptions = [] OR $otherSubscriptions != [] { RETURN false; };
      ${classifyCustomerTransactions}
      LET $otherTransactions = SELECT VALUE id FROM billing_transaction
        WHERE environment = $environment AND customer_id = $customerId
          AND ([transaction_id, occurred_at] NOTINSIDE $linkedVersions
            OR [transaction_id, occurred_at] INSIDE $otherVersions)
        LIMIT 1;
      RETURN $otherTransactions = [];
    };
  `, { environment, workspace, customerId }).collect();
  return eligible ? customerId : null;
}
