import type { DateTime, RecordId, SurrealSession } from "surrealdb";
import { toIsoDateTimeString } from "../db/surreal-values";
import { HttpError } from "../http-error";
import type { PaddleEnvironment } from "./paddle-store";

type BillingSession = Pick<SurrealSession, "query">;
export type BillingSessionFactory = (database: string) => Promise<BillingSession>;

export async function authorizeWorkspaceBilling(getDb: BillingSessionFactory, slug: string, subject: string) {
  const system = await getDb("_system");
  const [workspace] = await system.query<[{ id: RecordId; db_name: string; owner_subject: string } | undefined]>(`
    SELECT workspace AS id, db_name, workspace.owner_subject AS owner_subject FROM ONLY user_workspace_index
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
  return { system, workspace: workspace.id, isOwner: workspace.owner_subject === subject };
}

type BillingSubscription = {
  subscription_id: string;
  customer_id?: string;
  claimed_customer_id: string;
  billing_account: RecordId;
  status: string;
  hosted_price_code?: string;
  hosted_price_id?: string;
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
    SELECT subscription_id, customer_id, quota_claim.customer_id AS claimed_customer_id,
      quota_claim.billing_account AS billing_account, status,
      hosted_price_code, hosted_price_id, seat_quantity, current_period_start, current_period_end, latest_event_id,
      occurred_at, (status != "canceled") AS ongoing
    FROM ONLY billing_subscription
    WHERE environment = $environment AND quota_claim.workspace = $workspace
    ORDER BY ongoing DESC, occurred_at DESC, subscription_id DESC LIMIT 1;
  `, { environment, workspace }).collect();
  return subscription;
}

