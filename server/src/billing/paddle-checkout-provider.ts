import { createHash } from "node:crypto";
import { z } from "zod";
import { PaddleApiError, PADDLE_API_ORIGINS, paddlePages, type PaddleConfig, type PaddleFetcher } from "./paddle-api";

export const directTransactionId = z.string().regex(/^txn_[a-z0-9]{26}$/u);
const transaction = z.object({
  id: directTransactionId,
  origin: z.string(),
  customer_id: z.string().nullable(),
  collection_mode: z.string(),
  status: z.string(),
  custom_data: z.object({ workspace_checkout_intent: z.string().optional(), workspace_claim_token: z.string().optional() }).nullish(),
  items: z.array(z.object({ price: z.object({ id: z.string() }), quantity: z.int() })),
  payments: z.array(z.object({ status: z.string() })),
  subscription_id: z.string().nullable(),
});

export type DirectCheckoutTransaction = z.infer<typeof transaction>;
type Identity = { intent: string; customer: string };
export type CreateCheckoutTransaction = Identity & { price: string; seats: number; planCode: string };
export interface PaddleCheckoutProvider {
  create(input: CreateCheckoutTransaction): Promise<DirectCheckoutTransaction>;
  get(id: string): Promise<DirectCheckoutTransaction | undefined>;
  find(input: Identity & { issuedAt: Date }): Promise<DirectCheckoutTransaction[]>;
  cancel(id: string): Promise<DirectCheckoutTransaction>;
  findLegacy?(input: { claimHash: string; customer: string; issuedAt: Date }): Promise<DirectCheckoutTransaction[]>;
}

export function paddleCheckoutProvider(config: PaddleConfig, fetcher: PaddleFetcher = fetch): PaddleCheckoutProvider {
  async function request(method: "GET" | "POST" | "PATCH", id?: string, body?: unknown) {
    const path = id ? `/transactions/${directTransactionId.parse(id)}` : "/transactions";
    const response = await fetcher(new URL(path, PADDLE_API_ORIGINS[config.environment]), {
      method,
      headers: { Authorization: `Bearer ${config.apiKey}`, "Paddle-Version": "1",
        ...(body ? { "Content-Type": "application/json" } : {}) },
      redirect: "error", signal: AbortSignal.timeout(8_000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (method === "GET" && response.status === 404) return undefined;
    if (!response.ok) throw new PaddleApiError(`Paddle checkout ${method} HTTP ${response.status}`);
    const { data } = z.object({ data: transaction }).parse(await response.json());
    return data;
  }

  return {
    async create({ intent, customer, price, seats, planCode }) {
      // Paddle has no arbitrary-operation idempotency key. Never retry POST here.
      const created = await request("POST", undefined, {
        collection_mode: "automatic", customer_id: customer,
        items: [{ price_id: price, quantity: seats }],
        custom_data: { workspace_checkout_intent: intent, plan_code: planCode },
      });
      if (!created) throw new PaddleApiError("Paddle checkout returned no transaction");
      return created;
    },
    get: (id) => request("GET", id),
    async find({ intent, customer, issuedAt }) {
      const matches: DirectCheckoutTransaction[] = [];
      let pages = 0;
      const filters = {
        origin: "api", customer_id: customer,
        "created_at[GTE]": new Date(issuedAt.getTime() - 60_000).toISOString(),
      };
      for await (const page of paddlePages(config, "/transactions", filters, transaction, fetcher, AbortSignal.timeout(8_000))) {
        if (++pages > 5) throw new PaddleApiError("Paddle checkout readback incomplete");
        matches.push(...page.filter((row) => row.custom_data?.workspace_checkout_intent === intent));
        if (matches.length > 1) break;
      }
      return matches;
    },
    async findLegacy({ claimHash, customer, issuedAt }) {
      const matches: DirectCheckoutTransaction[] = [];
      let pages = 0;
      const filters = { origin: "web", customer_id: customer,
        "created_at[GTE]": new Date(issuedAt.getTime() - 60_000).toISOString() };
      for await (const page of paddlePages(config, "/transactions", filters, transaction, fetcher, AbortSignal.timeout(8_000))) {
        if (++pages > 5) throw new PaddleApiError("Paddle legacy checkout readback incomplete");
        for (const row of page) {
          const token = row.custom_data?.workspace_claim_token;
          if (row.origin === "web" && row.customer_id === customer && row.collection_mode === "automatic" && token
            && createHash("sha256").update(token).digest("hex") === claimHash) {
            matches.push({ ...row, custom_data: null });
          }
        }
      }
      return matches;
    },
    async cancel(id) {
      const canceled = await request("PATCH", id, { status: "canceled" });
      if (!canceled) throw new PaddleApiError("Paddle checkout cancellation was not confirmed");
      return canceled;
    },
  };
}
