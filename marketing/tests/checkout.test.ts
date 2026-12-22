import { describe, expect, test } from "bun:test";
import { canContinueLegacyWorkspaceCheckout, checkoutCustomData, checkoutOffers, checkoutOverlaySettings, directPurchaseClaimLoginUrl, paddleCheckoutConfig, parsePriceMap, readPaddlePaymentLink, readFixedCheckoutEntry } from "../src/checkout";
import { paymentCompleteMessage } from "../src/scripts/paddle-checkout";
import { legalVersions } from "../src/legal/operator";

describe("Paddle 构建配置", () => {
  test("正式环境的开关控制工作区结账，既有交易付款链接仍可使用", () => {
    const sandbox = { environment: "sandbox", token: "test_example", canStartCheckout: true };
    const live = { environment: "production", token: "live_example", canStartCheckout: false };
    expect(paddleCheckoutConfig("sandbox", "test_example")).toEqual(sandbox);
    expect(paddleCheckoutConfig("sandbox", "test_example", "off")).toEqual(sandbox);
    expect(paddleCheckoutConfig("production", "live_example")).toEqual(live);
    expect(paddleCheckoutConfig("production", "live_example", "off")).toEqual(live);
    expect(paddleCheckoutConfig("production", "live_example", "on")).toEqual({ ...live, canStartCheckout: true });
    expect(paddleCheckoutConfig("sandbox", undefined)).toBeUndefined();
    expect(paddleCheckoutConfig(undefined, undefined)).toBeUndefined();
  });

  test("付款链接只接受单一且有效的 Paddle 交易 ID", () => {
    const id = `txn_${"a".repeat(26)}`;
    expect(readPaddlePaymentLink(`?_ptxn=${id}`)).toBe(id);
    expect(readPaddlePaymentLink(`?_ptxn=${id}&_ptxn=${id}`)).toBeUndefined();
    expect(readPaddlePaymentLink("?_ptxn=javascript:bad")).toBeUndefined();
    expect(readPaddlePaymentLink("?other=txn")).toBeUndefined();
  });

  test("环境缺失、非法或与客户端 token 不一致时拒绝构建", () => {
    expect(() => paddleCheckoutConfig(undefined, "test_example")).toThrow("PUBLIC_PADDLE_ENVIRONMENT");
    expect(() => paddleCheckoutConfig("staging", undefined)).toThrow("PUBLIC_PADDLE_ENVIRONMENT");
    expect(() => paddleCheckoutConfig("sandbox", "live_example")).toThrow("test_");
    expect(() => paddleCheckoutConfig("production", "test_example")).toThrow("live_");
    expect(() => paddleCheckoutConfig("sandbox", "test_")).toThrow("test_");
    expect(() => paddleCheckoutConfig("production", "live_example", "true")).toThrow("PUBLIC_PADDLE_LIVE_AUTO_PROVISION");
  });

  test("解析部分价格映射；缺失套餐不对应任何购买价格", () => {
    const prices = parsePriceMap('{"pc_license_cny":"pri_example"}');
    expect(prices.get("pc_license_cny")).toBe("pri_example");
    expect(prices.get("pc_license_eur")).toBeUndefined();
    expect(prices.get("constructor")).toBeUndefined();
    expect(parsePriceMap(undefined).size).toBe(0);
  });

  test("拒绝畸形 JSON、非对象和无效 price ID", () => {
    for (const raw of ["{", "null", "[]", '{"team_usd_annual":1}', '{"team_usd_annual":"pro_example"}']) {
      expect(() => parsePriceMap(raw)).toThrow("PUBLIC_PADDLE_PRICE_MAP");
    }
  });
});

test("legacy workspace links fail closed and cannot open a new checkout on reload", () => {
  const transaction = "txn_0123456789abcdefghijklmnop";
  const fragment = "#workspace_checkout=legacy&customer_id=ctm_fixture";
  expect(readFixedCheckoutEntry("", fragment)).toEqual({ kind: "retired" });
  expect(readFixedCheckoutEntry(`?_ptxn=${transaction}`, fragment)).toEqual({ kind: "retired" });
  expect(readFixedCheckoutEntry("", "#workspace_checkout=retired")).toEqual({ kind: "retired" });
  expect(readFixedCheckoutEntry("", "#pricing")).toEqual({ kind: "public" });
});
test("legacy link can only continue during explicit compatibility drain and before its original expiry", () => {
  const now = Date.parse("2026-01-05T10:00:00Z");
  const fragment = "#" + new URLSearchParams({ workspace_checkout: "a".repeat(43),
    customer_id: "ctm_0123456789abcdefghijklmnop", expires_at: new Date(now + 10_000).toISOString() }).toString();
  expect(canContinueLegacyWorkspaceCheckout(false, "", fragment, now)).toBe(false);
  expect(canContinueLegacyWorkspaceCheckout(true, "", fragment, now)).toBe(true);
  expect(canContinueLegacyWorkspaceCheckout(true, "", fragment, now + 10_000)).toBe(false);
  expect(canContinueLegacyWorkspaceCheckout(true, "?_ptxn=txn_fixture", fragment, now)).toBe(false);
  expect(canContinueLegacyWorkspaceCheckout(true, "", "#workspace_checkout=retired", now)).toBe(false);
});
test("fixed transaction entry preserves only a valid workspace return context", () => {
  const id = "txn_0123456789abcdefghijklmnop";
  const search = `?_ptxn=${id}`;
  const reference = "f".repeat(64);
  const fragment = `#return_workspace=qa-fixture&workspace_checkout_ref=${reference}`;
  expect(readFixedCheckoutEntry(search, fragment)).toEqual({
    kind: "transaction", transactionId: id, returnContext: { slug: "qa-fixture", reference },
  });
  expect(readFixedCheckoutEntry("", fragment)).toEqual({ kind: "invalid" });
  expect(readFixedCheckoutEntry(search, "#return_workspace=qa-fixture")).toEqual({ kind: "invalid" });
  expect(readFixedCheckoutEntry(search, fragment + "&return_workspace=other")).toEqual({ kind: "invalid" });
  expect(readFixedCheckoutEntry(search, "#contact")).toEqual({ kind: "transaction", transactionId: id, returnContext: undefined });
});


