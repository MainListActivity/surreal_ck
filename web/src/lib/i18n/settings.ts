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

export type CheckoutIssue =
  | { kind: "unverified" | "missing" | "unavailable" | "checking" | "other-admin" | "paid" | "price-unavailable" }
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
  switch ("code" in error ? error.code : null) {
    case "paddle-checkout-verification-pending": return { kind: "checking" };
    case "paddle-checkout-other-admin": return { kind: "other-admin" };
    case "paddle-checkout-already-paid": return { kind: "paid" };
    case "paddle-checkout-price-unavailable": return { kind: "price-unavailable" };
  }
  return "message" in error && typeof error.message === "string"
    ? { kind: "other", message: error.message }
    : { kind: "unavailable" };
}

export function checkoutNotice(issue: CheckoutIssue, { workspace }: SettingsMessages, hasVerificationPage = false) {
  switch (issue.kind) {
    case "unverified":
      return hasVerificationPage
        ? { message: workspace.checkoutEmailUnverified, action: workspace.checkoutEmailAction }
        : { message: workspace.checkoutEmailClosed };
    case "missing": return { message: workspace.checkoutEmailClaimMissing };
    case "other": return { message: issue.message };
    case "unavailable": return { message: workspace.checkoutUnavailable };
    case "checking": return { message: workspace.checkoutChecking };
    case "other-admin": return { message: workspace.checkoutOtherAdmin };
    case "paid": return { message: workspace.checkoutPaid };
    case "price-unavailable": return { message: workspace.checkoutPriceUnavailable };
  }
}
