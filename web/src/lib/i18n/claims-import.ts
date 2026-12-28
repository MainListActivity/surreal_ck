import { claimsImportEn } from "./claims-import.en";
import { messageScope, type Locale } from "./locale";
import { claimsImportZh, type ClaimsImportMessages } from "./claims-import.zh";

export const claimsImportCatalog = messageScope<ClaimsImportMessages>(claimsImportZh, claimsImportEn);

// Import receipts may have been created in another language. Relocalize only the known type error.
export function creditorSubjectTypeIssue(reason: string, language: Locale): string | null {
  if (reason !== claimsImportZh.invalidSubjectType && reason !== claimsImportEn.invalidSubjectType) return null;
  return (language === "zh" ? claimsImportZh : claimsImportEn).invalidSubjectType;
}
