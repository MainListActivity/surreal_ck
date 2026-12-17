import { shellEn } from "./shell.en";
import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope, type Locale } from "./locale";
import { shellZh, type ShellMessages } from "./shell.zh";

export const shellCatalog = messageScope(shellZh, shellEn);
export const claimsPortalShellCatalog = messageScope(shellZh, shellEn, claimsPortalLocale);

export function signInErrorText(detail: string, language: Locale, copy: ShellMessages): string {
  return language === "zh" ? detail : copy.loginError;
}
