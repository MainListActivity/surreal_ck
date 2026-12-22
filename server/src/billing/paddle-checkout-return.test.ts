import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { DateTime, RecordId } from "surrealdb";
import { readCheckoutPaymentReturn } from "./paddle-checkout-return";

const token = "t".repeat(43);
const reference = createHash("sha256").update(token).digest("hex");
const transaction = "txn_" + "a".repeat(26);
const customer = "ctm_" + "b".repeat(26);
const now = Date.parse("2026-12-22T01:00:00Z");
const date = (offset: number) => new Date(now + offset).toISOString();
const workspace = new RecordId("workspace", "qa");
const claim = { customer_id: customer, issued_at: new DateTime(date(-60_000)), expires_at: new DateTime(date(1_740_000)) };
const providerData = {
  id: transaction, customer_id: customer, origin: "web", collection_mode: "automatic",
  status: "paid", created_at: date(-50_000),
  custom_data: { workspace_claim_token: token },
  payments: [{ status: "captured", captured_at: date(-20_000) }],
};

async function read({ data = providerData, found = true, params = { reference, transaction } }: {
  data?: unknown; found?: boolean; params?: { reference: string; transaction: string };
} = {}) {
  const calls: string[] = [];
  const result = await readCheckoutPaymentReturn({
    system: { query: (sql, vars) => {
      expect(sql).not.toMatch(/\b(?:CREATE|UPDATE|DELETE|INSERT|UPSERT)\b/u);
      expect(vars).toMatchObject({ workspace, subject: "return-owner", environment: "sandbox" });
      return { collect: async () => [found ? claim : undefined] };
    } } as Parameters<typeof readCheckoutPaymentReturn>[0]["system"],
    workspace, subject: "return-owner", environment: "sandbox", apiKey: "synthetic-only",
    ...params, signal: new AbortController().signal,
  }, async (url, init) => {
    calls.push(url.href);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    return Response.json({ data });
  }, () => now);
  return { result, calls };
}

test("a current checkout can be confirmed from the provider before any local paid projection", async () => {
  const { result, calls } = await read();
  expect(calls).toEqual([`https://sandbox-api.paddle.com/transactions/${transaction}`]);
  expect(result).toEqual({ kind: "received", orderId: transaction, paidAt: date(-20_000) });
  expect(JSON.stringify(result)).not.toContain(token);
});

test("a nonexistent or unauthorized checkout claim never reaches Paddle", async () => {
  expect(await read({ found: false })).toEqual({ result: { kind: "none" }, calls: [] });
  expect(await read({ params: { reference, transaction: "../billed" } })).toEqual({ result: { kind: "none" }, calls: [] });
});

test("a syntactically valid transaction is not proof without matching ownership, capture, origin, and age", async () => {
  for (const data of [
    { ...providerData, id: "txn_" + "c".repeat(26) },
    { ...providerData, customer_id: "ctm_" + "c".repeat(26) },
    { ...providerData, custom_data: { workspace_claim_token: "x".repeat(43) } },
    { ...providerData, origin: "subscription_recurring" },
    { ...providerData, created_at: date(-61_000) },
    { ...providerData, payments: [{ status: "captured", captured_at: date(1_000) }] },
    { ...providerData, status: "canceled" },
  ]) expect((await read({ data })).result).toEqual({ kind: "none" });
  expect((await read({ data: { ...providerData, status: "ready", payments: [] } })).result).toEqual({ kind: "checking" });
  expect((await read({ data: { ...providerData, status: "completed" } })).result.kind).toBe("received");
});


test("bad upstream data cannot erase a possibly paid return", async () => {
  await expect(read({ data: {} })).rejects.toMatchObject({ status: 503 });
  expect((await read({ data: { ...providerData, custom_data: null } })).result).toEqual({ kind: "none" });
});
