import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PaddleFetcher } from "./paddle-api";
import { paddleCheckoutProvider } from "./paddle-checkout-provider";

const transaction = "txn_0123456789abcdefghijklmnop";
const intent = "9567c1fc-8d28-46ef-901c-cdb1aaec9743";
const customer = "ctm_0123456789abcdefghijklmnop";
const price = "pri_0123456789abcdefghijklmnop";
const scope = { environment: "sandbox", apiKey: "local-fixture" } as const;
const base = { id: transaction, origin: "api", collection_mode: "automatic", status: "draft",
  customer_id: customer, custom_data: { workspace_checkout_intent: intent }, items: [{ price: { id: price }, quantity: 3 }],
  subscription_id: null, payments: [] };

test("Paddle fixed transaction sends provider-owned item and opaque reference, and a lost response does not replay POST", async () => {
  const requests: Array<{ url: string; method: string | undefined; body?: string }> = [];
  const fake: PaddleFetcher = async (url, init) => {
    requests.push({ url: url.href, method: init.method, body: String(init.body) });
    throw new Error("simulated lost transport response");
  };
  const provider = paddleCheckoutProvider(scope, fake);
  await expect(provider.create({ intent, customer, price, seats: 3, planCode: "team_usd_monthly" })).rejects.toThrow("simulated lost transport response");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ url: "https://sandbox-api.paddle.com/transactions", method: "POST" });
  expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
    collection_mode: "automatic", customer_id: customer, items: [{ price_id: price, quantity: 3 }],
    custom_data: { workspace_checkout_intent: intent, plan_code: "team_usd_monthly" },
  });
});

test("Paddle readback follows same-origin exact filters and never returns a different or raw legacy checkout reference", async () => {
  const seen: URL[] = [];
  const when = new Date("2026-01-05T05:15:00.000Z");
  const fake: PaddleFetcher = async url => {
    seen.push(url);
    return Response.json({ data: [{ ...base, custom_data: { workspace_checkout_intent: "other" } }, base],
      meta: { pagination: { has_more: false } } });
  };
  const provider = paddleCheckoutProvider(scope, fake);
  expect(await provider.find({ intent, customer, issuedAt: when })).toEqual([base]);
  expect(seen[0]?.host).toBe("sandbox-api.paddle.com");
  expect(seen[0]?.searchParams.get("origin")).toBe("api");
  expect(seen[0]?.searchParams.get("customer_id")).toBe(customer);
  expect(seen[0]?.searchParams.get("created_at[GTE]")).toBe("2026-01-05T05:14:00.000Z");
  const token = "fixture-checkout-with-no-live-credentials";
  const legacy: PaddleFetcher = async () => Response.json({
    data: [{ ...base, origin: "web", custom_data: { workspace_claim_token: token } }],
    meta: { pagination: { has_more: false } },
  });
  expect(await paddleCheckoutProvider(scope, legacy).findLegacy?.({
    claimHash: createHash("sha256").update(token).digest("hex"), customer, issuedAt: when,
  })).toEqual([{ ...base, origin: "web", custom_data: null }]);
});

test("Paddle cancellation may target only the existing transaction and caller performs independent GET", async () => {
  const methods: Array<{ url: string; method?: string; body: unknown }> = [];
  const fake: PaddleFetcher = async (url, init) => {
    methods.push({ url: url.href, method: init.method, body: init.body ? JSON.parse(String(init.body)) : null });
    return Response.json({ data: { ...base, status: "canceled" } });
  };
  const provider = paddleCheckoutProvider(scope, fake);
  await expect(provider.cancel("../wrong")).rejects.toThrow();
  expect(methods).toHaveLength(0);
  expect(await provider.cancel(transaction)).toMatchObject({ id: transaction, status: "canceled" });
  expect(await provider.get(transaction)).toMatchObject({ id: transaction, status: "canceled" });
  const url = "https://sandbox-api.paddle.com/transactions/" + transaction;
  expect(methods).toEqual([
    { url, method: "PATCH", body: { status: "canceled" } },
    { url, method: "GET", body: null },
  ]);
});
