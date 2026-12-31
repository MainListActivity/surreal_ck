import { shellEn } from "./shell.en";
import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope } from "./locale";
import { shellZh } from "./shell.zh";

export const shellCatalog = messageScope(shellZh, shellEn);
export const claimsPortalShellCatalog = messageScope(shellZh, shellEn, claimsPortalLocale);

export { signInErrorText } from "./auth-shell";
