import { expect, test } from "bun:test";
import { get } from "svelte/store";
import { claimsPortalShellCatalog } from "./claims-portal-shell";
import { claimsPortalLocale } from "./claims-portal-locale";
import { authShellCatalog, signInErrorText } from "./auth-shell";
import { authShellEn } from "./auth-shell.en";
import { authShellZh } from "./auth-shell.zh";
import { currentLocale, setPageLocale } from "./locale";
import { shellCatalog } from "./shell";
import { shellEn } from "./shell.en";
import { shellZh } from "./shell.zh";

test("公共认证与工作区完整词典共用同一套中英文认证文案", () => {
  expect(Object.keys(authShellEn).sort()).toEqual(Object.keys(authShellZh).sort());
  for (const [key, text] of Object.entries(authShellZh)) {
    expect(shellZh[key as keyof typeof authShellZh]).toBe(text);
  }
  for (const [key, text] of Object.entries(authShellEn)) {
    expect(shellEn[key as keyof typeof authShellEn]).toBe(text);
  }
  for (const catalog of [authShellZh, authShellEn]) {
    for (const workspaceOnly of ["console", "pages", "support", "quotaNotifications", "meetingNotes"]) {
      expect(workspaceOnly in catalog).toBe(false);
    }
  }
});

test("认证与完整工作区词典继续随同一个语言偏好切换，错误仅显示固定文案", () => {
  const saved = currentLocale.current;
  try {
    for (const language of ["zh", "en"] as const) {
      setPageLocale(language);
      const auth = get(authShellCatalog);
      const workspace = get(shellCatalog);
      expect(auth.language).toBe(language);
      expect(workspace.language).toBe(language);
      expect(auth.messages.brand).toBe(workspace.messages.brand);
      expect(auth.messages.callbackEntering).toBe(workspace.messages.callbackEntering);
      expect(auth.messages.currentSignedInAccount).toBe(workspace.messages.currentSignedInAccount);
      expect(signInErrorText("activation_account_mismatch", language, auth.messages)).toBe(auth.messages.activationMismatch);
      expect(signInErrorText("synthetic-private-detail", language, auth.messages)).toBe(auth.messages.loginError);
      expect(signInErrorText("synthetic-private-detail", language, auth.messages, true)).toBe(auth.messages.loginTemporarilyUnavailable);
    }
  } finally {
    setPageLocale(saved);
  }
});


test("公开申报词典只同步需要的告警与客服，不引入认证或完整工作区文案", () => {
  const saved = get(claimsPortalLocale);
  const authLanguage = currentLocale.current;
  try {
    for (const language of ["zh", "en"] as const) {
      claimsPortalLocale.set(language);
      const current = get(claimsPortalShellCatalog);
      const full = language === "zh" ? shellZh : shellEn;
      expect(current.language).toBe(language);
      expect(Object.keys(current.messages).sort()).toEqual(["serviceUnavailable", "support"]);
      expect(current.messages.serviceUnavailable).toBe(full.serviceUnavailable);
      expect(current.messages.support).toBe(full.support);
      expect(currentLocale.current).toBe(authLanguage);
    }
  } finally {
    claimsPortalLocale.set(saved);
  }
});
