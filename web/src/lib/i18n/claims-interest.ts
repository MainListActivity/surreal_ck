import { messageScope } from "./locale";
import { claimsInterestZh } from "./claims-interest.zh";

export const claimsInterestCatalog = messageScope(
  claimsInterestZh,
  () => import("./claims-interest.en").then(({ claimsInterestEn }) => claimsInterestEn),
);
