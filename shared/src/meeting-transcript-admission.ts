/** Fixed close frames; do not expose provider, billing record or account details on the wire. */
export const TRANSCRIPT_ADMISSION_CLOSE = 4409;

export const transcriptAdmissionReasons = [
  "monthly-limit", "trial-ended", "occupied", "service-error", "not-entitled",
] as const;

export type TranscriptAdmissionReason = typeof transcriptAdmissionReasons[number];
const prefix = "meeting-transcript-";

export const transcriptAdmissionCloseReason = (reason: TranscriptAdmissionReason) => prefix + reason;

export function parseTranscriptAdmissionReason(reason: string | undefined): TranscriptAdmissionReason | undefined {
  return transcriptAdmissionReasons.find(item => transcriptAdmissionCloseReason(item) === reason);
}
