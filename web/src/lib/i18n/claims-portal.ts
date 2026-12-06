import { derived } from "svelte/store";
import { claimsPortalLocale } from "./claims-portal-locale";
import { claimsPortalZh } from "./claims-portal.zh";
import { claimsPortalEn } from "./claims-portal.en";

export const claimsPortalCatalog = derived(claimsPortalLocale, (language) => ({
  language, messages: language === "en" ? claimsPortalEn : claimsPortalZh,
}));
