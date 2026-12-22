import { createHash, randomBytes } from "node:crypto";
import type { SessionUser } from "@surreal-ck/shared";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import { z } from "zod";
import { getRootDatabaseSession } from "../db/root-connection";
import { isAtomicConflict } from "../db/atomic-conflict-retry";
import { env } from "../env";
import { HttpError } from "../http-error";
import { PADDLE_API_ORIGINS, paddleHostedEnvironment, type PaddleEnvironment } from "./paddle-api";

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
  kind: "eligible" | "workspace-not-found" | "forbidden" | "assignment-conflict" | "billing-forbidden";
};

const targetQuery = `
  LET $workspace = SELECT VALUE id FROM ONLY workspace WHERE slug = $slug LIMIT 1;
  LET $target = IF $workspace = NONE { { kind: "workspace-not-found" } } ELSE {
    LET $candidate = fn::paddle_checkout_target($workspace, $subject, $environment);
    IF $candidate.kind != "eligible" OR $environment = NONE { $candidate } ELSE {
      -- 本地权益到期不代表 Paddle 订阅已取消。欠费应先处理原付款。
      LET $open = SELECT VALUE id FROM ONLY billing_subscription
        WHERE environment = $environment AND quota_claim.workspace = $workspace AND status = "past_due" LIMIT 1;
      IF $open != NONE { { kind: "assignment-conflict" } } ELSE { $candidate };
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

export function createPaddleCheckoutService({
  environment = paddleHostedEnvironment(),
  enabled = Boolean(environment && env.PADDLE_API_KEY && env.PADDLE_WEBHOOK_SECRET),
  resolveCustomer = (email: string) => {
    if (!environment || !env.PADDLE_API_KEY) throw new Error("Paddle API unavailable");
    return resolvePaddleCustomer(environment, email, env.PADDLE_API_KEY);
  },
  getDb = () => getRootDatabaseSession("_system"),
}: {
  environment?: PaddleEnvironment;
  enabled?: boolean;
  resolveCustomer?: (email: string) => Promise<string>;
  getDb?: () => Promise<Pick<SurrealSession, "query">>;
} = {}) {
  return {
    async status(slug: string, user: SessionUser) {
      const db = await getDb();
      const results = await db.query<[undefined, undefined, (CheckoutTarget & { seatLimit?: number })?]>(`
        ${targetQuery}
        RETURN object::extend($target, { seatLimit: IF $workspace != NONE { fn::workspace_paid_seat_limit($workspace) } ELSE { NONE } });
      `, { slug, subject: user.subject, environment }).collect();
      const target = results[2];
      if (!target || target.kind === "forbidden" || target.kind === "workspace-not-found") requireEligible(target);
      const available = enabled && target?.kind === "eligible";
      return {
        available,
        ...(available ? { emailGate: assessCheckoutEmail(user).state } : {}),
        ...(target?.kind === "billing-forbidden" ? { billingAdminRequired: true } : {}),
        seatLimit: target?.seatLimit ?? null,
      };
    },

    async issue(slug: string, user: SessionUser) {
      if (!enabled) throw new HttpError(503, "paddle-checkout-unavailable", "当前环境尚未开放结账。");
      const db = await getDb();
      const params = { slug, subject: user.subject, environment };
      const results = await db.query<[undefined, undefined, CheckoutTarget?]>(
        `${targetQuery} RETURN $target;`, params,
      ).collect();
      requireEligible(results[2]);

      const emailGate = assessCheckoutEmail(user);
      if (emailGate.state === "missing") {
        console.error("[paddle-checkout] IdP 未下发 email_verified claim");
        throw new HttpError(403, "paddle-checkout-email-unverified", "登录令牌缺少邮箱验证声明，请联系支持。", {
          reason: "email_verified_claim_missing",
        });
      }
      if (emailGate.state === "unverified") {
        throw new HttpError(403, "paddle-checkout-email-unverified", "请先验证登录邮箱，再发起结账。");
      }
      const { email } = emailGate;
      const customer = await resolveCustomer(email).then((id) => customerId.parse(id)).catch(() => {
        throw new HttpError(502, "paddle-checkout-customer-unavailable", "暂时无法准备 Paddle 客户资料，请稍后重试或联系运营。");
      });

      const token = randomBytes(32).toString("base64url");
      // 客户资料查询可能跨越 root session 的淘汰窗口，写入前重新取得会话。
      const writeDb = await getDb();
      const issued = await writeDb.query<(CheckoutTarget & { expires_at?: DateTime } | undefined)[]>(`
        BEGIN TRANSACTION;
        ${targetQuery}
        LET $result = IF $target.kind != "eligible" { $target } ELSE {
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
          INSERT IGNORE INTO paddle_checkout_claim {
            id: $tokenId, workspace: $workspace, billing_account: $account, subject: $subject, customer_id: $customer,
            issued_at: $now, expires_at: $now + 30m, environment: $environment,
          } RETURN NONE;
          LET $claim = SELECT * FROM ONLY $tokenId;
          IF $claim = NONE OR $claim.workspace != $workspace OR $claim.subject != $subject
            OR $claim.environment != $environment OR $claim.billing_account != $account
            OR $claim.customer_id != $customer OR $claim.consumed_by != NONE
            OR $claim.consumed_at != NONE OR $claim.expires_at <= $now {
            THROW "checkout-claim-mismatch";
          };
          DELETE paddle_checkout_claim WHERE workspace = $workspace AND expires_at <= $now RETURN NONE;
          { kind: "eligible", expires_at: $claim.expires_at };
        };
        RETURN $result;
        COMMIT TRANSACTION; /* redact */
      `, { ...params, email, customer, tokenId: paddleCheckoutClaimId(token) })
        .retry({ attempts: 3, retryDelay: 20, retryable: isAtomicConflict })
        .collect();
      const result = issued.find((entry) => entry?.kind);
      requireEligible(result);
      if (!result?.expires_at) throw new Error("Paddle checkout claim has no expiry");

      const url = new URL("https://www.maplayer.top/pricing/");
      url.hash = new URLSearchParams({
        workspace_checkout: token,
        return_workspace: slug,
        return_reference: createHash("sha256").update(token).digest("hex"),
        customer_id: customer,
        expires_at: result.expires_at.toDate().toISOString(),
        ...(environment === "production" ? { paddle_environment: environment } : {}),
      }).toString();
      return { checkoutUrl: url.toString() };
    },
  };
}
