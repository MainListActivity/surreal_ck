import { settingsEn } from "./settings.en";
import { messageScope, type Locale } from "./locale";
import { settingsZh, type SettingsMessages } from "./settings.zh";

export const settingsCatalog = messageScope(settingsZh, settingsEn);

export type SettingsIssue = { key: keyof SettingsMessages["errors"]; detail?: string };

export function settingsIssueText({ key, detail }: SettingsIssue, language: Locale, messages: SettingsMessages): string {
  return language === "zh" ? detail ?? messages.errors[key] : messages.errors[key];
}

export function settingsRoleLabel(role: string | undefined, messages: SettingsMessages): string {
  if (role === "admin" || role === "participant" || role === "employee") return messages.roles[role];
  return role || messages.roles.unknown;
}

export function settingsStageLabel(stage: string, messages: SettingsMessages): string {
  return stage === "incomplete" || stage === "activated" || stage === "failed"
    ? messages.workspace.stages[stage]
    : messages.workspace.stages.unknown;
}

// Enable only after the IdP tenant exposes verification resend in live mode.
export const checkoutEmailVerificationLive = false;

// The test-kit pilot exposes the IdP form only. Delivery remains subject to IdP policy.
export function checkoutVerificationPilot(email?: string): boolean {
  return !checkoutEmailVerificationLive && /^qa-[a-z0-9-]{1,40}@qa[.]maplayer[.]top$/u.test(email ?? "");
}

export type CheckoutIssue =
  | { kind: "unverified" | "missing" | "unavailable" }
  | { kind: "other"; message: string };

export function settingsCheckoutError(status: number, body: unknown): CheckoutIssue {
  const error = body && typeof body === "object" && "error" in body ? body.error : null;
  if (!error || typeof error !== "object") return { kind: "unavailable" };
  if (status === 403 && "code" in error && error.code === "paddle-checkout-email-unverified") {
    const details = "details" in error ? error.details : null;
    return details && typeof details === "object" && "reason" in details && details.reason === "email_verified_claim_missing"
      ? { kind: "missing" }
      : { kind: "unverified" };
  }
  return "message" in error && typeof error.message === "string"
    ? { kind: "other", message: error.message }
    : { kind: "unavailable" };
}

export function checkoutNotice(issue: CheckoutIssue, { workspace }: SettingsMessages, live = checkoutEmailVerificationLive) {
  switch (issue.kind) {
    case "unverified":
      return live
        ? { message: workspace.checkoutEmailUnverified, action: workspace.checkoutEmailAction }
        : { message: workspace.checkoutEmailClosed };
    case "missing": return { message: workspace.checkoutEmailClaimMissing };
    case "other": return { message: issue.message };
    case "unavailable": return { message: workspace.checkoutUnavailable };
  }
}
