import { expect, test } from "bun:test";
import { DateTime, RecordId } from "surrealdb";
import type { PaddleFetcher } from "./paddle-api";
import { observeSandboxCharge } from "./paddle-sandbox-charge-audit";
import type { ChargeReview } from "./paddle-sandbox-charge-audit-store";

const config = { environment: "sandbox", apiKey: "pdl_sdbx_apikey_fixture" } as const;
const at = (s: string) => new DateTime(s);
const row: ChargeReview = {
  id: new RecordId("paddle_sandbox_charge_audit", "fixture"), reference: "fixture-audit",
  subscription_id: "sub_" + "a".repeat(26), customer_id: "ctm_" + "b".repeat(26),
  currency: "USD", confirmed_minor: "5300", state: "pending",
  window_start: at("2026-12-21T09:13:53.999999Z"), window_end: at("2026-12-21T09:14:14Z"),
  deadline: at("2026-12-21T09:15:24Z"),
};
const id = "txn_" + "c".repeat(26);
const trueCapture = {
  payment_attempt_id: "fixture-capture", status: "captured", amount: "5301", captured_at: "2026-12-21T09:13:57.432Z",
};
const known = {
  id, origin: "subscription_update", subscription_id: row.subscription_id, customer_id: row.customer_id,
  status: "completed", collection_mode: "automatic", currency_code: "USD", created_at: "2026-12-21T09:13:54.277Z",
  details: { totals: { currency_code: "USD", grand_total: "5301", balance: "0", credit: "0" } },
  payments: [trueCapture],
};
const signal = new AbortController().signal;

const page = (data: unknown[], next?: string) => Response.json({
  data, meta: { pagination: { has_more: !!next, next } },
});

test("沙盒账单核对比较 capture，不拿含余额抵扣的应收或授权尝试当实扣", async () => {
  const results = [
    known,
    { ...known, details: { totals: { currency_code: "USD", grand_total: "5200", balance: "0", credit: "101" } },
      payments: [{ ...trueCapture, status: "authorized", amount: "9000", captured_at: null },
        { ...trueCapture, amount: "5200" }, { ...trueCapture, amount: "5200" }] },
    { ...known, details: { totals: { currency_code: "USD", grand_total: "0", balance: "0", credit: "5301" } }, payments: [] },
  ];
  for (const [i, expected] of ["5301", "5200", "0"].entries()) {
    const result = await observeSandboxCharge(config, row, async (url, request) => {
      expect(url.origin).toBe("https://sandbox-api.paddle.com");
      expect(url.pathname).toBe("/transactions");
      expect(request.method).toBe("GET");
      expect(url.searchParams.get("subscription_id")).toBe(row.subscription_id);
      expect(url.searchParams.get("customer_id")).toBe(row.customer_id);
      expect(url.searchParams.get("origin")).toBe("subscription_update");
      expect(url.searchParams.get("created_at[GTE]")).toBe(row.window_start.toISOString());
      expect(url.searchParams.get("created_at[LT]")).toBe(row.window_end.toISOString());
      expect(url.searchParams.get("status")).toBeNull();
      expect(url.searchParams.get("per_page")).toBe("30");
      return page([results[i]!]);
    }, signal);
    expect(result).toMatchObject({ final: true, result: {
      state: i === 0 ? "overcharge" : "matched", count: 1, capturedMinor: expected, transactionId: id,
    } });
  }
});

test("两页重复 ID 不重复算，第二笔未完成也使归属不唯一", async () => {
  for (const ambiguous of [false, true]) {
    let calls = 0;
    const get: PaddleFetcher = async (url) => {
      const cursor = url.searchParams.get("after");
      calls++;
      if (cursor === null) return page([known], "https://sandbox-api.paddle.com/transactions?after=fixture");
      expect(cursor).toBe("fixture");
      expect(url.searchParams.get("origin")).toBe("subscription_update");
      return page([ambiguous ? { ...known, id: "txn_" + "d".repeat(26), status: "paid" } : known]);
    };
    const r = await observeSandboxCharge(config, row, get, signal);
    expect(calls).toBe(2);
    expect(r.result.state).toBe(ambiguous ? "unverified" : "overcharge");
    if (ambiguous) expect(r.result).toMatchObject({ count: 2, reason: "multiple-candidates" });
  }
});

test("无账单、Paid 未完成、错归属/币种、无捕获、非法分页都不报超额", async () => {
  const cases: { data: unknown[]; next?: string; reason: string }[] = [
    { data: [], reason: "no-candidate" },
    { data: [{ ...known, status: "paid" }], reason: "not-completed" },
    { data: [{ ...known, subscription_id: "sub_" + "d".repeat(26) }], reason: "provider-filter-mismatch" },
    { data: [{ ...known, origin: "subscription_recurring" }], reason: "provider-filter-mismatch" },
    { data: [{ ...known, created_at: "2026-12-21T09:14:14Z" }], reason: "provider-filter-mismatch" },
    { data: [{ ...known, currency_code: "EUR" }], reason: "currency-mismatch" },
    { data: [{ ...known, payments: [{ ...trueCapture, status: "pending" }] }], reason: "capture-not-proven" },
    { data: [known], next: "https://wrong.example/transactions?after=fixture", reason: "provider-read-unavailable" },
  ];
  for (const c of cases) {
    let read = 0;
    const result = await observeSandboxCharge(config, row, async () => { read++; return page(c.data, c.next); }, signal);
    expect(result.result).toMatchObject({ state: "unverified", reason: c.reason });
    expect(result.result.capturedMinor).toBeUndefined();
    expect(read).toBe(1);
  }
});
