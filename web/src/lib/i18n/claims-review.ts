import { claimsReviewEn } from "./claims-review.en";
import { messageScope } from "./locale";
import { claimsReviewZh, type ClaimsReviewMessages } from "./claims-review.zh";

export const claimsReviewCatalog = messageScope<ClaimsReviewMessages>(claimsReviewZh, claimsReviewEn);
