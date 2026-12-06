export const MINUTES_DECISIONS = ["decided", "pending"] as const;
export const MINUTES_RESPONSES = ["answered", "partial", "unanswered"] as const;
export const MINUTES_CHECKS = ["name", "wording", "amount", "date", "speaker", "other"] as const;

export type MinutesDecision = typeof MINUTES_DECISIONS[number];
export type MinutesResponse = typeof MINUTES_RESPONSES[number];
export type MinutesCheckKind = typeof MINUTES_CHECKS[number];
export type MinutesFailureCode = "empty" | "tooLong" | "modelUnavailable" | "modelEmpty" | "modelInvalid" | "failed";

export type TranscriptStreamErrorCode = "speakerMissing" | "unavailable";