test("只有从价格页直购托管版时才跳转到对应语言的认领指引", () => {
  const origin = "https://marketing.example.test";
  expect(checkoutOverlaySettings("public", "team_usd_monthly", origin, "en-US")).toEqual({
    displayMode: "overlay", successUrl: origin + "/pricing/claim/",
  });
  expect(checkoutOverlaySettings("public", "business_cny_annual_once", origin, "zh-Hans")).toEqual({
    displayMode: "overlay", successUrl: origin + "/zh/pricing/claim/",
  });
  expect(checkoutOverlaySettings("public", "pc_license_eur", origin, "en")).toEqual({ displayMode: "overlay" });
  expect(checkoutOverlaySettings("workspace", "team_usd_monthly", origin, "en")).toEqual({ displayMode: "overlay", allowLogout: false });
  const login = new URL(directPurchaseClaimLoginUrl("https://app.example.test/auth/login"));
  expect(login.pathname).toBe("/auth/login");
  expect([...login.searchParams]).toEqual([["returnTo", "/billing/claim"]]);
});
describe("区域可售方案和结账元数据", () => {
  const codes = (region: Parameters<typeof checkoutOffers>[0]) => checkoutOffers(region).map((offer) => offer.planCode);

  test("欧盟只展示欧元私有云方案", () => {
    expect(codes("eu")).toEqual(["pc_license_eur", "pc_support_eur_annual", "onboarding_eur", "consulting_10h_eur"]);
  });

  test("中国的支持服务和托管方案只提供年度一次性付款", () => {
    expect(codes("cn")).toEqual([
      "pc_license_cny", "pc_support_cny_once", "onboarding_cny", "consulting_10h_cny",
      "team_cny_annual_once", "business_cny_annual_once",
    ]);
  });

  test("美国和其他地区均提供美元方案；托管版从三席起购", () => {
    expect(codes("intl")).toEqual(codes("us"));
    expect(codes("us")).toContain("pc_support_usd_annual");
    expect(checkoutOffers("us")).toContainEqual({ label: "Team (monthly)", planCode: "team_usd_monthly", quantity: 3 });
    expect(checkoutOffers("us")).toContainEqual({ label: "Business (annual)", planCode: "business_usd_annual", quantity: 3 });
  });

  test("使用当前法律版本和 webhook 约定的字段名", () => {
    expect(checkoutCustomData("cn", "pc_license_cny")).toEqual({
      terms_version: legalVersions.terms.version,
      privacy_version: legalVersions.privacy.version,
      refunds_version: legalVersions.refunds.version,
      region: "cn",
      plan_code: "pc_license_cny",
    });
  });
});


test("付款完成提示按页面语言说明开通状态，且不诱导重复付款", () => {
  expect(paymentCompleteMessage("en")).toBe(
    "Payment complete. Activation is in progress and usually completes soon. Return to workspace settings to check activation. If it still has not activated after some time, contact support. Do not pay again.",
  );
  expect(paymentCompleteMessage("zh-Hans")).toBe(
    "付款已完成，正在开通，通常很快完成。请回工作区设置查看开通状态。过一段时间仍未开通，请联系支持。不要重复付款。",
  );
});

test("completed workspace checkout offers a fixed application return with a candidate ID, never its token", async () => {
  const { workspaceCheckoutReturnUrl } = await import("../src/checkout");
  const transaction = "txn_" + "a".repeat(26);
  const reference = "b".repeat(64);
  const result = new URL(workspaceCheckoutReturnUrl("qa-checkout", reference, transaction)!);
  expect(result.origin).toBe("https://l.maplayer.top");
  expect(result.pathname).toBe("/w/qa-checkout/billing");
  expect(result.search).toBe("");
  expect([...new URLSearchParams(result.hash.slice(1))]).toEqual([
    ["checkout_transaction", transaction], ["checkout_reference", reference],
  ]);
  expect(workspaceCheckoutReturnUrl("//example.org", reference, transaction)).toBeUndefined();
  expect(workspaceCheckoutReturnUrl("qa-checkout", reference, "anything")).toBeUndefined();
});
