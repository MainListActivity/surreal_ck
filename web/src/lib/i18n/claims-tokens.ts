import { messageScope } from "./locale";
import { claimsTokensZh } from "./claims-tokens.zh";

export const claimsTokensCatalog = messageScope(
  claimsTokensZh,
  () => import("./claims-tokens.en").then(({ claimsTokensEn }) => claimsTokensEn),
);
