import { derived } from "svelte/store";
import { claimsPortalLocale } from "./claims-portal-locale";
import { claimsPortalCaseZh } from "./claims-portal-case.zh";
import { claimsPortalCaseEn } from "./claims-portal-case.en";

export const claimsPortalCaseCatalog = derived(claimsPortalLocale, (language) => ({
  language, messages: language === "en" ? claimsPortalCaseEn : claimsPortalCaseZh,
}));
