import { extractNativeQuotaError } from "@surreal-ck/shared/native-quota";
import { OidcExpiredError } from "../api";
import { errorsZh, type ErrorMessages } from "./errors.zh";
import { messageScope, type Locale } from "./locale";

export const errorCatalog = messageScope(
  errorsZh,
  () => import("./errors.en").then(({ errorsEn }) => errorsEn),
);

export type ErrorOperation = keyof ErrorMessages["fallbacks"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function message(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function localizedError(
  error: unknown,
  operation: ErrorOperation,
  { language, messages }: { language: Locale; messages: ErrorMessages },
): string {
  const root = asRecord(error);
  const body = asRecord(root?.error);
  const fallback = messages.fallbacks[operation];
  if (language === "zh") return message(body?.message) ?? message(root?.message) ?? fallback;

  const code = error instanceof OidcExpiredError
    ? "oidc-expired"
    : body?.code ?? root?.code ?? extractNativeQuotaError(error)?.code;
  if (typeof code === "string" && Object.hasOwn(messages.codes, code)) {
    return messages.codes[code as keyof ErrorMessages["codes"]];
  }
  return fallback;
}
