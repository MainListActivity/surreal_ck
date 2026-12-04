import { messageScope, type Locale } from "./locale";
import { shellZh, type ShellMessages } from "./shell.zh";

export const shellCatalog = messageScope(
  shellZh,
  () => import("./shell.en").then(({ shellEn }) => shellEn),
);

export function signInErrorText(detail: string, language: Locale, copy: ShellMessages): string {
  return language === "zh" ? detail : copy.loginError;
}
