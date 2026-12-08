import { writable } from "svelte/store";
import type { Locale } from "./locale";
export { resolvePublicLocale as resolveClaimsPortalLocale } from "./public-locale";

export const claimsPortalLocale = writable<Locale>("zh");
