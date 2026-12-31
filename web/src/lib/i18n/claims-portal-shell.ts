// The public claims document only uses its outage notice and feedback copy.
// Keep this graph separate from workspace and authentication UI.
import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope } from "./locale";
import { serviceUnavailableCopy } from "./service-unavailable";
import { supportEn } from "./support.en";
import { supportZh } from "./support.zh";

export const claimsPortalShellCatalog = messageScope(
  { serviceUnavailable: serviceUnavailableCopy.zh, support: supportZh },
  { serviceUnavailable: serviceUnavailableCopy.en, support: supportEn },
  claimsPortalLocale,
);
