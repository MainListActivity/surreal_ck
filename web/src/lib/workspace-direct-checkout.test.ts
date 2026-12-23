import { expect, test } from "bun:test";
import { checkoutEntry, verifiedCheckoutLink, workspaceCheckoutPath } from "./workspace-direct-checkout";
import { checkoutNotice, settingsCheckoutError } from "./i18n/settings";
import { settingsEn } from "./i18n/settings.en";
import { settingsZh } from "./i18n/settings.zh";

test("only workspace admins can start checkout after cancellation or a trial; dunning uses the payment method, paid never opens a new checkout", () => {
  const entry = (subscriptionStatus: string | null, hasPaidAccess = false, canManage = true) =>
    checkoutEntry({ subscriptionStatus, hasPaidAccess, canManage });
  expect(entry("canceled")).toBe("checkout");
  expect(entry("canceled", true)).toBe("none");
  expect(entry(null)).toBe("checkout");
  expect(entry(null, false, false)).toBe("contact-admin");
  expect(entry("past_due")).toBe("payment-method");
  expect(entry("past_due", true, false)).toBe("contact-admin");
  for (const status of ["active", "trialing", "paused", "unverified"]) expect(entry(status)).toBe("none");
  expect(workspaceCheckoutPath("qa-current")).toBe("/w/qa-current/admin#workspace-checkout");
});

test("only accept fixed Paddle transaction URLs bound to the current workspace, never a legacy link or another site", () => {
  const id = "txn_0123456789abcdefghijklmnop";
  const checkoutUrl = `https://www.maplayer.top/zh/pricing/?_ptxn=${id}#workspace_checkout_ref=${"f".repeat(64)}&return_workspace=qa-current`;
  const payload = { checkoutUrl, transactionId: id };
  expect(verifiedCheckoutLink(payload, "qa-current", "https://www.maplayer.top")).toBe(checkoutUrl);
  expect(verifiedCheckoutLink(payload, "qa-current")).toBeUndefined();
  expect(verifiedCheckoutLink(payload, "qa-other", "https://www.maplayer.top")).toBeUndefined();
  expect(verifiedCheckoutLink({ ...payload, checkoutUrl: checkoutUrl.replace("www.maplayer.top", "other.example") }, "qa-current", "https://www.maplayer.top")).toBeUndefined();
  expect(verifiedCheckoutLink({ ...payload, checkoutUrl: checkoutUrl + "&workspace_checkout=old" }, "qa-current", "https://www.maplayer.top")).toBeUndefined();
});
test("checking and other-admin notices are localized and preserve the instruction not to pay again", () => {
  const issue = (code: string) => settingsCheckoutError(409, { error: { code } });
  expect(checkoutNotice(issue("paddle-checkout-other-admin"), settingsZh)?.message).toContain("另一位管理员");
  expect(checkoutNotice(issue("paddle-checkout-verification-pending"), settingsEn)?.message).toContain("Do not pay again");
  expect(checkoutNotice(issue("paddle-checkout-already-paid"), settingsZh)?.message).toContain("不要重复付款");
});