// 以验签通知确认交易归属。同一快照版本若有冲突，按归属不明处理。
const classifyCustomerTransactions = `
  LET $events = SELECT data.id AS transaction_id, data.subscription_id AS subscription_id, data.origin AS origin, occurred_at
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

type RefundEvent = {
  adjustment_id: string;
  transaction_id: string;
  status: string;
  kind?: string | null;
  amount?: unknown;
  currency?: string;
  occurred_at: DateTime;
};

function minorAmount(value: unknown): string | null {
  return typeof value === "string" && /^-?\d+$/u.test(value) ? value : null;
}

export async function readWorkspaceBilling(
  db: BillingSession,
  environment: PaddleEnvironment | undefined,
  subscription: BillingSubscription | undefined,
  workspace: RecordId,
) {
  if (!environment) return { subscription: null, transactions: [] };
  // 历史按工作区认领归属汇总。换订阅或付款人后，旧交易仍归原工作区。
  type Binding = { subscription_id?: string; customer_id: string };
  const [subscriptions, purchases] = await db.query<[Binding[], Binding[]]>(`
    SELECT subscription_id, customer_id FROM billing_subscription
    WHERE environment = $environment AND quota_claim.workspace = $workspace
      AND customer_id != NONE AND customer_id = quota_claim.customer_id;
    SELECT customer_id FROM billing_transaction
    WHERE environment = $environment AND quota_claim.workspace = $workspace AND subscription_id = NONE
      AND customer_id != NONE AND customer_id = quota_claim.customer_id;
  `, { environment, workspace }).collect();
  const groups = new Map<string, string[]>();
  for (const binding of [...subscriptions, ...purchases]) {
    const ids = groups.get(binding.customer_id) ?? [];
    if (binding.subscription_id) ids.push(binding.subscription_id);
    groups.set(binding.customer_id, ids);
  }
  const transactions = (await Promise.all([...groups].map(([customer, ids]) =>
    readTransactions(db, environment, customer, ids, workspace)))).flat();
  transactions.sort((a, b) => (b.occurredAt ?? "").localeCompare(a.occurredAt ?? "") || b.id.localeCompare(a.id));
  if (!subscription) return { subscription: null, transactions };

  const { subscription_id: subscriptionId } = subscription;
  type SubscriptionEvent = {
    event_id: string;
    event_type: string;
    next_billed_at?: unknown;
    scheduled_action?: unknown;
    scheduled_at?: unknown;
    canceled_at?: unknown;
  };
  const [events] = await db.query<[SubscriptionEvent[]]>(`
    SELECT event_id, event_type, data.next_billed_at AS next_billed_at,
      data.scheduled_change.action AS scheduled_action, data.scheduled_change.effective_at AS scheduled_at,
      data.canceled_at AS canceled_at, (event_id = $eventId) AS exact
    FROM billing_event
    WHERE environment = $environment AND data.id = $subscriptionId AND data.status = $status
      AND occurred_at = $occurredAt AND string::starts_with(event_type, "subscription.")
    ORDER BY exact DESC LIMIT 2;
  `, {
    eventId: subscription.latest_event_id, environment, subscriptionId,
    occurredAt: subscription.occurred_at, status: subscription.status,
  }).collect();
  const details = events[0]?.event_id === subscription.latest_event_id || events.length === 1 ? events[0] : undefined;
  const scheduledCancellation = details ? details.scheduled_action === "cancel" : null;
  const cancellationAt = subscription.status === "canceled"
    ? toIsoDateTimeString(details?.canceled_at)
      ?? (details?.event_type === "subscription.canceled" ? toIsoDateTimeString(subscription.occurred_at) : null)
    : scheduledCancellation ? toIsoDateTimeString(details?.scheduled_at) : null;

  return {
    subscription: {
      planCode: subscription.hosted_price_code ?? null,
      seats: subscription.seat_quantity ?? null,
      status: subscription.status,
      currentPeriodStart: toIsoDateTimeString(subscription.current_period_start),
      currentPeriodEnd: toIsoDateTimeString(subscription.current_period_end),
      nextBilledAt: toIsoDateTimeString(details?.next_billed_at),
      scheduledCancellation,
      cancellationAt,
    },
    transactions,
  };
}

async function readTransactions(db: BillingSession, environment: PaddleEnvironment, customerId: string, subscriptions: string[], workspace: RecordId) {
  const [transactions] = await db.query<[BillingTransaction[]]>(`
    RETURN {
      ${classifyCustomerTransactions}
      LET $methodChanges = SELECT VALUE transaction_id FROM $linked
        WHERE origin = "subscription_payment_method_change";
      LET $direct = SELECT VALUE id FROM billing_transaction
        WHERE environment = $environment AND customer_id = $customerId AND subscription_id = NONE
          AND quota_claim.workspace = $workspace AND quota_claim.customer_id = $customerId;
      -- 首购通知可能早于订阅创建，交易本身尚无订阅号。仅接受创建通知的唯一反向关联。
      LET $starts = SELECT data.id AS sub, data.transaction_id AS tx FROM billing_event
        WHERE environment = $environment AND data.customer_id = $customerId
          AND event_type = "subscription.created" AND data.transaction_id != NONE;
      LET $initial = SELECT VALUE tx FROM $starts WHERE sub INSIDE $subscriptions;
      LET $excluded = SELECT VALUE tx FROM $starts WHERE sub NOTINSIDE $subscriptions;
      LET $assigned = SELECT VALUE transaction_id FROM $events WHERE subscription_id != NONE AND subscription_id != NULL;
      LET $first = SELECT VALUE id FROM billing_transaction
        WHERE environment = $environment AND customer_id = $customerId AND subscription_id = NONE
          AND quota_claim = NONE AND transaction_id INSIDE $initial
          AND transaction_id NOTINSIDE $excluded AND transaction_id NOTINSIDE $assigned;
      LET $transactions = array::union(array::union($direct, $first), array::map($linked,
        |$event| type::record("billing_transaction", [$environment, $event.transaction_id])));
      RETURN SELECT transaction_id, status, occurred_at, currency,
        totals.grand_total AS grand_total, totals.grand_total_tax AS grand_total_tax,
        totals.total AS total, totals.tax AS tax
      FROM $transactions
      WHERE customer_id = $customerId AND (id INSIDE $direct OR id INSIDE $first OR (
        [transaction_id, occurred_at] INSIDE $linkedVersions
        AND [transaction_id, occurred_at] NOTINSIDE $otherVersions))
        AND !(transaction_id INSIDE $methodChanges AND status != "completed"
          AND (totals.grand_total ?? totals.total) = "0")
      ORDER BY occurred_at DESC, transaction_id DESC;
    };
  `, { environment, customerId, subscriptions, workspace }).collect();

  const refundsByTransaction = await readRefunds(db, environment, customerId, transactions.map((row) => row.transaction_id));
  return transactions.map((row) => {
    const grandTotal = minorAmount(row.grand_total);
    const amountMinor = grandTotal ?? minorAmount(row.total);
    const refunds = refundsByTransaction.get(row.transaction_id) ?? [];
    const refundedMinor = refunds.reduce((total, refund) =>
      total + (refund.currency === row.currency ? BigInt(refund.amountMinor) : 0n), 0n);
    const fullyRefunded = refunds.some((refund) => refund.full)
      || (amountMinor !== null && BigInt(amountMinor) > 0n && refundedMinor >= BigInt(amountMinor));
    return {
      id: row.transaction_id,
      status: fullyRefunded ? "refunded" : refunds.length ? "partially_refunded" : row.status,
      occurredAt: toIsoDateTimeString(row.occurred_at),
      currency: row.currency ?? null,
      amountMinor,
      taxMinor: (grandTotal === null ? null : minorAmount(row.grand_total_tax)) ?? minorAmount(row.tax),
      refunds: refunds.map(({ id, amountMinor, currency, occurredAt }) => ({ id, amountMinor, currency, occurredAt })),
    };
  });
}

async function readRefunds(db: BillingSession, environment: PaddleEnvironment, customerId: string, transactionIds: string[]) {
  const byTransaction = new Map<string, {
    id: string; amountMinor: string; currency: string; occurredAt: string | null; full: boolean;
  }[]>();
  if (transactionIds.length === 0) return byTransaction;

  const [events] = await db.query<[RefundEvent[]]>(`
    SELECT data.id AS adjustment_id, data.transaction_id AS transaction_id, data.status AS status,
      data.type AS kind, data.totals.total AS amount, data.currency_code AS currency,
      occurred_at, event_type, event_id
    FROM billing_event
    WHERE environment = $environment AND event_type IN ["adjustment.created", "adjustment.updated"]
      AND data.action = "refund" AND data.customer_id = $customerId AND data.transaction_id IN $transactionIds
    ORDER BY occurred_at DESC, event_type DESC, event_id DESC;
  `, { environment, customerId, transactionIds }).collect();

  const seen = new Set<string>();
  for (const event of events) {
    if (typeof event.adjustment_id !== "string" || !event.adjustment_id || seen.has(event.adjustment_id)) continue;
    seen.add(event.adjustment_id);
    const amount = minorAmount(event.amount);
    if (event.status !== "approved" || amount === null || amount.startsWith("-")
      || !event.currency || !/^[A-Z]{3}$/u.test(event.currency)) continue;
    const refunds = byTransaction.get(event.transaction_id) ?? [];
    refunds.push({
      id: event.adjustment_id,
      amountMinor: amount,
      currency: event.currency,
      occurredAt: toIsoDateTimeString(event.occurred_at),
      full: event.kind === "full",
    });
    byTransaction.set(event.transaction_id, refunds);
  }
  return byTransaction;
}

export async function workspacePortalCustomer(
  db: BillingSession,
  workspace: RecordId,
  environment: PaddleEnvironment,
  subscription: BillingSubscription,
  subject: string,
  isOwner: boolean,
): Promise<string | null> {
  const { customer_id: customerId, claimed_customer_id: claimedCustomer, billing_account: billingAccount } = subscription;
  if (!customerId || !/^ctm_[a-z0-9]{26}$/u.test(customerId) || customerId !== claimedCustomer) return null;

  // Paddle 门户的权限覆盖整个客户账户。发现其他工作区或尚未绑定的账单时拒绝生成链接。
  const [eligible] = await db.query<[boolean]>(`
    RETURN {
      IF !$isOwner {
        LET $member = SELECT VALUE id FROM ONLY billing_account_member
          WHERE billing_account = $billingAccount AND billing_account.status = "active"
            AND subject = $subject AND role INSIDE ["owner", "admin"] AND status = "active" LIMIT 1;
        IF $member = NONE { RETURN false; };
      };
      LET $subscriptions = SELECT VALUE subscription_id FROM billing_subscription
        WHERE environment = $environment AND customer_id = $customerId
          AND quota_claim.workspace = $workspace AND quota_claim.customer_id = $customerId;
      LET $otherSubscriptions = SELECT VALUE id FROM billing_subscription
        WHERE environment = $environment AND (customer_id = $customerId OR quota_claim.customer_id = $customerId)
          AND subscription_id NOTINSIDE $subscriptions LIMIT 1;
      IF $subscriptions = [] OR $otherSubscriptions != [] { RETURN false; };
      ${classifyCustomerTransactions}
      LET $unlinked = SELECT transaction_id, status, quota_claim, subscription_id, occurred_at FROM billing_transaction
        WHERE environment = $environment AND customer_id = $customerId AND status != "draft"
          AND ([transaction_id, occurred_at] NOTINSIDE $linkedVersions
            OR [transaction_id, occurred_at] INSIDE $otherVersions)
        LIMIT 17;
      -- Only a checkout affirmatively attributed to this workspace is safe in the customer-wide portal.
      -- 'ready' alone is not abandonment or proof. Keep unknown, historical paid and ambiguous items blocked.
      IF $unlinked = [] { RETURN true; };
      IF array::len($unlinked) > 16 { RETURN false; };
      LET $checkoutEvents = SELECT id, event_id, occurred_at, data.id AS transaction_id, data.customer_id AS customer_id,
        data.subscription_id AS subscription_id, data.status AS status, data.origin AS origin,
        data.collection_mode AS collection_mode, data.custom_data.workspace_checkout_intent AS checkout_intent
        FROM billing_event WHERE environment = $environment AND data.id INSIDE $unlinked.transaction_id
          AND string::starts_with(event_type, "transaction.") LIMIT 129;
      IF array::len($checkoutEvents) > 128 { RETURN false; };
      FOR $attempt IN $unlinked {
        IF $attempt.status NOTINSIDE ["ready", "canceled"] OR $attempt.quota_claim != NONE OR $attempt.subscription_id != NONE {
          RETURN false;
        };
        LET $direct = SELECT * FROM ONLY paddle_checkout_attempt
          WHERE transaction_key = $environment + ":" + $attempt.transaction_id LIMIT 1;
        IF $direct != NONE AND (
          $direct.transaction_id != $attempt.transaction_id OR $direct.environment != $environment OR $direct.workspace != $workspace
          OR $direct.billing_account != $billingAccount OR $direct.customer != $customerId OR $direct.claim.checkout_attempt != $direct.id
          OR $direct.claim.workspace != $workspace OR $direct.claim.billing_account != $billingAccount
          OR $direct.claim.customer_id != $customerId OR $direct.claim.consumed_by != NONE
          OR ($attempt.status = "ready" AND $direct.state != "open")
          OR ($attempt.status = "canceled" AND $direct.state != "canceled")
        ) { RETURN false; };
        IF $attempt.status = "canceled" AND $direct = NONE { RETURN false; };
        LET $history = (SELECT * FROM $checkoutEvents WHERE transaction_id = $attempt.transaction_id);
        IF array::len($history) > 32 { RETURN false; };
        LET $current = (SELECT VALUE id FROM $history WHERE status = $attempt.status AND occurred_at = $attempt.occurred_at LIMIT 1);
        IF $current = [] { RETURN false; };
        FOR $event IN $history {
          IF $event.status NOTINSIDE ["draft", "ready", "canceled"]
            OR ($attempt.status = "ready" AND $event.status = "canceled")
            OR $event.occurred_at > $attempt.occurred_at
            OR ($event.customer_id ?? $customerId) != $customerId
            OR ($event.subscription_id ?? "") != "" {
            RETURN false;
          };
          LET $stateId = type::record("billing_event_state", [$environment, $event.event_id]);
          LET $state = SELECT billing_event, checkout_claim, state FROM ONLY $stateId;
          IF $event.status != "draft" {
            IF $event.collection_mode != "automatic" OR $event.customer_id != $customerId
              OR $state.state != "processed" OR $state.billing_event != $event.id {
              RETURN false;
            };
            IF $direct != NONE {
              IF $event.origin != "api" OR $event.checkout_intent != record::id($direct.id) OR $state.checkout_claim != NONE
                OR $event.occurred_at < $direct.issued_at {
                RETURN false;
              };
            } ELSE IF $event.origin != "web" OR $state.checkout_claim = NONE {
              RETURN false;
            };
          };
          IF $state.checkout_claim != NONE {
            LET $claim = SELECT workspace, billing_account, customer_id, environment, issued_at, expires_at, consumed_by, checkout_attempt
              FROM ONLY $state.checkout_claim;
            IF $claim = NONE OR $claim.checkout_attempt != NONE OR $claim.workspace != $workspace OR $claim.billing_account != $billingAccount
              OR $claim.customer_id != $customerId OR $claim.environment != $environment OR $claim.consumed_by != NONE
              OR $event.occurred_at < $claim.issued_at OR $event.occurred_at >= $claim.expires_at {
              RETURN false;
            };
          };
        };
      };
      RETURN true;
    };
  `, { environment, workspace, customerId, billingAccount, subject, isOwner }).collect();
  return eligible ? customerId : null;
}
