import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SessionUser } from "@surreal-ck/shared";
import { RecordId, type DateTime, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { getRootDatabaseSession } from "../db/root-connection";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { env } from "../env";
import { HttpError } from "../http-error";
import { PADDLE_API_ORIGINS, paddleHostedEnvironment, type PaddleEnvironment } from "./paddle-api";
import {
  directTransactionId,
  paddleCheckoutProvider,
  type DirectCheckoutTransaction,
  type PaddleCheckoutProvider,
} from "./paddle-checkout-provider";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const customerId = z.string().regex(/^ctm_[a-z0-9]{26}$/u);
const customer = z.object({ id: customerId, email: z.string(), status: z.literal("active") });
const duplicateCustomer = z.object({ error: z.object({ code: z.literal("customer_already_exists") }) });

export function paddleCheckoutClaimId(token: unknown): RecordId<"paddle_checkout_claim"> | undefined {
  if (typeof token !== "string" || !tokenPattern.test(token)) return undefined;
  return new RecordId("paddle_checkout_claim", createHash("sha256").update(token).digest("hex"));
}

export async function resolvePaddleCustomer(environment: PaddleEnvironment, email: string, apiKey: string, request: typeof fetch = fetch) {
  const endpoint = new URL("/customers", PADDLE_API_ORIGINS[environment]);
  const signal = AbortSignal.timeout(8_000);
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  async function find() {
    const url = new URL(endpoint);
    url.searchParams.set("email", email);
    const response = await request(url, { headers, signal, redirect: "error" });
    if (!response.ok) throw new Error("Paddle customer lookup failed");
    const { data } = z.object({ data: z.array(customer) }).parse(await response.json());
    return data.find((entry) => entry.email.toLowerCase() === email)?.id;
  }

  const existing = await find();
  if (existing) return existing;
  const response = await request(endpoint, {
    method: "POST", headers, signal, redirect: "error", body: JSON.stringify({ email }),
  });
  if (response.ok) {
    const { data } = z.object({ data: customer }).parse(await response.json());
    if (data.email.toLowerCase() === email) return data.id;
  } else if (response.status === 409 && duplicateCustomer.safeParse(await response.json()).success) {
    const concurrent = await find();
    if (concurrent) return concurrent;
  }
  throw new Error("Paddle customer unavailable");
}

type CheckoutTarget = {
  billing_account?: RecordId;
  kind: "eligible" | "workspace-not-found" | "forbidden" | "assignment-conflict" | "billing-forbidden" | "legacy-pending";
};

export const SELECT_OPEN_LEGACY_PADDLE_CHECKOUT_CLAIM = `
  SELECT VALUE id FROM ONLY paddle_checkout_claim WITH INDEX paddle_checkout_claim_workspace
    WHERE workspace = $workspace AND (environment = $environment OR ($environment = "sandbox" AND environment = NONE))
      AND checkout_attempt = NONE AND consumed_by = NONE AND legacy_retired_at = NONE LIMIT 1
`;

const targetQuery = `
  LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1;
  LET $target = IF $workspace = NONE { { kind: "workspace-not-found" } } ELSE {
    LET $candidate = fn::paddle_checkout_target($workspace, $subject, $environment);
    IF $candidate.kind != "eligible" OR $environment = NONE { $candidate } ELSE {
      -- 本地权益到期不代表 Paddle 已取消。尚能恢复的原订阅（含欠费）必须先处理。
      IF fn::paddle_workspace_open_subscription($workspace, $environment, NONE) != NONE {
        { kind: "assignment-conflict" };
      } ELSE IF (${SELECT_OPEN_LEGACY_PADDLE_CHECKOUT_CLAIM}) != NONE {
        { kind: "legacy-pending" };
      } ELSE { $candidate };
    };
  };
`;

function requireEligible(target: CheckoutTarget | undefined) {
  switch (target?.kind) {
    case "eligible":
      return;
    case "forbidden":
      throw new HttpError(403, "paddle-checkout-admin-required", "请由当前工作区管理员发起升级。");
    case "billing-forbidden":
      throw new HttpError(403, "paddle-checkout-billing-admin-required", "请由同时管理该计费账户的工作区管理员发起升级。");
    case "legacy-pending":
      throw new HttpError(409, "paddle-checkout-verification-pending", "旧版结账仍待核对，请勿重复付款。");
    case "assignment-conflict":
      throw new HttpError(409, "paddle-checkout-assignment-conflict", "工作区已有或已安排付费分配，请联系计费管理员处理。");
    default:
      throw new HttpError(404, "workspace-not-found", "工作区不存在或已停用。");
  }
}

function assessCheckoutEmail(user: SessionUser) {
  if (!Object.hasOwn(user.raw, "email_verified")) return { state: "missing" } as const;
  const email = user.email?.trim().toLowerCase();
  if (user.raw.email_verified !== true || !email || !z.email().safeParse(email).success) {
    return { state: "unverified" } as const;
  }
  return { state: "verified", email } as const;
}


const planCodeSchema = z.enum(["team_usd_monthly", "team_usd_annual", "business_usd_monthly", "business_usd_annual",
  "team_cny_annual_once", "business_cny_annual_once"]);
export const checkoutSelection = z.object({
  planCode: planCodeSchema,
  seats: z.int().min(3).max(100),
  locale: z.enum(["zh", "en"]).optional(),
});

type CheckoutSelection = z.infer<typeof checkoutSelection>;
type Choice = { planCode: CheckoutSelection["planCode"]; price: string; seats: number; locale?: CheckoutSelection["locale"] };
export type CheckoutAttempt = {
  id: RecordId;
  workspace: RecordId;
  billing_account: RecordId;
  subject: string;
  environment: PaddleEnvironment;
  customer: string;
  claim: RecordId;
  plan_code: string;
  price: string;
  seats: number;
  issued_at: DateTime;
  expires_at: DateTime;
  state: "reserved" | "creating" | "open" | "canceling" | "canceled" | "paid";
  transaction_id?: string;
  next_check_at: DateTime;
  dispatch_started_at?: DateTime;
  cancellation_started_at?: DateTime;
  review_sent_at?: DateTime;
};
type QueryClient = Pick<SurrealSession, "query">;
type Scope = { slug: string; subject: string; environment: PaddleEnvironment };
type StatusTarget = CheckoutTarget & { seatLimit?: number; attempt?: CheckoutAttempt; workspace?: RecordId };

const checkoutBusy = () => new HttpError(409, "paddle-checkout-verification-pending", "上一笔结账结果正在核对，请稍后再试，不要重复付款。");
const anotherCheckout = () => new HttpError(409, "paddle-checkout-other-admin", "另一位管理员正在为此工作区付款。请等对方完成或原交易关闭，不要重复付款。");
const checkoutClosed = () => new HttpError(409, "paddle-checkout-already-paid", "这笔结账已有付款记录，请返回账单查看开通进度，不要重复付款。");

// Read the slot the same way for status and for the locked reservation. A paid attempt
// stays occupied until its claim exists and has actually been consumed by a purchase.
const selectBlockingAttempt = `
  SELECT * FROM ONLY $slot.attempt
  WHERE state != "canceled" AND !(state = "paid" AND claim.consumed_by != NONE)
`;

async function statusTarget(db: QueryClient, scope: { slug: string; subject: string; environment?: PaddleEnvironment }) {
  const results = await db.query<(StatusTarget | undefined)[]>(`
    ${targetQuery}
    LET $slot = IF $target.kind = "eligible" { type::record("paddle_checkout_slot", record::id($workspace)) };
    LET $attempt = ${selectBlockingAttempt};
    RETURN object::extend($target, {
      seatLimit: IF $workspace != NONE { fn::workspace_paid_seat_limit($workspace) },
      workspace: $workspace, attempt: $attempt
    }); /* redact */
  `, scope).collect();
  return results.find(result => result?.kind);
}

async function checkoutPrices(db: QueryClient, environment: PaddleEnvironment) {
  const [rows] = await db.query<[{ id: RecordId; price_code: string }[]]>(`
    SELECT id, price_code FROM paddle_hosted_product_price
    WHERE record::id(id)[0] = $environment AND price_code INSIDE $plans
      AND product_revision.published_at != NONE AND product_revision.plan.plan_key =
        (IF string::starts_with(price_code, "team_") { "hosted_team" } ELSE { "hosted_business" });
  `, { plans: planCodeSchema.options, environment }).collect();
  const candidates = new Map<CheckoutSelection["planCode"], string[]>();
  for (const row of rows) {
    const code = planCodeSchema.safeParse(row.price_code).data;
    const id = row.id.id;
    if (!code || !Array.isArray(id) || typeof id[1] !== "string" || !/^pri_[a-z0-9]{26}$/u.test(id[1])) continue;
    const prices = candidates.get(code) ?? [];
    prices.push(id[1]);
    candidates.set(code, prices);
  }
  // Historical price IDs may remain valid for old invoices. Never guess the active one if the map is ambiguous.
  return new Map([...candidates].flatMap(([plan, prices]) => prices.length === 1 ? [[plan, prices[0]!] as const] : []));
}

async function reserveCheckout(db: QueryClient, scope: Scope, choice: Choice, email: string, customer: string) {
  const nonce = randomUUID();
  const proposed = new RecordId("paddle_checkout_attempt", nonce);
  const claim = new RecordId("paddle_checkout_claim", createHash("sha256").update(randomBytes(32)).digest("hex"));
  const results = await db.query<(CheckoutTarget & { attempt?: CheckoutAttempt } | undefined)[]>(`
    BEGIN TRANSACTION;
    ${targetQuery}
    LET $result = IF $target.kind != "eligible" { $target } ELSE {
      LET $slot = type::record("paddle_checkout_slot", record::id($workspace));
      -- 一个唯一工作区主键。并发领取必须争用这一点记录，然后重新读取赢家。
      UPSERT ONLY $slot SET workspace = $workspace, revision = (revision ?? 0) + 1 RETURN NONE;
      LET $current = ${selectBlockingAttempt};
      IF $current != NONE {
        { kind: "eligible", attempt: $current };
      } ELSE {
        LET $account = IF $target.billing_account = NONE {
          LET $personal = (INSERT INTO billing_account {
            account_key: "personal:" + $subject, name: $email, kind: "personal", status: "active",
          } ON DUPLICATE KEY UPDATE account_key = account_key RETURN AFTER)[0];
          INSERT INTO billing_account_member {
            billing_account: $personal.id, subject: $subject, role: "owner", status: "active",
          } ON DUPLICATE KEY UPDATE role = role RETURN NONE;
          $personal.id;
        } ELSE { $target.billing_account };
        LET $now = time::now();
        CREATE ONLY $claim SET workspace = $workspace, billing_account = $account, subject = $subject,
          customer_id = $customer, issued_at = $now, expires_at = $now + 30m, environment = $environment,
          checkout_attempt = $proposed RETURN NONE;
        LET $attempt = CREATE ONLY $proposed SET workspace = $workspace, billing_account = $account,
          subject = $subject, environment = $environment, customer = $customer, claim = $claim,
          plan_code = $planCode, price = $price, seats = $seats, issued_at = $now, expires_at = $now + 30m,
          state = "reserved" RETURN AFTER;
        UPDATE ONLY $slot SET attempt = $proposed RETURN NONE;
        { kind: "eligible", attempt: $attempt };
      };
    };
    RETURN $result;
    COMMIT TRANSACTION; /* redact */
  `, { ...scope, ...choice, email, customer, proposed, claim })
    .retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
  const result = results.find(entry => entry?.kind);
  requireEligible(result);
  if (!result?.attempt) throw checkoutBusy();
  return result.attempt;
}

export function exactTransaction(attempt: CheckoutAttempt, row: DirectCheckoutTransaction): boolean {
  return directTransactionId.safeParse(row.id).success
    && (attempt.transaction_id === undefined || row.id === attempt.transaction_id)
    && row.origin === "api" && row.collection_mode === "automatic" && row.customer_id === attempt.customer
    && row.custom_data?.workspace_checkout_intent === attempt.id.id
    && row.items.length === 1 && row.items[0]?.price.id === attempt.price && row.items[0]?.quantity === attempt.seats;
}

export async function stampTransaction(db: QueryClient, attempt: CheckoutAttempt, transaction: DirectCheckoutTransaction) {
  if (!exactTransaction(attempt, transaction)) throw checkoutBusy();
  const [rows] = await db.query<[CheckoutAttempt[]]>(`
    UPDATE $attempt SET transaction_id = $transaction, transaction_key = $key,
      state = IF state = "creating" { "open" } ELSE { state }
    WHERE workspace = $workspace AND subject = $subject AND environment = $environment
      AND state INSIDE ["creating", "open", "canceling", "paid"]
      AND (transaction_id = NONE OR transaction_id = $transaction) RETURN AFTER; /* redact */
  `, { attempt: attempt.id, transaction: transaction.id, key: `${attempt.environment}:${transaction.id}`,
    workspace: attempt.workspace, subject: attempt.subject, environment: attempt.environment })
    .retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
  if (!rows[0]) throw checkoutBusy();
  return rows[0];
}

async function getCheckoutAttempt(db: QueryClient, id: RecordId) {
  const [current] = await db.query<[CheckoutAttempt | undefined]>("SELECT * FROM ONLY $id; /* redact */", { id }).collect();
  if (!current) throw checkoutBusy();
  return current;
}

export function transactionState(value: DirectCheckoutTransaction) {
  if (value.status === "paid" || value.status === "completed" || value.subscription_id
    || value.payments.some(payment => payment.status === "captured")) return "paid";
  // A later request may safely reopen only after Paddle itself has closed the old transaction,
  // with no subscription and no observed in-progress or captured payment.
  const uncertainPayment = value.payments.some(payment => !["failed", "error", "canceled"].includes(payment.status));
  if (value.status === "canceled" && !uncertainPayment) return "canceled";
  if (["draft", "ready"].includes(value.status) && !uncertainPayment) return "open";
  return "unknown";
}

export async function markCheckout(db: QueryClient, attempt: CheckoutAttempt, state: "canceled" | "paid") {
  const [rows] = await db.query<[CheckoutAttempt[]]>(`
    UPDATE $attempt SET state = $state
      WHERE transaction_id = $id AND (state != "paid" OR $state = "paid") RETURN AFTER; /* redact */
  `, { attempt: attempt.id, id: attempt.transaction_id, state }).retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
  if (!rows[0]) throw checkoutBusy();
  return rows[0];
}

async function takeCancellation(db: QueryClient, attempt: CheckoutAttempt, scope: Scope) {
  const results = await db.query<({ taken: boolean } | undefined)[]>(`
    BEGIN TRANSACTION;
    ${targetQuery}
    LET $changed = IF $target.kind = "eligible" {
      LET $slot = type::record("paddle_checkout_slot", record::id($workspace));
      UPDATE $attempt SET state = "canceling", cancellation_started_at = time::now(), next_check_at = time::now() + 1m
        WHERE id = $slot.attempt AND transaction_id = $id AND state = "open" RETURN VALUE id;
    } ELSE { [] };
    RETURN { taken: array::len($changed) = 1 };
    COMMIT TRANSACTION; /* redact */
  `, { ...scope, attempt: attempt.id, id: attempt.transaction_id })
    .retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
  return results.some(value => value?.taken);
}

async function beginCheckoutCreation(db: QueryClient, attempt: CheckoutAttempt, scope: Scope) {
  const results = await db.query<({ taken: boolean } | undefined)[]>(`
    BEGIN TRANSACTION;
    ${targetQuery}
    LET $begun = IF $target.kind = "eligible" AND $target.billing_account = $account {
      LET $slot = type::record("paddle_checkout_slot", record::id($workspace));
      UPDATE $attempt SET state = "creating", dispatch_started_at = time::now(), next_check_at = time::now() + 1m
        WHERE id = $slot.attempt AND state = "reserved" AND subject = $subject AND expires_at > time::now() RETURN VALUE id;
    } ELSE { [] };
    RETURN { taken: array::len($begun) = 1 };
    COMMIT TRANSACTION; /* redact */
  `, { ...scope, attempt: attempt.id, account: attempt.billing_account })
    .retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
  return results.some(result => result?.taken);
}

export async function expireUnsentCheckout(db: QueryClient, attempt: CheckoutAttempt) {
  await db.query(`
    UPDATE ONLY $attempt SET state = "canceled" WHERE state = "reserved" AND dispatch_started_at = NONE
      AND transaction_id = NONE AND expires_at <= time::now() RETURN NONE; /* redact */
  `, { attempt: attempt.id }).retry({ attempts: 5, retryDelay: 20, retryable: isAtomicConflict }).collect();
}

function checkoutLink(attempt: CheckoutAttempt, transaction: DirectCheckoutTransaction, slug: string, locale: Choice["locale"]) {
  const url = new URL(locale === "zh" ? "https://www.maplayer.top/zh/pricing/" : "https://www.maplayer.top/pricing/");
  // Open the already allocated transaction. Do not fall back to an items-based checkout.
  url.searchParams.set("_ptxn", transaction.id);
  url.hash = new URLSearchParams({ workspace_checkout_ref: String(attempt.claim.id), return_workspace: slug }).toString();
  return { checkoutUrl: url.toString(), transactionId: transaction.id };
}

// Read-only, minimal capability lookup for an already issued fixed checkout URL.
export const checkoutLinkStatusInput = z.strictObject({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
  reference: z.string().regex(/^[a-f0-9]{64}$/u),
  transactionId: z.string().regex(/^txn_[a-z0-9]{26}$/u),
});

export function createPaddleCheckoutService({
  environment = paddleHostedEnvironment(),
  enabled = Boolean(environment && env.PADDLE_API_KEY && env.PADDLE_WEBHOOK_SECRET && env.PADDLE_WORKSPACE_FIXED_CHECKOUT === "on"),
  resolveCustomer = (email: string) => {
    if (!environment || !env.PADDLE_API_KEY) throw new Error("Paddle API unavailable");
    return resolvePaddleCustomer(environment, email, env.PADDLE_API_KEY);
  },
  provider = environment && env.PADDLE_API_KEY
    ? paddleCheckoutProvider({ environment, apiKey: env.PADDLE_API_KEY }) : undefined,
  getDb = () => getRootDatabaseSession("_system"),
}: {
  environment?: PaddleEnvironment;
  enabled?: boolean;
  resolveCustomer?: (email: string) => Promise<string>;
  provider?: PaddleCheckoutProvider;
  getDb?: () => Promise<QueryClient>;
} = {}) {
  return {
    async checkoutLinkReplaced(input: z.infer<typeof checkoutLinkStatusInput>): Promise<boolean> {
      if (!environment) return false;
      const results = await (await getDb()).query<Array<boolean | undefined>>(`
        LET $previous = SELECT * FROM ONLY paddle_checkout_attempt
          WHERE transaction_key = $transactionKey AND transaction_id = $transactionId AND state = "canceled"
            AND environment = $environment AND claim = $claim LIMIT 1;
        LET $slot = SELECT * FROM ONLY paddle_checkout_slot WHERE workspace = $previous.workspace LIMIT 1;
        RETURN $previous != NONE AND $previous.workspace.slug = $slug
          AND $slot.attempt != NONE AND $slot.attempt != $previous.id
          AND $slot.attempt.environment = $environment AND $slot.attempt.transaction_id != NONE; /* redact */
      `, {
        slug: input.slug, transactionId: input.transactionId, environment,
        transactionKey: `${environment}:${input.transactionId}`,
        claim: new RecordId("paddle_checkout_claim", input.reference),
      }).collect();
      return results.at(-1) === true;
    },

    async status(slug: string, user: SessionUser) {
      const target = await statusTarget(await getDb(), { slug, subject: user.subject, environment });
      if (!target || target.kind === "forbidden" || target.kind === "workspace-not-found") requireEligible(target);
      const available = enabled && target?.kind === "eligible";
      const plans = available && environment ? [...(await checkoutPrices(await getDb(), environment)).keys()] : [];
      const attempt = target?.attempt;
      const checkoutState: "other-admin" | "checking" | "paid" | undefined = attempt
        ? attempt.subject !== user.subject ? "other-admin"
          : attempt.state === "reserved" || attempt.state === "creating" || attempt.state === "canceling" ? "checking"
            : attempt.state === "paid" ? "paid" : undefined
        : undefined;
      return {
        available,
        ...(available ? { plans, emailGate: assessCheckoutEmail(user).state, ...(checkoutState ? { checkoutState } : {}) } : {}),
        ...(target?.kind === "billing-forbidden" ? { billingAdminRequired: true } : {}),
        ...(enabled && target?.kind === "legacy-pending" ? { legacyVerificationPending: true } : {}),
        seatLimit: target?.seatLimit ?? null,
      };
    },

    async issue(slug: string, user: SessionUser, input?: unknown) {
      if (!enabled || !environment) throw new HttpError(503, "paddle-checkout-unavailable", "当前环境尚未开放结账。");
      const scope = { slug, subject: user.subject, environment };
      const target = await statusTarget(await getDb(), scope);
      requireEligible(target);
      const verified = assessCheckoutEmail(user);
      if (verified.state === "missing") {
        console.error("[paddle-checkout] IdP 未下发 email_verified claim");
        throw new HttpError(403, "paddle-checkout-email-unverified", "登录令牌缺少邮箱验证声明，请联系支持。", {
          reason: "email_verified_claim_missing",
        });
      }
      if (verified.state === "unverified") {
        throw new HttpError(403, "paddle-checkout-email-unverified", "请先验证登录邮箱，再发起结账。");
      }
      const picked = checkoutSelection.safeParse(input);
      if (!picked.success) throw new HttpError(400, "paddle-checkout-choice-required", "请在当前工作区重新选择套餐和席位。");
      if (!provider) throw new HttpError(503, "paddle-checkout-unavailable", "当前环境尚未开放结账。");
      const price = (await checkoutPrices(await getDb(), environment)).get(picked.data.planCode);
      if (!price) throw new HttpError(409, "paddle-checkout-price-unavailable", "暂时无法确认这个套餐的结账价格。");
      const choice: Choice = { ...picked.data, price };

      for (let turn = 0; turn < 2; turn += 1) {
        const current = await statusTarget(await getDb(), scope);
        requireEligible(current);
        let attempt = current?.attempt;
        let row: DirectCheckoutTransaction | undefined;
        if (!attempt) {
          const customer = await resolveCustomer(verified.email).then(id => customerId.parse(id)).catch(() => {
            throw new HttpError(502, "paddle-checkout-customer-unavailable", "暂时无法准备 Paddle 客户资料，请稍后重试或联系运营。");
          });
          attempt = await reserveCheckout(await getDb(), scope, choice, verified.email, customer);
        }
        if (attempt.subject !== user.subject) throw anotherCheckout();
        if (attempt.environment !== environment) throw checkoutBusy();
        if (attempt.state === "reserved") {
          if (attempt.expires_at.toDate().getTime() <= Date.now()) {
            await expireUnsentCheckout(await getDb(), attempt);
            continue;
          }
          if (await beginCheckoutCreation(await getDb(), attempt, scope)) {
            // Only this irreversible local transition permits POST. Neither a new process nor a
            // checkout retry may post again after it, even if the first response never arrived.
            row = await provider.create({ intent: String(attempt.id.id), customer: attempt.customer, price: attempt.price,
              seats: attempt.seats, planCode: attempt.plan_code }).catch(() => undefined);
          }
          attempt = await getCheckoutAttempt(await getDb(), attempt.id);
        }
        if (!row && !attempt.transaction_id && attempt.state === "creating") {
          // A concurrent click can receive the same transaction once its workspace's creator has stored it.
          for (let i = 0; i < 8 && !attempt.transaction_id; i += 1) {
            await Bun.sleep(25);
            attempt = await getCheckoutAttempt(await getDb(), attempt.id);
          }
          if (!attempt.transaction_id) {
            const matches = await provider.find({ intent: String(attempt.id.id), customer: attempt.customer,
              issuedAt: attempt.issued_at.toDate() }).catch(() => undefined);
            if (matches?.length !== 1) throw checkoutBusy();
            row = matches[0];
          }
        }
        if (!row && attempt.transaction_id) row = await provider.get(attempt.transaction_id).catch(() => undefined);
        if (!row || !exactTransaction(attempt, row)) throw checkoutBusy();
        if (!attempt.transaction_id) attempt = await stampTransaction(await getDb(), attempt, row);

        const state = transactionState(row);
        if (state === "paid") {
          await markCheckout(await getDb(), attempt, "paid");
          throw checkoutClosed();
        }
        if (state === "canceled") {
          await markCheckout(await getDb(), attempt, "canceled");
          continue;
        }
        if (state !== "open" || attempt.state !== "open") throw checkoutBusy();
        if (attempt.plan_code === choice.planCode && attempt.seats === choice.seats
          && attempt.expires_at.toDate().getTime() > Date.now()) {
          const beforeReturn = await statusTarget(await getDb(), scope);
          requireEligible(beforeReturn);
          if (String(beforeReturn?.attempt?.id) !== String(attempt.id)
            || beforeReturn?.attempt?.state !== "open"
            || String(beforeReturn?.billing_account) !== String(attempt.billing_account)) throw checkoutBusy();
          return checkoutLink(attempt, row, slug, choice.locale);
        }

        if (!await takeCancellation(await getDb(), attempt, scope)) throw checkoutBusy();
        // PATCH is followed by an independent read, even if the response was lost. A read error or
        // a nonterminal state leaves this intent occupying the slot. No second creation is allowed.
        await provider.cancel(row.id).catch(() => undefined);
        const closed = await provider.get(row.id).catch(() => undefined);
        if (!closed || !exactTransaction(attempt, closed)) throw checkoutBusy();
        const afterCancel = transactionState(closed);
        if (afterCancel === "paid") {
          await markCheckout(await getDb(), attempt, "paid");
          throw checkoutClosed();
        }
        if (afterCancel !== "canceled") throw checkoutBusy();
        await markCheckout(await getDb(), attempt, "canceled");
      }
      throw checkoutBusy();
    },
  };
}
