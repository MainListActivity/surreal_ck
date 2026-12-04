import type { VoterStanding } from "@surreal-ck/shared/roster-meeting-voting";
import type { Article64Evaluation, ReorganizationGroupedEvaluation, ResolutionThresholdKind } from "@surreal-ck/shared/roster-polls";
import { RosterRequestError, rosterCheckLabel, rosterErrorText } from "../meeting/roster";
import { messageScope, type Locale } from "./locale";
import { meetingZh, type MeetingMessages } from "./meeting.zh";

export const meetingCatalog = messageScope(
  meetingZh,
  () => import("./meeting.en").then(({ meetingEn }) => meetingEn),
);

type Feedback = MeetingMessages["feedback"];

export function meetingFeedback<Key extends string>(
  message: string,
  source: Record<Key, string>,
  messages: Record<Key, string>,
  fallback = message,
): string {
  const key = (Object.keys(source) as Key[]).find(key => source[key] === message);
  return key === undefined ? fallback : messages[key];
}

export function transcriptFeedback(message: string, feedback: Feedback): string {
  if (feedback === meetingZh.feedback) return message;
  if (message.startsWith(meetingZh.feedback.transcript.unavailable)) return feedback.transcript.unavailable;
  return meetingFeedback(message, meetingZh.feedback.transcript, feedback.transcript, feedback.transcript.unavailable);
}

export function minutesDecisionPending(status: string): boolean {
  return status === meetingZh.feedback.minutesDecision.pending;
}

export function minutesResponseAnswered(status: string): boolean {
  return status === meetingZh.feedback.minutesResponse.answered;
}

export function rosterIssueText(error: unknown, fallback: string, language: Locale, feedback: Feedback): string {
  if (language === "zh") return rosterErrorText(error, fallback);
  if (error instanceof RosterRequestError) {
    if (error.code === "meeting-poll-closed") return feedback.roster.pollClosed;
    if (error.status === 429) return feedback.roster.rateLimited;
  }
  return fallback;
}

export function rosterFieldText(label: string, mode: "suffix4" | "full" | undefined, language: Locale, feedback: Feedback): string {
  if (language === "zh") return rosterCheckLabel(label, mode);
  return mode ? feedback.rosterCheck[mode](label || feedback.rosterCheck.field) : label || feedback.rosterCheck.optional;
}

export function voterStandingText(standing: VoterStanding, language: Locale, copy: MeetingMessages["voting"]): string {
  if (language === "zh") return standing.summaryText;
  const source = meetingZh.voting.thresholds;
  const threshold = (Object.keys(source) as ResolutionThresholdKind[]).find(key => source[key] === standing.modeLabel);
  const mode = threshold ? copy.thresholds[threshold] : standing.modeLabel;
  const groups = (Object.keys(copy.groups) as (keyof typeof copy.groups)[]).flatMap(key => {
    const share = standing.groupSummary[key];
    return share === undefined ? [] : [copy.share(copy.groups[key], share)];
  });
  const weight = threshold === "reorganization_grouped"
    ? groups.length ? copy.shares(groups.join("; ")) : copy.noShares
    : copy.weight(standing.votingWeight);
  return `${mode}. ${weight}`;
}

export function tallyText(
  grouped: ReorganizationGroupedEvaluation | undefined,
  evaluation: Article64Evaluation | undefined,
  language: Locale,
  copy: MeetingMessages["voting"],
): string | undefined {
  if (language === "zh") return grouped?.summaryText ?? evaluation?.summaryText;
  if (grouped) {
    switch (grouped.status) {
      case "basis_insufficient": return copy.groupedBasis;
      case "all_passed": return copy.allPassed;
      case "all_failed": return copy.allFailed;
      case "partial_failed": return copy.partialFailed(grouped.groups
        .filter(group => group.status === "failed").map(group => copy.groups[group.key]).join(", "));
    }
  }
  if (!evaluation) return undefined;
  return evaluation.basisInsufficient ? copy.basis
    : copy.tally(evaluation.countPercentText, evaluation.weightPercentText, evaluation.requiredWeightLabel);
}
