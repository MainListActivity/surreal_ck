// Public sign-in uses only authentication copy, not the post-login workspace catalog.
import { authShellEn } from "./auth-shell.en";
import { messageScope, type Locale } from "./locale";
import { authShellZh, type AuthShellMessages } from "./auth-shell.zh";

export const authShellCatalog = messageScope(authShellZh, authShellEn);

export function signInErrorText(detail: string, language: Locale, copy: AuthShellMessages, temporary = false): string {
  if (detail === "activation_account_mismatch") return copy.activationMismatch;
  if (temporary) return copy.loginTemporarilyUnavailable;
  // This fixed legacy message is safe; never render arbitrary upstream HTML, descriptions, or request details.
  return language === "zh" && detail === authShellZh.loginAuthorizationExpired ? copy.loginAuthorizationExpired : copy.loginError;
}
