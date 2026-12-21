import { expect, test } from "bun:test";
import { HttpError } from "../http-error";
import { createSandboxSubscriptionClient } from "./paddle-subscription-preview";

const sandboxKey = "pdl_sdbx_apikey_fixture";
const subId = `sub_${"a".repeat(26)}`;
const customerId = `ctm_${"b".repeat(26)}`;
const teamPrice = `pri_${"c".repeat(26)}`;
const businessPrice = `pri_${"d".repeat(26)}`;
const email = "qa-paddle-regression@qa.maplayer.top";
const now = new Date("2026-12-19T10:00Z");
const endsAt = "2027-01-19T08:30:00Z";
const snapshotRevision = "2026-12-19T08:30:00.123456Z";
const scope = { subId, customerId, verifiedQaEmail: email, now, signal: AbortSignal.timeout(3_000) };
const providerItem = (code: string, id: string, amount: string, quantity: number) => ({
  quantity, recurring: true, price: {
    id, status: "active", type: "standard", billing_cycle: { interval: "month", frequency: 1 },
    custom_data: { plan_code: code }, tax_mode: "external", unit_price: { currency_code: "USD", amount },
    quantity: { minimum: 3, maximum: 100 },
  },
});
const providerSub = (items = [providerItem("team_usd_monthly", teamPrice, "4900", 3)]) => ({
  id: subId, customer_id: customerId, status: "active", collection_mode: "automatic",
  currency_code: "USD", items, updated_at: snapshotRevision, next_billed_at: endsAt, scheduled_change: null,
  current_billing_period: { starts_at: "2026-12-19T08:30:00Z", ends_at: endsAt },
  management_urls: { cancel: "https://paddle.invalid/?token=must-not-leak" },
});
const financials = {
  immediate_transaction: { details: { totals: { grand_total: "5449", credit_to_balance: "0", currency_code: "USD" } } },
  next_transaction: { details: { totals: { grand_total: "32337", credit_to_balance: "0", currency_code: "USD" } } },
  recurring_transaction_details: { totals: { total: "32337", currency_code: "USD" } },
};
// Paddle's documented preview is not the subscription entity and normally has no subscription id.
const providerPreview = (seats = 3) => ({
  ...providerSub([providerItem("business_usd_monthly", businessPrice, "9900", seats)]),
  id: undefined,
  ...financials,
});
const target = { planCode: "business_usd_monthly", priceId: businessPrice, seats: 3, proration: "prorated_immediately" as const };

function fixture({ subscription = providerSub(), customer = { id: customerId, email, status: "active" },
  price = providerItem("business_usd_monthly", businessPrice, "9900", 3).price,
  preview = providerPreview(),
}: { subscription?: ReturnType<typeof providerSub>; customer?: { id: string; email: string; status: string };
  price?: ReturnType<typeof providerItem>["price"]; preview?: unknown;
} = {}) {
  const calls: { url: string; method: string; body: unknown; redirect: string | undefined }[] = [];
  const reader = createSandboxSubscriptionClient({
    environment: "sandbox", apiKey: sandboxKey,
    fetcher: async (url, init) => {
      calls.push({ url: url.href, method: init.method ?? "", body: init.body ? JSON.parse(String(init.body)) : undefined, redirect: init.redirect });
      if (url.pathname === `/subscriptions/${subId}`) return Response.json({ data: subscription });
      if (url.pathname === `/customers/${customerId}`) return Response.json({ data: customer });
      if (url.pathname === `/prices/${businessPrice}`) return Response.json({ data: price });
      if (url.pathname === `/subscriptions/${subId}/preview`) return Response.json({ data: preview });
      return new Response("unexpected", { status: 499 });
    },
  });
  return { reader, calls };
}

