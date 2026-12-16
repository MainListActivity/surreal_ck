import { expect, test } from "bun:test";
import { checkoutReauthenticationPath, emailVerificationResendUrl } from "./email-verification";

const issuer = "https://o.example.test/t/ck";

test("checkout reauthentication returns only to the same workspace and never accepts an external return address", () => {
  expect(checkoutReauthenticationPath("qa-current", "qa-current")).toBe("/w/qa-current/admin");
  expect(checkoutReauthenticationPath("qa-current", "qa-other")).toBeUndefined();
  expect(checkoutReauthenticationPath("qa-other", "qa-current")).toBeUndefined();
  expect(checkoutReauthenticationPath("qa-current", null)).toBeUndefined();
  for (const invalid of ["https://external.example/w/qa-current/admin", "//external.example/w/qa-current/admin",
    "https://l.maplayer.top.example/w/qa-current/admin", "https://l.maplayer.top/w/qa-current/admin",
    "/w/qa-other/admin", "qa-current/../qa-other", "qa-current%2f..%2fqa-other",
    "qa-current?returnTo=//external.example", "qa-current#external", "qa-current\\..\\qa-other"]) {
    expect(checkoutReauthenticationPath("qa-current", invalid)).toBeUndefined();
    expect(checkoutReauthenticationPath(invalid, invalid)).toBeUndefined();
  }
});

test("the email resend uses a known IdP path, without a user-controlled return or fragment", () => {
  expect(emailVerificationResendUrl(issuer, "zh-CN")).toBe("https://auth.example.test/email/verification/resend/ck?ui_locales=zh-CN");
  for (const invalid of [undefined, "http://o.example.test/t/ck", "https://user@o.example.test/t/ck",
    "https://o.example.test:8000/t/ck", "https://o.example.test/t/%2fexternal", "https://unrelated.example.test/t/ck"]) {
    expect(emailVerificationResendUrl(invalid, "en")).toBeUndefined();
  }
});
