import { expect, test, type Page } from "@playwright/test";

test.skip(process.env.ITEM === "all-including-write", "营销站本地构建测试，需专用服务");

const base = process.env.GATE_MARKETING_URL ?? "http://127.0.0.1:18881";
const transactionId = "txn_" + "a".repeat(26);
const reference = "b".repeat(64);
const lookup = "https://l.maplayer.top/api/public/paddle-checkout-link-status";

function paymentLink(path: string) {
  const url = new URL(path, base);
  url.searchParams.set("_ptxn", transactionId);
  url.hash = new URLSearchParams({ workspace_checkout_ref: reference, return_workspace: "qa-checkout" }).toString();
  return url.href;
}

async function stubPaddle(page: Page, replaced: boolean) {
  const state = { requests: 0, replaced, lookups: 0 };
  await page.route(lookup, async (route) => {
    const cors = { "access-control-allow-origin": new URL(base).origin,
      "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    expect(route.request().postDataJSON()).toEqual({ slug: "qa-checkout", reference, transactionId });
    state.lookups += 1;
    return route.fulfill({ json: { replaced: state.replaced }, headers: cors });
  });
  await page.route("https://cdn.paddle.com/paddle/v2/paddle.js", (route) => {
    state.requests += 1;
    // Paddle initializes an implicit transaction from _ptxn on its approved payment-link URL.
    // Also exercise an explicit retry to prove the application passes the same transaction value.
    return route.fulfill({ contentType: "application/javascript", body: `
      let settings;
      const apply = (value, source) => {
        document.documentElement.dataset.paddleFixtureTransaction = value;
        document.documentElement.dataset.paddleFixtureLocale = settings.locale;
        document.documentElement.dataset.paddleFixtureSource = source;
      };
      window.Paddle = {
        Environment: { set() {} },
        Initialize(options) {
          if (location.hash.includes("workspace_checkout_ref")) throw new Error("checkout capability must not reach Paddle.js");
          settings = options.checkout.settings;
          apply(new URL(location.href).searchParams.get("_ptxn"), "initialize");
          options.eventCallback({ name: "checkout.error" });
        },
        Checkout: { open(options) { apply(options.transactionId, "open"); } }
      };
    ` });
  });
  return state;
}

for (const entry of [
  { path: "/pricing/", locale: "en", title: "Paddle payment", button: "Open payment page",
    error: "Could not open the payment page.", replaced: "This order has been replaced." },
  { path: "/zh/pricing/", locale: "zh", title: "Paddle 付款", button: "打开付款页面",
    error: "无法打开付款页面", replaced: "这笔订单已更换，请回到产品里打开最新的付款页" },
]) {
  test(`${entry.locale}: real built payment entry passes the same synthetic transaction to Paddle`, async ({ page }) => {
    const state = await stubPaddle(page, false);
    await page.goto(paymentLink(entry.path));
    const panel = page.locator("[data-paddle-payment-link]");
    await expect(panel.getByRole("heading", { name: entry.title })).toBeVisible();
    const open = panel.getByRole("button", { name: entry.button });
    await expect(page).toHaveURL(new RegExp("_ptxn=" + transactionId + "$"));
    await expect(open).toBeDisabled();
    await panel.getByRole("checkbox").check();
    await open.click();
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-paddle-fixture-transaction", transactionId);
    await expect(html).toHaveAttribute("data-paddle-fixture-locale", entry.locale === "zh" ? "zh-Hans" : "en");
    await expect(html).toHaveAttribute("data-paddle-fixture-source", "initialize");
    await expect(panel.getByRole("status")).toContainText(entry.error);
    await open.click();
    await expect(html).toHaveAttribute("data-paddle-fixture-source", "open");
    await expect(html).toHaveAttribute("data-paddle-fixture-transaction", transactionId);
    expect(state.requests).toBe(1);
  });

  test(`${entry.locale}: an independently confirmed replacement does not load Paddle`, async ({ page }) => {
    const state = await stubPaddle(page, true);
    await page.goto(paymentLink(entry.path));
    const panel = page.locator("[data-paddle-payment-link]");
    await panel.getByRole("checkbox").check();
    const open = panel.getByRole("button", { name: entry.button });
    await open.click();
    await expect(panel.getByRole("status")).toContainText(entry.replaced);
    await expect(open).toBeDisabled();
    expect(state.requests).toBe(0);
  });
}

test("ordinary Chinese pricing does not expose public checkout", async ({ page }) => {
  const state = await stubPaddle(page, false);
  await page.goto(new URL("/zh/pricing/?sandbox_checkout=1", base).href);
  await expect(page.getByRole("heading", { name: "托管版" })).toBeVisible();
  await expect(page.locator("[data-paddle-payment-link]")).toBeHidden();
  await expect(page.locator("[data-paddle-token]")).toHaveCount(0);
  expect(state.requests).toBe(0);
});

test("already-open checkout confirms a later replacement; manually refreshed scrubbed link does not guess", async ({ page }) => {
  const state = await stubPaddle(page, false);
  await page.goto(paymentLink("/zh/pricing/"));
  const panel = page.locator("[data-paddle-payment-link]");
  const open = panel.getByRole("button", { name: "打开付款页面" });
  await panel.getByRole("checkbox").check();
  await open.click();
  await expect(panel.getByRole("status")).toContainText("无法打开付款页面");
  await expect.poll(() => state.lookups).toBe(2);
  state.replaced = true;
  await open.click();
  await expect(panel.getByRole("status")).toContainText("这笔订单已更换");
  expect(state.requests).toBe(1);
  const previousLookups = state.lookups;
  await page.reload();
  await panel.getByRole("checkbox").check();
  await open.click();
  await expect(panel.getByRole("status")).toContainText("无法打开付款页面");
  expect(state.lookups).toBe(previousLookups);
});
