import { shellEn } from "./shell.en";
import { messageScope } from "./locale";
import { shellZh } from "./shell.zh";

export const shellCatalog = messageScope(shellZh, shellEn);
export { claimsPortalShellCatalog } from "./claims-portal-shell";

export { signInErrorText } from "./auth-shell";
