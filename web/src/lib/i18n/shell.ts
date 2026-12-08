import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope, type Locale } from "./locale";
import { shellZh, type ShellMessages } from "./shell.zh";

const loadShellEn = () => import("./shell.en").then(({ shellEn }) => shellEn);
export const shellCatalog = messageScope(shellZh, loadShellEn);
export const claimsPortalShellCatalog = messageScope(shellZh, loadShellEn, claimsPortalLocale);

export function signInErrorText(detail: string, language: Locale, copy: ShellMessages): string {
  return language === "zh" ? detail : copy.loginError;
}