test("只读预览只发往 Paddle sandbox 允许的路径，只下发归属校验后的有限金额", async () => {
  const { reader, calls } = fixture();
  const current = await reader.read(scope);
  expect(current).toEqual({
    planCode: "team_usd_monthly", priceId: teamPrice, seats: 3, providerRevision: snapshotRevision, nextBilledAt: endsAt,
  });
  expect(await reader.preview(scope, current, target)).toEqual({
    currency: "USD", unitMinor: "9900", immediateDueMinor: "5449", immediateCreditMinor: "0", nextDueMinor: "32337", recurringMinor: "32337",
  });
  expect(calls).toHaveLength(4);
  expect(calls.filter((call) => call.method === "PATCH")).toEqual([{
    url: `https://sandbox-api.paddle.com/subscriptions/${subId}/preview`, method: "PATCH", redirect: "error",
    body: { items: [{ price_id: businessPrice, quantity: 3 }], proration_billing_mode: "prorated_immediately", on_payment_failure: "prevent_change" },
  }]);
  for (const call of calls) expect(new URL(call.url).origin).toBe("https://sandbox-api.paddle.com");
});

test("正式环境、正式 key、普通邮箱和非正规 ID 都在请求发生前拒绝", async () => {
  let fetched = 0;
  const fetcher = async () => { fetched++; return new Response(); };
  for (const config of [
    { environment: "production" as const, apiKey: sandboxKey },
    { environment: "sandbox" as const, apiKey: "pdl_live_apikey_not_a_real_key" },
  ]) {
    const reader = createSandboxSubscriptionClient({ ...config, fetcher });
    await expect(reader.read(scope)).rejects.toMatchObject({ code: "paddle-change-unavailable" });
  }
  const reader = createSandboxSubscriptionClient({ environment: "sandbox", apiKey: sandboxKey, fetcher });
  for (const denied of [{ verifiedQaEmail: "outside@example.test" }, { subId: "fixture-not-provider-id" }]) {
    await expect(reader.read({ ...scope, ...denied })).rejects.toBeInstanceOf(HttpError);
  }
  expect(fetched).toBe(0);
});

test("不同客户、现有附加项、非当期状态和即将续费的订阅均不给报价", async () => {
  for (const sample of [
    { customer: { id: customerId, email: "qa-other@qa.maplayer.top", status: "active" } },
    { subscription: { ...providerSub(), customer_id: `ctm_${"e".repeat(26)}` } },
    { subscription: { ...providerSub(), id: undefined } },
    { subscription: { ...providerSub(), status: "past_due" } },
    { subscription: { ...providerSub(), next_billed_at: "2026-12-19T10:25:00Z" } },
    { subscription: { ...providerSub(), scheduled_change: { action: "cancel" } } },
    { subscription: providerSub([providerItem("team_usd_monthly", teamPrice, "4900", 3), providerItem("random_addon", teamPrice, "200", 1)]) },
  ]) {
    const { reader, calls } = fixture(sample as Parameters<typeof fixture>[0]);
    await expect(reader.read(scope)).rejects.toBeInstanceOf(HttpError);
    expect(calls.map((call) => call.method)).toEqual(["GET", "GET"]);
  }
});

test("不认可未知报价、过期/错价、无效席位或改变计费周期，不转发供应商错误原文", async () => {
  const { reader, calls } = fixture({ price: providerItem("business_usd_monthly", businessPrice, "1", 3).price });
  const current = await reader.read(scope);
  for (const change of [ { ...target, seats: 2 }, { ...target, seats: 101 }, { ...target, planCode: "business_usd_annual" }, target ]) {
    await expect(reader.preview(scope, current, change)).rejects.toBeInstanceOf(HttpError);
  }
  expect(calls.some((call) => call.method === "PATCH")).toBe(false);

  for (const preview of [
    providerPreview(4),
    { ...providerPreview(), id: `sub_${"f".repeat(26)}` },
    { ...providerPreview(), customer_id: `ctm_${"e".repeat(26)}` },
    { ...providerPreview(), customer_id: undefined },
    { ...providerPreview(),
      immediate_transaction: { details: { totals: { grand_total: "0", credit_to_balance: "0", currency_code: "EUR" } } } },
  ]) {
    const mismatch = fixture({ preview });
    const state = await mismatch.reader.read(scope);
    await expect(mismatch.reader.preview(scope, state, target)).rejects.toMatchObject({ code: "paddle-change-preview-mismatch" });
  }
});

