import type { RecalculateFailure } from "../claims-interest";

export const claimsInterestErrorsEn: Record<RecalculateFailure["error"]["code"], string> = {
  "missing-interest-start": "Enter the interest start date.",
  "missing-interest-end": "Enter the interest end date or record the court acceptance date.",
  "invalid-interest-start": "Enter a valid interest start date.",
  "invalid-interest-end": "Enter a valid interest end date.",
  "interest-end-not-after-start": "The end date must be after the start date.",
  "invalid-principal": "Enter a valid principal amount.",
  "empty-rate-segments": "Enter at least one rate segment.",
  "invalid-rate-segment": "Check the dates and annual rate for each rate segment.",
  "rate-segments-not-contiguous": "Rate segments must be contiguous without gaps or overlaps.",
  "rate-segments-window-mismatch": "The rate segments must cover the interest period.",
  "unsupported-interest-method": "The selected interest method is unsupported.",
  "invalid-penalty": "Enter a valid penalty amount.",
  "submission-not-found": "The creditor filing is no longer available.",
  "no-positive-claim-items": "At least one claim item must have a positive principal amount.",
  "amount-out-of-range": "The recalculated amount exceeds the supported range.",
};
