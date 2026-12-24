import { meetingEn } from "./meeting.en";
import { formatVoterStandingZh } from "@surreal-ck/shared/roster-meeting-voting";
import { SECURED_ONLY_INELIGIBLE_REASON, type Article64Evaluation, type ReorganizationGroupedSummary, type ResolutionThresholdKind } from "@surreal-ck/shared/roster-polls";
import { RosterRequestError, rosterCheckLabel, rosterErrorText, type MeetingVoterStanding } from "../meeting/roster";
import { messageScope, type Locale } from "./locale";
import { groupedTallyText } from "./meeting-tally";
import { meetingZh, type MeetingMessages } from "./meeting.zh";

export const meetingCatalog = messageScope(meetingZh, meetingEn);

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

// Earlier notes stored their structured status labels in Chinese. Only these enum fields use a legacy lookup.
export function minutesFieldCode<Key extends string>(value: string, labels: Record<Key, string>): Key | undefined {
  return (Object.keys(labels) as Key[]).find(key => key === value || labels[key] === value);
}

export function minutesErrorText(value: string | undefined, language: Locale, copy: MeetingMessages): string {
  const codes = copy.feedback.minutesFailure;
  const code = value && Object.hasOwn(codes, value) ? value as keyof typeof codes : undefined;
  if (code) return codes[code];
  return (language === "zh" ? value : undefined) || copy.meetingNotes.unknownCause;
}

export function rosterSettlementIssueText(error: unknown, feedback: Feedback, starting = false): string | undefined {
  if (!(error instanceof RosterRequestError)) return undefined;
  if (error.status === 409 && error.code === "workspace-read-only") return feedback.roster.workspaceReadOnly;
  if (starting && error.status === 503 && error.code === "meeting-settlement-unavailable") return feedback.roster.startUnconfirmed;
  return undefined;
}

const ballotRefusals = {
  "meeting-ballot-snapshot-missing": "snapshotMissing",
  "meeting-ballot-not-admitted": "notAdmitted",
  "meeting-ballot-not-listed": "notListed",
  "meeting-ballot-content-changed": "contentChanged",
  "meeting-ballot-voter-changed": "voterChanged",
} as const satisfies Record<string, keyof Feedback["ballotRefused"]>;

export function rosterIssueText(error: unknown, fallback: string, language: Locale, feedback: Feedback): string {
  const settlement = rosterSettlementIssueText(error, feedback);
  if (settlement) return settlement;
  if (error instanceof RosterRequestError && error.code && Object.hasOwn(ballotRefusals, error.code)) {
    return feedback.ballotRefused[ballotRefusals[error.code as keyof typeof ballotRefusals]];
  }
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

export function ballotIneligibleReasonText(reason: string, copy: MeetingMessages["rosterExports"]): string {
  return reason === SECURED_ONLY_INELIGIBLE_REASON ? copy.securedOnlyIneligible : reason;
}

export function ballotChoiceText(choice: string, reason: string | undefined, copy: MeetingMessages["rosterExports"]): string {
  return reason ? copy.annotatedChoice(choice, ballotIneligibleReasonText(reason, copy)) : choice;
}

export function rosterIdentityHintText(hint: string, copy: MeetingMessages["rosterExports"]): string {
  const prefix = meetingZh.rosterExports.identitySuffix;
  return hint.startsWith(prefix) ? copy.identitySuffix + hint.slice(prefix.length) : hint;
}

export function voterStandingText(standing: MeetingVoterStanding, language: Locale, copy: MeetingMessages["voting"]): string {
  const historical = "modeLabel" in standing;
  if (language === "zh") return historical ? standing.summaryText : formatVoterStandingZh(standing);
  const threshold = historical
    ? minutesFieldCode<ResolutionThresholdKind>(standing.modeLabel, meetingZh.voting.thresholds)
    : standing.threshold;
  const basis = !historical ? standing.basis
    : threshold && (["unapproved", "secured_only"] as const).find(basis =>
      standing.summaryText === formatVoterStandingZh({ ...standing, threshold, basis }));
  const groups = (Object.keys(copy.groups) as (keyof typeof copy.groups)[]).flatMap(key => {
    const share = standing.groupSummary[key];
    return share === undefined ? [] : [copy.share(copy.groups[key], share)];
  });
  const weight = threshold === "reorganization_grouped"
    ? groups.length ? copy.shares(groups.join("; ")) : copy.noShares
    : basis === "secured_only" ? copy.securedOnlyWeight
      : basis === "unapproved" ? copy.unapprovedWeight
        : standing.votingWeight === 0 ? copy.noWeight
          : historical || basis === "headcount" ? copy.weight(standing.votingWeight) : copy.weightAmount(standing.votingWeight);
  return threshold ? `${copy.thresholds[threshold]}. ${weight}` : weight;
}

export function tallyText(
  grouped: ReorganizationGroupedSummary | undefined,
  evaluation: Article64Evaluation | undefined,
  language: Locale,
  copy: MeetingMessages["voting"],
): string | undefined {
  if (language === "zh") return grouped?.summaryText ?? evaluation?.summaryText;
  if (grouped) return groupedTallyText(grouped, copy);
  if (!evaluation) return undefined;
  return evaluation.basisInsufficient ? copy.basis
    : copy.tally(evaluation.countPercentText, evaluation.weightPercentText, evaluation.requiredWeightLabel);
}
