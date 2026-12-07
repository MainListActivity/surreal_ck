import { expect, test } from "bun:test";
import { checkPaddleReadiness } from "./paddle-readiness";

const origin = "https://sandbox-api.paddle.com";
const issuer = "https://identity.example.test/t/ck";
const webhookUrl = "https://billing.example.test/api/billing/paddle/webhook";
const apiKey = "pdl_sdbx_apikey_fixture";
const webhookSecret = "fixture-webhook-secret";
const portalToken = "never-print-this-token";
const codes = [
  "team_usd_annual", "team_usd_monthly", "team_cny_annual_once",
  "business_usd_annual", "business_usd_monthly", "business_cny_annual_once",
];
const prices = codes.map((plan_code, index) => ({
  id: `pri_${String(index).padStart(26, "0")}`, custom_data: { plan_code },
}));
const deployed = Object.fromEntries(prices.map(({ id, custom_data }) => [custom_data.plan_code, id]));
const config = {
  environment: "sandbox", apiKey, webhookSecret, issuer, webhookUrl, publicPriceMap: JSON.stringify(deployed),
} as const;
const events = [
  "transaction.paid", "transaction.completed",
  "subscription.created", "subscription.updated", "subscription.activated", "subscription.canceled",
  "subscription.past_due", "subscription.paused", "subscription.resumed",
  "adjustment.created", "adjustment.updated",
];
const target = {
  type: "url", active: true, traffic_source: "platform", destination: webhookUrl,
  subscribed_events: events.map((name) => ({ name })),
};
const page = (data: unknown[], next?: string) =>
  Response.json({ data, meta: { pagination: { has_more: !!next, next: next ?? null } } });

function fixture(overrides: Record<string, (url: URL) => Response> = {}) {
  const requested: string[] = [];
  const mapped: string[] = [];
  const fetcher: NonNullable<Parameters<typeof checkPaddleReadiness>[1]["fetcher"]> = async (url, init) => {
    requested.push(url.href);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    if (url.origin === new URL(issuer).origin) {
      expect(url.href).toBe(`${issuer}/.well-known/openid-configuration`);
      expect(new Headers(init.headers).has("Authorization")).toBe(false);
      return overrides.discovery?.(url) ?? Response.json({ issuer, claims_supported: ["email_verified"] });
    }
    expect(url.origin).toBe(origin);
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${apiKey}`);
    const override = overrides[url.pathname];
    if (override) return override(url);
    switch (url.pathname) {
      case "/customers": return page([{ id: "ctm_fixture" }]);
      case "/prices": return url.searchParams.has("after")
        ? page(prices.slice(3)) : page(prices.slice(0, 3), `${origin}/prices?after=cursor`);
      case "/subscriptions": return page([{ management_urls: { cancel: `https://example.test/?token=${portalToken}` } }]);
      case "/notification-settings": return page([target, { ...target, traffic_source: "simulation" }]);
      default: throw new Error("Unexpected request");
    }
  };
  return { fetcher, requested, mapped };
}

test("只通过 GET 核对环境、分页目录、通知与 discovery；管理链接和密钥不进入报告", async () => {
  const { fetcher, mapped, requested } = fixture();
  const report = await checkPaddleReadiness(config, {
    fetcher, mapping: async (environment, id, code) => {
      expect(environment).toBe("sandbox");
      expect(id).toBe(prices.find(({ custom_data }) => custom_data.plan_code === code)?.id);
      mapped.push(code);
      return true;
    },
  });
  expect(mapped).toEqual(codes);
  expect(requested).toHaveLength(6);
  expect(report.checks.filter(({ status }) => status === "fail")).toEqual([]);
  expect(report.checks.find(({ check }) => check === "customer_portal_session.write")?.status).toBe("pass");
  expect(report.checks.filter(({ status }) => status === "manual").map(({ check }) => check))
    .toEqual(["customer.write", "web-email-verified"]);
  expect(report.ready).toBe(false);
  expect(JSON.stringify(report)).not.toContain(apiKey);
  expect(JSON.stringify(report)).not.toContain(webhookSecret);
  expect(JSON.stringify(report)).not.toContain(portalToken);
});

