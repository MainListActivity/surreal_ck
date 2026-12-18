import type { QuotaApiCount } from "@surreal-ck/shared/native-quota";
import { currentLocale, localeTag } from "../i18n/locale";
import { quotaNotice } from "../i18n/quota-notice";
import { QuotaApiError } from "./client";

export function formatQuotaCount(value: QuotaApiCount | null, language = currentLocale.current): string {
  if (value === null) return quotaNotice[language].unknownCount;
  const number = typeof value === "string" ? Number(value) : value;
  if (Number.isSafeInteger(number)) {
    return new Intl.NumberFormat(localeTag(language)).format(number);
  }
  return String(value);
}

export function formatQuotaDate(value: string | null, language = currentLocale.current): string {
  if (!value) return quotaNotice[language].unobserved;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return quotaNotice[language].invalidDate;
  return new Intl.DateTimeFormat(localeTag(language), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function quotaApiErrorMessage(error: unknown, language = currentLocale.current): string {
  const copy = quotaNotice[language];
  if (!(error instanceof QuotaApiError)) {
    return language === "en" ? copy.genericError : error instanceof Error ? error.message : String(error);
  }
  if (error.status === 429) return copy.rateLimit;
  if (error.status === 404) return copy.notFound;
  if (error.status === 403) return copy.forbidden;
  if (error.code.includes("preflight")) {
    return copy.preflight;
  }
  return (language === "zh" && error.message) || copy.genericError;
}
