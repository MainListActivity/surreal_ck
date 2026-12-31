// The public claims document only uses its outage notice and feedback copy.
// Keep this graph separate from workspace and authentication UI.
import { claimsPortalLocale } from "./claims-portal-locale";
import { messageScope } from "./locale";
import { serviceUnavailableEn } from "./service-unavailable.en";
import { serviceUnavailableZh } from "./service-unavailable.zh";
import { supportEn } from "./support.en";
import { supportZh } from "./support.zh";

export const claimsPortalShellCatalog = messageScope(
  { serviceUnavailable: serviceUnavailableZh, support: supportZh },
  { serviceUnavailable: serviceUnavailableEn, support: supportEn },
  claimsPortalLocale,
);