test("逐项列出缺价、映射缺口及缺少的事件；没有订阅链接时门户权限改为人工核对", async () => {
  const { fetcher } = fixture({
    "/prices": () => page(prices.slice(1)),
    "/subscriptions": () => page([]),
    "/notification-settings": () => page([{ ...target, subscribed_events: events.slice(0, -2).map((name) => ({ name })) }]),
  });
  const report = await checkPaddleReadiness(config, {
    fetcher, mapping: async (_environment, _id, code) => !code.startsWith("business"),
  });
  const gaps = report.checks.filter(({ status }) => status === "fail");
  expect(gaps.map(({ check }) => check)).toEqual([
    "public-price:team_usd_annual", "business_usd_annual", "business_usd_monthly", "business_cny_annual_once",
    "webhook-event", "webhook-event",
  ]);
  expect(gaps.at(-2)?.detail).toContain("adjustment.created");
  expect(gaps.at(-1)?.detail).toContain("adjustment.updated");
  expect(report.checks.find(({ check }) => check === "customer_portal_session.write")?.status).toBe("manual");
});

test("拒绝跨域分页，不重试不可读的系统库，不回显 Paddle 响应或错误", async () => {
  const { fetcher, requested } = fixture({
    "/customers": () => new Response(apiKey, { status: 403 }),
    "/notification-settings": () => page([target], "https://untrusted.example.test/notification-settings?after=cursor"),
    discovery: () => Response.json({ issuer: "https://wrong.example.test" }),
  });
  let attempts = 0;
  const report = await checkPaddleReadiness(config, {
    fetcher, mapping: async () => { attempts += 1; throw new Error(apiKey); },
  });
  expect(attempts).toBe(1);
  expect(requested.some((url) => url.includes("untrusted"))).toBe(false);
  expect(report.checks.filter(({ status }) => status === "fail")).toHaveLength(9);
  expect(JSON.stringify(report)).not.toContain(apiKey);
});

test("拒绝跨环境的 API key；模拟目标不能证明真实平台通知可送达", async () => {
  const { fetcher, requested } = fixture({
    "/notification-settings": () => page([{ ...target, traffic_source: "simulation" }]),
  });
  const wrong = await checkPaddleReadiness({ ...config, environment: "production" }, {
    fetcher, mapping: async (environment) => environment === "production",
  });
  expect(requested).toEqual([`${issuer}/.well-known/openid-configuration`]);
  expect(wrong.checks.filter(({ status }) => status === "fail")).toHaveLength(4);
  const sandbox = await checkPaddleReadiness(config, {
    fetcher, mapping: async () => true,
  });
  expect(sandbox.checks.find(({ check }) => check === "webhook-target")?.status).toBe("fail");
});

test("核对部署中实际使用的 ID，不能用同编码的另一条 Paddle 价格代替；非托管 ID 也查映射", async () => {
  const oldId = `pri_${"b".repeat(26)}`;
  const privateId = `pri_${"c".repeat(26)}`;
  const { fetcher } = fixture({
    "/prices": () => page([...prices, { id: privateId, custom_data: { plan_code: "pc_license_usd" } }]),
  });
  const mapped = new Map<string, string>();
  const report = await checkPaddleReadiness({
    ...config, publicPriceMap: JSON.stringify({ ...deployed, team_usd_monthly: oldId, pc_license_usd: privateId }),
  }, {
    fetcher, mapping: async (environment, id, code) => {
      expect(environment).toBe("sandbox");
      mapped.set(id, code);
      return id !== privateId;
    },
  });
  expect(mapped.get(oldId)).toBe("team_usd_monthly");
  expect(mapped.get(deployed.team_usd_monthly!)).toBe("team_usd_monthly");
  expect(mapped.get(privateId)).toBe("pc_license_usd");
  expect(report.checks.filter(({ status }) => status === "fail").map(({ check }) => check))
    .toEqual(["public-price:team_usd_monthly", "pc_license_usd"]);
});

test("缺少密钥与无效部署价格映射分别报告，不回显原始配置", async () => {
  const { fetcher, requested } = fixture();
  const report = await checkPaddleReadiness({
    ...config, apiKey: "", webhookSecret: " ", publicPriceMap: JSON.stringify({ team_usd_annual: webhookSecret }),
  }, {
    fetcher, mapping: async () => { throw new Error("Unexpected lookup"); },
  });
  expect(requested).toEqual([`${issuer}/.well-known/openid-configuration`]);
  for (const check of ["PADDLE_API_KEY", "PADDLE_WEBHOOK_SECRET", "PUBLIC_PADDLE_PRICE_MAP"]) {
    expect(report.checks.find((entry) => entry.check === check)?.status).toBe("fail");
  }
  expect(JSON.stringify(report)).not.toContain(webhookSecret);
});
