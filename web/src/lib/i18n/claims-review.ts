import { messageScope } from "./locale";
import { claimsReviewZh } from "./claims-review.zh";

export const claimsReviewCatalog = messageScope(
  claimsReviewZh,
  () => import("./claims-review.en").then(({ claimsReviewEn }) => claimsReviewEn),
);
