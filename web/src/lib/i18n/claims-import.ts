import { messageScope } from "./locale";
import { claimsImportZh, type ClaimsImportMessages } from "./claims-import.zh";

export const claimsImportCatalog = messageScope<ClaimsImportMessages>(
  claimsImportZh,
  () => import("./claims-import.en").then(({ claimsImportEn }) => claimsImportEn),
);