test("预览带可选订阅 ID 时仍须与同一已核对的订阅一致，更新响应没有 ID 则只能待核对", async () => {
  const { reader } = fixture({ preview: { ...providerPreview(), id: subId } });
  const current = await reader.read(scope);
  expect((await reader.preview(scope, current, target)).immediateDueMinor).toBe("5449");

  const providerGateway = createSandboxSubscriptionClient({ environment: "sandbox", apiKey: sandboxKey,
    fetcher: async () => Response.json({ data: { ...providerSub([providerItem("business_usd_monthly", businessPrice, "9900", 3)]), id: undefined } }),
  });
  expect(await providerGateway.apply(scope, current, target)).toBe("unknown");
});

test("只发一次合法升级 PATCH，并要求扣款失败不改订阅；运输结果未知不自动重试", async () => {
  for (const outcome of ["accepted", "payment_declined", "permission_denied", "unknown"] as const) {
    let writes = 0;
    const client = createSandboxSubscriptionClient({ environment: "sandbox", apiKey: sandboxKey,
      fetcher: async (url, init) => {
        writes++;
        expect(url.href).toBe("https://sandbox-api.paddle.com/subscriptions/" + subId);
        expect(init.method).toBe("PATCH");
        expect(init.redirect).toBe("error");
        expect(JSON.parse(String(init.body))).toMatchObject({
          proration_billing_mode: "prorated_immediately", on_payment_failure: "prevent_change",
          items: [{ price_id: businessPrice, quantity: 3 }],
        });
        if (outcome === "accepted") return Response.json({ data: providerSub([providerItem("business_usd_monthly", businessPrice, "9900", 3)]) });
        if (outcome === "payment_declined") return Response.json({ error: { type: "request_error", code: "subscription_payment_declined", detail: "ignore provider body" } }, { status: 400 });
        if (outcome === "permission_denied") return new Response("ignore provider body", { status: 403 });
        throw new Error("provider may have applied before connection was lost");
      },
    });
    const before = { planCode: "team_usd_monthly", priceId: teamPrice, seats: 3, providerRevision: snapshotRevision, nextBilledAt: endsAt };
    await expect(client.apply(scope, before, { ...target, seats: 4 })).rejects.toBeInstanceOf(HttpError);
    expect(writes).toBe(0);
    expect(await client.apply(scope, before, target)).toBe(outcome);
    expect(writes).toBe(1);
  }
});


test("期末执行与截止前恢复都严格读回，PATCH 使用 do_not_bill", async () => {
  let active = "business";
  const calls: { method: string; body: unknown }[] = [];
  const client = createSandboxSubscriptionClient({
    environment: "sandbox", apiKey: sandboxKey,
    fetcher: async (url, init) => {
      calls.push({ method: init.method ?? "", body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url.pathname === `/subscriptions/${subId}`) {
        if (init.method === "PATCH") {
          const body = JSON.parse(String(init.body));
          active = body.items[0].price_id === teamPrice ? "team" : "business";
        }
        return Response.json({ data: providerSub([providerItem(
          active === "business" ? "business_usd_monthly" : "team_usd_monthly",
          active === "business" ? businessPrice : teamPrice,
          active === "business" ? "9900" : "4900", 3,
        )]) });
      }
      if (url.pathname === `/customers/${customerId}`) return Response.json({ data: { id: customerId, email, status: "active" } });
      return new Response("unexpected", { status: 499 });
    },
  });
  const current = await client.read(scope);
  expect(current.planCode).toBe("business_usd_monthly");
  expect(await client.applyPeriodEnd(scope, current, {
    planCode: "team_usd_monthly", priceId: teamPrice, seats: 3, proration: "do_not_bill",
  })).toBe("accepted");
  const reduced = await client.read(scope);
  expect(reduced.planCode).toBe("team_usd_monthly");
  expect(await client.restorePeriodEnd(scope, reduced, {
    planCode: current.planCode, priceId: current.priceId, seats: current.seats, proration: "do_not_bill",
  })).toBe("accepted");
  expect((await client.read(scope)).planCode).toBe("business_usd_monthly");
  expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
    { items: [{ price_id: teamPrice, quantity: 3 }], proration_billing_mode: "do_not_bill", on_payment_failure: "prevent_change" },
    { items: [{ price_id: businessPrice, quantity: 3 }], proration_billing_mode: "do_not_bill", on_payment_failure: "prevent_change" },
  ]);
});
