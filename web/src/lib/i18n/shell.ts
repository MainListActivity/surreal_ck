import { shellEn } from "./shell.en";
import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope, type Locale } from "./locale";
import { shellZh, type ShellMessages } from "./shell.zh";

export const shellCatalog = messageScope(shellZh, shellEn);
export const claimsPortalShellCatalog = messageScope(shellZh, shellEn, claimsPortalLocale);

export function signInErrorText(detail: string, language: Locale, copy: ShellMessages, temporary = false): string {
  if (detail === "activation_account_mismatch") return copy.activationMismatch;
  if (temporary) return copy.loginTemporarilyUnavailable;
  // This fixed legacy message is safe; never render arbitrary upstream HTML, descriptions, or request details.
  return language === "zh" && detail === shellZh.loginAuthorizationExpired ? copy.loginAuthorizationExpired : copy.loginError;
}
