import type { ClaimPortalTokenStatus } from "@surreal-ck/shared/claims-portal";
import { claimsPortalEn } from "./claims-portal.en";
import { claimsPortalErrorsEn } from "./claims-portal-errors.en";
import { claimsPortalZh } from "./claims-portal.zh";
import { errorsEn } from "./errors.en";
import { errorsZh } from "./errors.zh";
import type { Locale } from "./locale";

export type ClaimsPortalHttpError = { status: number; code?: string; message?: string };
type InactiveStatus = Extract<ClaimPortalTokenStatus, { message: string }>;

export function inactiveLinkText(language: Locale, status: InactiveStatus): string {
  if (status.tokenStatus === "paused") return (language === "zh" ? claimsPortalZh : claimsPortalEn).linkPaused;
  if (language === "zh") return status.message;
  if (status.tokenStatus === "transferred") return claimsPortalEn.linkTransferred;
  return status.tokenStatus === "revoked" ? claimsPortalEn.linkRevoked : claimsPortalEn.linkInvalid;
}

export function claimsPortalErrorText(language: Locale, { code, status, message }: ClaimsPortalHttpError): string {
  const english = language === "en";
  if (code === "workbook-write-archived") return (english ? claimsPortalEn : claimsPortalZh).workbookWriteArchived;
  if (code === "workbook-write-unconfirmed") return (english ? claimsPortalEn : claimsPortalZh).workbookWriteUnconfirmed;
  if (status === 429) return (english ? errorsEn : errorsZh).codes["public-rate-limited"];
  if (!english && message && /\p{Script=Han}/u.test(message)) return message;
  if (english && code) {
    if (code === "claims-token-revoked") return claimsPortalEn.linkRevoked;
    if (code === "claims-token-transferred") return claimsPortalEn.linkTransferred;
    if (Object.hasOwn(claimsPortalErrorsEn, code)) return claimsPortalErrorsEn[code];
  }
  const copy = english ? claimsPortalEn : claimsPortalZh;
  return copy.requestFailedPrefix + status + copy.requestFailedSuffix;
}
