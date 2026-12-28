import { Decimal } from "surrealdb";
import { z } from "zod";
import {
  calculateUnsecuredVotingBasis,
  detectAbstainOptionKey,
  detectApproveOptionKey,
  evaluateBankruptcyArticle64,
  evaluateReorganizationGroupedPoll,
  fixed4ToNumber,
  formatVotingAmount,
  parseReorgGroupSummary,
  REORG_VOTING_GROUP_KEYS,
  REORG_VOTING_GROUP_LABELS,
  RESOLUTION_THRESHOLD_KINDS,
  RESOLUTION_THRESHOLD_LABELS,
  resolveBasisOverride,
  resolvePollMatterType,
  scaleFixed4,
  SECURED_ONLY_INELIGIBLE_REASON,
  securedOnlyHasVotingRights,
  VOTING_WEIGHT_BASIS_LABELS,
  type BallotVotingAnnotation,
  type PollMatterType,
  type ReorgVotingBases,
  type ReorgVotingGroupKey,
  type ReorgVotingShares,
  type ResolutionAnnouncementPollSummary,
  type ResolutionThresholdKind,
  type VotingBasisMember,
  type VotingWeightBasisKind,
} from "./roster-polls";

export const ROSTER_VOTING_WEIGHT_FIELD = "voting_weight";
export const ROSTER_REORG_SUMMARY_FIELD = "reorg_group_summary";
export const MAX_VOTING_ROSTER = 10_000;

const amount = z.number().nonnegative();
const count = z.int().nonnegative();
export const employeeOfflineBallotSchema = z.strictObject({
  approveCount: count,
  approveAmount: amount,
  nonApproveCount: count,
  nonApproveAmount: amount,
  reference: z.string().trim().min(1).max(1000),
}).refine((entry) => entry.approveCount + entry.nonApproveCount > 0
  && (entry.approveCount > 0 || entry.approveAmount === 0)
  && (entry.nonApproveCount > 0 || entry.nonApproveAmount === 0));
export const rosterVotingSettingsSchema = z.strictObject({
  threshold: z.enum(RESOLUTION_THRESHOLD_KINDS).optional(),
  totalAttendees: count.optional(),
  totalUnsecuredWeight: amount.optional(),
  groups: z.partialRecord(z.enum(REORG_VOTING_GROUP_KEYS), z.strictObject({
    totalAttendees: count.optional(),
    totalAmount: amount.optional(),
  })).optional(),
  approveKeys: z.record(z.string(), z.string()).optional(),
  employeeOfflineBallots: z.record(z.string(), employeeOfflineBallotSchema).optional(),
});
export type RosterVotingSettings = z.infer<typeof rosterVotingSettingsSchema>;

export function defaultResolutionThreshold(procedureType: unknown): ResolutionThresholdKind {
  if (procedureType === "reorganization") return "reorganization_grouped";
  return procedureType === "conciliation" ? "special" : "ordinary";
}

export function canonicalRosterWeightField(columns: unknown): string | undefined {
  if (Array.isArray(columns) && columns.some((column: unknown) =>
    column !== null && typeof column === "object" && "key" in column && "field_type" in column
    && column.key === ROSTER_VOTING_WEIGHT_FIELD && (column.field_type === "number" || column.field_type === "decimal"),
  )) return ROSTER_VOTING_WEIGHT_FIELD;
}

export type CaseClaimItemInput = {
  nature?: string | null;
  principal?: number | null;
  fixed_interest?: number | null;
  interest?: number | null;
  penalty?: number | null;
  other_amount?: number | null;
};

export type CaseItemDecisionInput = {
  nature?: string | null;
  confirmed_principal?: number | null;
  confirmed_interest?: number | null;
  confirmed_penalty?: number | null;
  confirmed_other?: number | null;
  waived_priority?: boolean | null;
};

export type CaseClaimDecisionInput = {
  confirmed_principal?: number | null;
  confirmed_interest?: number | null;
  confirmed_penalty?: number | null;
  confirmed_other?: number | null;
  unconfirmed_amount?: number | null;
  temporary_voting_weight?: number | null;
  item_decisions?: readonly CaseItemDecisionInput[] | null;
};

export type RosterCaseClaimRecord = {
  roster_id?: unknown;
  identity_code?: unknown;
  claim_items?: readonly CaseClaimItemInput[] | null;
  decision?: CaseClaimDecisionInput | null;
};

export type CaseUnsecuredVotingWeight = {
  approved: boolean;
  unsecuredWeight: bigint;
  usedTemporaryWeight: boolean;
  hasSecuredClaim: boolean;
  securedOnly: boolean;
};

export type CaseClaimSubmissionRow = {
  id: unknown;
  roster_id?: unknown;
  identity_code?: unknown;
  claim_items?: readonly CaseClaimItemInput[] | null;
};

export type CaseClaimDecisionRow = CaseClaimDecisionInput & {
  submission_id: unknown;
  version?: number | null;
};

export function assembleCaseClaims(
  submissions: readonly CaseClaimSubmissionRow[] | undefined,
  decisions: readonly CaseClaimDecisionRow[] | undefined,
): RosterCaseClaimRecord[] {
  if (!submissions?.length) return [];
  const latestBySubmission = new Map<string, CaseClaimDecisionRow>();
  for (const decision of decisions ?? []) {
    const key = String(decision.submission_id);
    const current = latestBySubmission.get(key);
    if (!current || (decision.version ?? 0) >= (current.version ?? 0)) {
      latestBySubmission.set(key, decision);
    }
  }
  return submissions.map((submission) => ({
    roster_id: submission.roster_id,
    identity_code: submission.identity_code,
    claim_items: submission.claim_items,
    decision: latestBySubmission.get(String(submission.id)) ?? null,
  }));
}

export type RosterVotingRow = {
  id: unknown;
  name?: unknown;
  voting_weight?: unknown;
  reorg_group_summary?: unknown;
  employee_only?: boolean;
  identity_code?: unknown;
  identity_number?: unknown;
  check_value?: unknown;
};
export type RosterVotingSource = {
  hasWeightField: boolean;
  rows: readonly RosterVotingRow[];
  employeeTotalAmount?: unknown;
  caseClaims?: readonly RosterCaseClaimRecord[];
  claimSubmissions?: readonly CaseClaimSubmissionRow[];
  claimDecisions?: readonly CaseClaimDecisionRow[];
  /** 已按参会人算出的案件债权口径（快照计票）。提供后不再使用上面的申报与审定记录。 */
  resolvedClaims?: ReadonlyMap<string, CaseUnsecuredVotingWeight>;
};
type RosterVotingBallot = { subject: string; option: string; name: string; weight: string };
export type RosterVotingPoll = {
  id: string;
  title: string;
  matterType?: PollMatterType;
  results: ResolutionAnnouncementPollSummary["results"];
  ballots: readonly RosterVotingBallot[];
  joinedSubjects: readonly string[];
};

export function rosterPollAttendees(poll: Pick<RosterVotingPoll, "joinedSubjects" | "ballots">): Set<string> {
  return new Set([...poll.joinedSubjects, ...poll.ballots.map(({ subject }) => subject)]);
}

function scaledVotingAmount(value: unknown): bigint {
  if (typeof value === "number" || typeof value === "string") return scaleFixed4(value);
  if (value instanceof Decimal || typeof value === "bigint") return scaleFixed4(String(value));
  return 0n;
}

function normalizeIdentityKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

function allocateProRataScaled(total: bigint, weights: readonly bigint[]): bigint[] {
  if (total <= 0n || !weights.length) return weights.map(() => 0n);
  const weightSum = weights.reduce((sum, weight) => sum + (weight > 0n ? weight : 0n), 0n);
  if (weightSum <= 0n) return weights.map(() => 0n);
  const shares = weights.map((weight, index) => {
    const positive = weight > 0n ? weight : 0n;
    const numerator = total * positive;
    return { index, base: numerator / weightSum, remainder: numerator % weightSum };
  });
  let leftover = total - shares.reduce((sum, entry) => sum + entry.base, 0n);
  if (leftover > 0n) {
    const byRemainder = [...shares].sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : b.remainder > a.remainder ? 1 : -1,
    );
    for (let i = 0; i < byRemainder.length && leftover > 0n; i++) {
      byRemainder[i]!.base += 1n;
      leftover -= 1n;
    }
  }
  const out = Array.from<bigint>({ length: weights.length }).fill(0n);
  for (const entry of shares) out[entry.index] = entry.base;
  return out;
}

/**
 * 按案件已发布审定结论计算单笔申报的无财产担保债权表决权额（放大 10^4 的整数）。
 * - 法院临时确定表决权额（《企业破产法》第 59 条第 2 款）优先作为无财产担保表决权额。
 * - 有分项审定结论（item_decisions）时：计入普通债权及已放弃优先受偿权的有财产担保债权（含核定本金、利息、违约金及其他确认项）；
 *   未放弃优先受偿权的有财产担保债权、职工债权、税款债权、劣后债权均不计入无财产担保债权表决权额。
 * - 无分项审定结论但有申报分项（claim_items）时：与 claims-multidim-sync 保持一致，先从劣后项扣减不予确认金额，
 *   再按剩余申报权重全额分摊总确认额（含确认本金 + 确认利息 + 确认违约金/其他确认项），不因申报利息字段缺失或低于确认额而截断。
 * - 无审定结论时返回 approved: false, unsecuredWeight: 0n（不得行使表决权）。
 */
export function computeCaseUnsecuredVotingWeight(record: RosterCaseClaimRecord): CaseUnsecuredVotingWeight {
  const decision = record.decision;
  if (!decision) {
    return { approved: false, unsecuredWeight: 0n, usedTemporaryWeight: false, hasSecuredClaim: false, securedOnly: false };
  }
  const temporaryWeight = scaledVotingAmount(decision.temporary_voting_weight);
  const itemDecisions = Array.isArray(decision.item_decisions) ? decision.item_decisions : [];
  if (temporaryWeight > 0n) {
    const hasSecuredClaim = itemDecisions.some((item) => item.nature === "secured")
      || (Array.isArray(record.claim_items) && record.claim_items.some((item) => item.nature === "secured"));
    return {
      approved: true,
      unsecuredWeight: temporaryWeight,
      usedTemporaryWeight: true,
      hasSecuredClaim,
      securedOnly: false,
    };
  }
  if (itemDecisions.length > 0) {
    let unsecuredWeight = 0n;
    let hasSecuredClaim = false;
    for (const item of itemDecisions) {
      const amount = scaledVotingAmount(item.confirmed_principal)
        + scaledVotingAmount(item.confirmed_interest)
        + scaledVotingAmount(item.confirmed_penalty)
        + scaledVotingAmount(item.confirmed_other);
      if (item.nature === "secured") {
        hasSecuredClaim = true;
        if (item.waived_priority === true) unsecuredWeight += amount;
      } else if (!item.nature || item.nature === "ordinary") {
        unsecuredWeight += amount;
      }
    }
    return {
      approved: true,
      unsecuredWeight,
      usedTemporaryWeight: false,
      hasSecuredClaim,
      securedOnly: hasSecuredClaim && unsecuredWeight === 0n,
    };
  }

  const confirmedTotal = scaledVotingAmount(decision.confirmed_principal)
    + scaledVotingAmount(decision.confirmed_interest)
    + scaledVotingAmount(decision.confirmed_penalty)
    + scaledVotingAmount(decision.confirmed_other);
  const items = Array.isArray(record.claim_items) ? record.claim_items : [];
  if (!items.length) {
    return {
      approved: true,
      unsecuredWeight: confirmedTotal,
      usedTemporaryWeight: false,
      hasSecuredClaim: false,
      securedOnly: false,
    };
  }
  const hasSecuredClaim = items.some((item) => item.nature === "secured");
  const rawWeights = items.map((item) =>
    scaledVotingAmount(item.principal)
      + scaledVotingAmount(item.fixed_interest ?? item.interest)
      + scaledVotingAmount(item.penalty)
      + scaledVotingAmount(item.other_amount),
  );
  const weightSum = rawWeights.reduce((sum, weight) => sum + weight, 0n);
  const gap = weightSum > confirmedTotal ? weightSum - confirmedTotal : 0n;
  const unconfirmed = scaledVotingAmount(decision.unconfirmed_amount);
  const deduction = gap > 0n
    ? (unconfirmed > 0n && unconfirmed < gap ? unconfirmed : gap)
    : 0n;
  let allocationWeights = weightSum > 0n ? rawWeights : items.map(() => 1n);
  if (deduction > 0n) {
    const subordinated = items.map((item) => item.nature === "subordinated");
    if (subordinated.some(Boolean) && subordinated.some((isSubordinated) => !isSubordinated)) {
      const subWeights = rawWeights.map((weight, index) => subordinated[index] ? weight : 0n);
      const subSum = subWeights.reduce((sum, weight) => sum + weight, 0n);
      const actualDeduction = deduction <= subSum ? deduction : subSum;
      const deductions = allocateProRataScaled(actualDeduction, subWeights);
      const remainingWeights = rawWeights.map((weight, index) => weight - deductions[index]!);
      if (remainingWeights.some((weight) => weight > 0n)) {
        allocationWeights = remainingWeights;
      }
    }
  }
  const allocated = allocateProRataScaled(confirmedTotal, allocationWeights);
  let unsecuredWeight = 0n;
  for (let i = 0; i < items.length; i++) {
    const nature = items[i]!.nature ?? "ordinary";
    if (nature === "ordinary") unsecuredWeight += allocated[i]!;
  }
  return {
    approved: true,
    unsecuredWeight,
    usedTemporaryWeight: false,
    hasSecuredClaim,
    securedOnly: hasSecuredClaim && unsecuredWeight === 0n,
  };
}

export type VoterStanding = {
  threshold: ResolutionThresholdKind;
  basis: "headcount" | "amount" | "unapproved" | "secured_only";
  votingWeight: number;
  groupSummary: ReorgVotingShares;
  /** Article 59 temporary amount was used for this voting weight. */
  usedTemporaryWeight?: boolean;
};

export type BallotExclusion = "secured_only" | "unapproved" | "no_weight" | "no_group_shares";

export const ballotExclusionMessages = {
  zh: {
    secured_only: "本票已留存。按当前口径，根据《企业破产法》第 59 条第 3 款，对该事项不享有表决权，本票不计入有效票。",
    unapproved: "本票已留存。按当前口径，没有可计票的核定债权额或法院临时确定金额，本票不计入有效票。",
    no_weight: "本票已留存。按当前口径，该事项无有效表决权权重，本票不计入有效票。",
    no_group_shares: "本票已留存。按当前口径，未登记有效分组表决权份额，本票不计入有效票。",
  },
  en: {
    secured_only: "Your selection was recorded. Under the current voting basis, Article 59(3) excludes this ballot from the valid tally on this item.",
    unapproved: "Your selection was recorded. Under the current voting basis, there is no verified or court-set temporary claim amount in the voting basis for this item. This ballot is excluded from the valid tally.",
    no_weight: "Your selection was recorded. Under the current voting basis, this ballot has no eligible voting weight for this item and is excluded from the valid tally.",
    no_group_shares: "Your selection was recorded. Under the current voting basis, this ballot has no eligible voting shares in any group and is excluded from the valid tally.",
  },
} satisfies Record<"zh" | "en", Record<BallotExclusion, string>>;

const archivedBallotMessages = {
  zh: {
    excluded: "本票已留存。工作区归档表目前标记为未计入有效票，最终结果请向会议管理人核对。",
    unavailable: "暂无法确认本票的归档计票状态，可稍后重查或向会议管理人核对。",
  },
  en: {
    excluded: "Your selection was recorded. The workspace archive table currently marks this ballot as excluded. Ask the meeting administrator to confirm the final tally.",
    unavailable: "The archived tally for this ballot is unavailable. Check again later or contact the meeting administrator.",
  },
};

export function archivedBallotText(language: "zh" | "en", counted: boolean | undefined): string | undefined {
  if (counted === true) return undefined;
  const copy = archivedBallotMessages[language];
  return counted === false ? copy.excluded : copy.unavailable;
}

export function ballotExclusion(standing: VoterStanding, matterType?: PollMatterType): BallotExclusion | undefined {
  if (standing.threshold === "reorganization_grouped") {
    return Object.values(standing.groupSummary).some(share => share > 0) ? undefined : "no_group_shares";
  }
  if (standing.basis === "secured_only") {
    return securedOnlyHasVotingRights(resolvePollMatterType(matterType).matterType) ? undefined : "secured_only";
  }
  if (standing.basis === "unapproved") return "unapproved";
  return standing.votingWeight > 0 ? undefined : "no_weight";
}

export function describeVoterStanding(input: {
  procedureType?: unknown;
  votingSettings?: unknown;
  votingWeight?: unknown;
  groupSummary?: unknown;
  hasWeightField?: boolean;
  employeeOnly?: boolean;
  caseClaim?: CaseUnsecuredVotingWeight | null;
}): VoterStanding {
  const settings = rosterVotingSettingsSchema.safeParse(input.votingSettings).data;
  const threshold = settings?.threshold ?? defaultResolutionThreshold(input.procedureType);
  const groupSummary = threshold === "reorganization_grouped" ? parseReorgGroupSummary(input.groupSummary) : {};
  if (input.employeeOnly && threshold !== "reorganization_grouped") {
    return { threshold, basis: "amount", votingWeight: 0, groupSummary };
  }
  if (input.caseClaim) {
    if (!input.caseClaim.approved) {
      return { threshold, basis: "unapproved", votingWeight: 0, groupSummary };
    }
    if (input.caseClaim.securedOnly) {
      return { threshold, basis: "secured_only", votingWeight: 0, groupSummary };
    }
    return {
      threshold,
      basis: "amount",
      votingWeight: fixed4ToNumber(input.caseClaim.unsecuredWeight),
      groupSummary,
      usedTemporaryWeight: input.caseClaim.usedTemporaryWeight,
    };
  }
  const votingWeight = input.hasWeightField === false ? 0 : fixed4ToNumber(scaledVotingAmount(input.votingWeight));
  return { threshold, basis: input.hasWeightField === false ? "unapproved" : "amount", votingWeight, groupSummary };
}

/** 原始法律回执的中文口径。 */
export function formatVoterStandingZh({ threshold, basis, votingWeight, groupSummary, usedTemporaryWeight }: VoterStanding): string {
  const modeLabel = RESOLUTION_THRESHOLD_LABELS[threshold];
  const groupedShares = REORG_VOTING_GROUP_KEYS.flatMap((key) => {
    const share = groupSummary[key];
    return share === undefined ? [] : [`${REORG_VOTING_GROUP_LABELS[key]} ${formatVotingAmount(share)} 元`];
  });
  const weightText = basis === "secured_only"
    ? "仅有财产担保债权，部分事项无表决权（对和解协议、破产财产分配方案不享有表决权；其他事项计入人数基数，不计入无财产担保金额基数）"
    : basis === "unapproved"
      ? "未核定无财产担保债权额（按《企业破产法》第 59 条第 2 款，债权尚未确定且未经法院临时确定债权额的不得行使表决权）"
      : votingWeight === 0 ? "当前无表决权权重（如纯有财产担保或未计入普通表决权）"
      : basis === "headcount" ? `本户按人数计权（权重 ${formatVotingAmount(votingWeight)}）`
      : `本户无财产担保债权表决权金额 ${formatVotingAmount(votingWeight)} 元`;
  const shareText = threshold === "reorganization_grouped"
    ? groupedShares.length ? `本户有效表决权份额：${groupedShares.join("；")}` : "本户未登记有效分组表决权份额"
    : weightText;
  const temporary = usedTemporaryWeight
    ? "临时表决权（按《企业破产法》第 59 条核定金额）"
    : undefined;
  return `${modeLabel}。${temporary ? `${temporary}。` : ""}${shareText}。`;
}

export const resolutionThresholdLabelsEn: Record<ResolutionThresholdKind, string> = {
  ordinary: "Bankruptcy liquidation / ordinary resolution (headcount > 50% and unsecured claim value ≥ 50%, Art. 64)",
  special: "Conciliation agreement / special resolution (headcount > 50% and unsecured claim value ≥ two-thirds, Art. 97)",
  reorganization_grouped: "Draft reorganization plan / group voting (each creditor group: headcount > 50% and claim value ≥ two-thirds, Arts. 82 and 84)",
};

export const reorgVotingGroupLabelsEn: Record<ReorgVotingGroupKey, string> = {
  secured: "Secured creditors", employee: "Employee claims", tax: "Tax claims",
  ordinary: "Ordinary unsecured claims", small_ordinary: "Small ordinary unsecured claims", equity: "Capital contributors",
};

export function formatVoterStandingEn({ threshold, basis, votingWeight, groupSummary, usedTemporaryWeight }: VoterStanding): string {
  const amount = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
  let detail: string;
  if (threshold === "reorganization_grouped") {
    const shares = REORG_VOTING_GROUP_KEYS.flatMap(key => {
      const value = groupSummary[key];
      return value === undefined ? [] : [`${reorgVotingGroupLabelsEn[key]}: ${amount.format(value)}`];
    });
    detail = shares.length ? `Eligible voting shares: ${shares.join("; ")}` : "No registered voting shares";
  } else if (basis === "secured_only") {
    detail = "Secured claims only. Article 59(3) excludes voting on conciliation agreements and bankruptcy estate distribution plans.";
  } else if (basis === "unapproved") {
    detail = "The claim amount is undetermined. Article 59(2) requires a court-set temporary amount for voting.";
  } else if (basis === "headcount") {
    detail = `Headcount voting weight: ${amount.format(votingWeight)}`;
  } else {
    detail = `Eligible unsecured voting weight: ${amount.format(votingWeight)}`;
  }
  const temporary = usedTemporaryWeight
    ? "Temporary voting right (amount determined under Article 59)"
    : undefined;
  return `${resolutionThresholdLabelsEn[threshold]}. ${temporary ? `${temporary}. ` : ""}${detail}`;
}

type CaseClaimSource = Pick<RosterVotingSource, "caseClaims" | "claimSubmissions" | "claimDecisions">;

/** 一次建立债权索引，供整份名册逐行查询。 */
export function createCaseClaimResolver(source: CaseClaimSource & Pick<RosterVotingSource, "resolvedClaims">): (row: RosterVotingRow) => CaseUnsecuredVotingWeight | undefined {
  const { resolvedClaims } = source;
  if (resolvedClaims) return (row) => resolvedClaims.get(String(row.id));
  const caseClaims = source.caseClaims ?? assembleCaseClaims(source.claimSubmissions, source.claimDecisions);
  if (!caseClaims.length) return () => undefined;
  const index = mergeCaseClaimWeights(caseClaims);
  return (row) => {
    const identityKey = normalizeIdentityKey(row.identity_code)
      || normalizeIdentityKey(row.identity_number)
      || normalizeIdentityKey(row.check_value);
    return index.byRosterId.get(String(row.id))
      ?? (identityKey ? index.byIdentity.get(identityKey) : undefined);
  };
}

export function resolveRowCaseClaim(row: RosterVotingRow, source: CaseClaimSource): CaseUnsecuredVotingWeight | undefined {
  return createCaseClaimResolver(source)(row);
}

function mergeCaseClaimWeights(records: readonly RosterCaseClaimRecord[] | undefined) {
  const byRosterId = new Map<string, CaseUnsecuredVotingWeight>();
  const byIdentity = new Map<string, CaseUnsecuredVotingWeight>();
  if (!records?.length) return { byRosterId, byIdentity };

  const mergeInto = (target: Map<string, CaseUnsecuredVotingWeight>, key: string, next: CaseUnsecuredVotingWeight) => {
    const existing = target.get(key);
    if (!existing) {
      target.set(key, { ...next });
      return;
    }
    const approved = existing.approved || next.approved;
    const unsecuredWeight = existing.unsecuredWeight + next.unsecuredWeight;
    const hasSecuredClaim = existing.hasSecuredClaim || next.hasSecuredClaim;
    target.set(key, {
      approved,
      unsecuredWeight,
      usedTemporaryWeight: existing.usedTemporaryWeight || next.usedTemporaryWeight,
      hasSecuredClaim,
      securedOnly: approved && hasSecuredClaim && unsecuredWeight === 0n,
    });
  };

  for (const record of records) {
    const computed = computeCaseUnsecuredVotingWeight(record);
    const rosterId = record.roster_id ? String(record.roster_id) : "";
    if (rosterId) mergeInto(byRosterId, rosterId, computed);
    const identity = normalizeIdentityKey(record.identity_code);
    if (identity) mergeInto(byIdentity, identity, computed);
  }
  return { byRosterId, byIdentity };
}

export function buildRosterMeetingVoting(
  source: RosterVotingSource,
  polls: readonly RosterVotingPoll[],
  defaultThreshold: ResolutionThresholdKind,
  settings: RosterVotingSettings = {},
) {
  const threshold = settings.threshold ?? defaultThreshold;
  const attendeesByPoll = new Map(polls.map((poll) => [poll, rosterPollAttendees(poll)]));
  const meetingAttendees = new Set([...attendeesByPoll.values()].flatMap((attendees) => [...attendees]));

  const caseClaims = source.caseClaims ?? assembleCaseClaims(source.claimSubmissions, source.claimDecisions);
  const caseClaimIndex = mergeCaseClaimWeights(caseClaims);
  const weights = new Map<string, bigint>();
  const rowWeights = new Map<string, bigint>();
  const namesBySubject = new Map<string, string>();
  const securedOnlySubjects = new Set<string>();
  const groupsBySubject = new Map<string, ReorgVotingShares>();
  let matchedCaseApproved = 0;
  let temporaryWeightCount = 0;
  let securedOnlyCount = 0;
  let unapprovedCount = 0;

  for (const poll of polls) {
    for (const ballot of poll.ballots) {
      const ballotName = ballot.name.trim();
      if (ballotName && !namesBySubject.has(ballot.subject)) {
        namesBySubject.set(ballot.subject, ballotName);
      }
    }
  }

  for (const row of source.rows) {
    const subject = String(row.id);
    if (typeof row.name === "string" && row.name.trim()) {
      namesBySubject.set(subject, row.name.trim());
    }
    const identityKey = normalizeIdentityKey(row.identity_code)
      || normalizeIdentityKey(row.identity_number)
      || normalizeIdentityKey(row.check_value);
    const caseClaim = source.resolvedClaims ? source.resolvedClaims.get(subject)
      : caseClaimIndex.byRosterId.get(subject) ?? (identityKey ? caseClaimIndex.byIdentity.get(identityKey) : undefined);
    rowWeights.set(subject, scaledVotingAmount(row.voting_weight));

    if (caseClaim) {
      if (caseClaim.approved) {
        matchedCaseApproved++;
        if (caseClaim.usedTemporaryWeight) temporaryWeightCount++;
        if (caseClaim.securedOnly && !row.employee_only) {
          securedOnlyCount++;
          securedOnlySubjects.add(subject);
        }
        weights.set(subject, row.employee_only ? 0n : caseClaim.unsecuredWeight);
      } else {
        unapprovedCount++;
        weights.set(subject, 0n);
      }
    } else if (source.hasWeightField) {
      const hasExplicitWeight = row.voting_weight !== undefined && row.voting_weight !== null && row.voting_weight !== "";
      if (!hasExplicitWeight && !row.employee_only) unapprovedCount++;
      weights.set(subject, row.employee_only ? 0n : scaledVotingAmount(row.voting_weight));
    } else {
      if (!row.employee_only) unapprovedCount++;
      weights.set(subject, 0n);
    }
    if (threshold === "reorganization_grouped") groupsBySubject.set(subject, parseReorgGroupSummary(row.reorg_group_summary));
  }

  const weightBasis: VotingWeightBasisKind = settings.totalUnsecuredWeight !== undefined
    ? "manual_override"
    : matchedCaseApproved > 0
      ? (temporaryWeightCount > 0 ? "case_approved_with_temporary" : "case_approved")
      : source.hasWeightField
        ? "roster_column"
        : "unapproved_statutory";
  const weightBasisLabel = VOTING_WEIGHT_BASIS_LABELS[weightBasis];

  const defaultUnsecured = calculateUnsecuredVotingBasis(weights, meetingAttendees);
  const eligibleTotalCount = [...weights.values()].filter((weight) => weight > 0n).length;
  let attendedUnsecuredScaled = 0n;
  for (const subject of meetingAttendees) {
    const weight = weights.get(subject) ?? 0n;
    if (weight > 0n) attendedUnsecuredScaled += weight;
  }
  const totalAttendees = resolveBasisOverride(settings.totalAttendees, defaultUnsecured.totalAttendees, true);
  const totalUnsecuredWeight = resolveBasisOverride(settings.totalUnsecuredWeight, defaultUnsecured.totalUnsecuredWeight);
  const totalUnsecuredScaled = scaleFixed4(totalUnsecuredWeight);
  const attendedUnsecuredWeight = fixed4ToNumber(
    attendedUnsecuredScaled <= totalUnsecuredScaled ? attendedUnsecuredScaled : totalUnsecuredScaled,
  );
  const absentUnsecuredWeight = fixed4ToNumber(
    totalUnsecuredScaled > attendedUnsecuredScaled ? totalUnsecuredScaled - attendedUnsecuredScaled : 0n,
  );
  const absentEligibleCount = Math.max(0, eligibleTotalCount - totalAttendees);
  const defaultGroups: ReorgVotingBases = {};
  if (threshold === "reorganization_grouped") {
    for (const key of REORG_VOTING_GROUP_KEYS) {
      let members = 0;
      let attendees = 0;
      let total = 0n;
      for (const [subject, shares] of groupsBySubject) {
        const share = scaleFixed4(shares[key] ?? 0);
        if (share <= 0n) continue;
        members++;
        if (meetingAttendees.has(subject)) attendees++;
        total += share;
      }
      if (key === "employee") {
        const employeeTotal = scaledVotingAmount(source.employeeTotalAmount);
        // 职工台账可能和会议名册收录同一债权，两份汇总取较高值。
        if (employeeTotal > total) total = employeeTotal;
      }
      const basis = {
        totalAttendees: attendees, totalAmount: fixed4ToNumber(total), totalMembers: members || undefined,
      };
      const override = settings.groups?.[key];
      if (basis.totalAmount > 0 || (override?.totalAmount ?? 0) > 0 || (override?.totalAttendees ?? attendees) > 0) {
        defaultGroups[key] = basis;
      }
    }
  }

  const evaluations = new Map<string, ResolutionAnnouncementPollSummary & { approveKey: string }>();
  for (const [poll, attended] of attendeesByPoll) {
    const selected = settings.approveKeys?.[poll.id];
    const approveKey = selected && poll.results.some(({ key }) => key === selected) ? selected : detectApproveOptionKey(poll.results);
    const approveOptionLabel = poll.results.find(({ key }) => key === approveKey)?.label ?? approveKey;
    const finalBallots = [...new Map(poll.ballots.map((ballot) => [ballot.subject, ballot])).values()];
    if (threshold === "reorganization_grouped") {
      const groupBases: ReorgVotingBases = {};
      for (const key of REORG_VOTING_GROUP_KEYS) {
        const basis = defaultGroups[key];
        if (!basis) continue;
        const attendees = [...attended].filter((subject) => scaleFixed4(groupsBySubject.get(subject)?.[key] ?? 0) > 0n).length;
        const override = settings.groups?.[key];
        groupBases[key] = {
          ...basis,
          totalAttendees: resolveBasisOverride(override?.totalAttendees, attendees, true),
          totalAmount: resolveBasisOverride(override?.totalAmount, basis.totalAmount),
        };
      }
      const groupedBallots = finalBallots.map(({ subject, option, name }) => ({
        subject, optionKey: option, attendeeName: name, reorgGroups: groupsBySubject.get(subject) ?? {},
      }));
      const offline = settings.employeeOfflineBallots?.[poll.id];
      const employeeBasis = groupBases.employee;
      const totalEmployeeAttendees = settings.groups?.employee?.totalAttendees
        ?? (employeeBasis?.totalAttendees ?? 0) + (offline ? offline.approveCount + offline.nonApproveCount : 0);
      const bases = offline ? {
        ...groupBases,
        employee: {
          totalAmount: employeeBasis?.totalAmount ?? 0,
          totalAttendees: totalEmployeeAttendees,
          totalMembers: (employeeBasis?.totalMembers ?? 0) >= totalEmployeeAttendees ? employeeBasis?.totalMembers : undefined,
        },
      } : groupBases;
      evaluations.set(poll.id, {
        title: poll.title, threshold, approveKey, approveOptionLabel, results: poll.results,
        reorganizationGroups: evaluateReorganizationGroupedPoll(groupedBallots, approveKey, bases, offline),
        ...(offline && { employeeOfflineBallot: offline }),
      });
      continue;
    }

    const { matterType, isLegacyDefault } = resolvePollMatterType(poll.matterType);
    const includeSecuredOnly = securedOnlyHasVotingRights(matterType);
    const isHeadcountEligible = (subject: string) =>
      (weights.get(subject) ?? 0n) > 0n || (includeSecuredOnly && securedOnlySubjects.has(subject));

    const pollEligibleTotalCount = [...weights.keys()].filter(isHeadcountEligible).length;
    let pollDefaultAttendees = 0;
    let securedOnlyAttendedCount = 0;
    for (const subject of attended) {
      if ((weights.get(subject) ?? 0n) > 0n) {
        pollDefaultAttendees++;
      } else if (includeSecuredOnly && securedOnlySubjects.has(subject)) {
        pollDefaultAttendees++;
        securedOnlyAttendedCount++;
      }
    }
    const pollTotalAttendees = resolveBasisOverride(settings.totalAttendees, pollDefaultAttendees, true);
    const pollAbsentCount = Math.max(0, pollEligibleTotalCount - pollTotalAttendees);

    const byOption = new Map<string, { count: number; weight: bigint }>();
    const votedEligibleSubjects = new Set<string>();
    const ballotAnnotations: Record<string, BallotVotingAnnotation> = {};
    for (const ballot of finalBallots) {
      if (!isHeadcountEligible(ballot.subject)) {
        ballotAnnotations[ballot.subject] = {
          counted: false,
          effectiveWeight: 0,
          ...(!includeSecuredOnly && securedOnlySubjects.has(ballot.subject)
            ? { ineligibleReason: SECURED_ONLY_INELIGIBLE_REASON }
            : {}),
        };
        continue;
      }
      const weight = weights.get(ballot.subject) ?? 0n;
      ballotAnnotations[ballot.subject] = {
        counted: true,
        effectiveWeight: fixed4ToNumber(weight),
      };
      votedEligibleSubjects.add(ballot.subject);
      const tally = byOption.get(ballot.option) ?? { count: 0, weight: 0n };
      tally.count++;
      tally.weight += weight;
      byOption.set(ballot.option, tally);
    }
    const headcountBasisMembers: VotingBasisMember[] = [];
    const amountBasisMembers: VotingBasisMember[] = [];
    for (const [subject, weight] of weights) {
      const name = namesBySubject.get(subject) ?? subject;
      const isAttended = attended.has(subject);
      const unsecuredAmount = fixed4ToNumber(weight);
      if (isAttended && isHeadcountEligible(subject)) {
        headcountBasisMembers.push({
          subject,
          name,
          attended: true,
          unsecuredAmount,
          securedOnly: securedOnlySubjects.has(subject),
        });
      }
      if (weight > 0n) {
        amountBasisMembers.push({
          subject,
          name,
          attended: isAttended,
          unsecuredAmount,
          securedOnly: false,
        });
      }
    }
    const results = poll.results.map(({ key, label }) => {
      const option = byOption.get(key);
      return { key, label, count: option?.count ?? 0, weight: fixed4ToNumber(option?.weight ?? 0n) };
    });
    const approve = results.find(({ key }) => key === approveKey);
    const abstainKey = detectAbstainOptionKey(poll.results);
    const abstain = abstainKey ? results.find(({ key }) => key === abstainKey) : undefined;
    let unvotedAttendeeCount = 0;
    let unvotedAttendeeWeightScaled = 0n;
    for (const subject of attended) {
      if (!isHeadcountEligible(subject) || votedEligibleSubjects.has(subject)) continue;
      unvotedAttendeeCount++;
      unvotedAttendeeWeightScaled += weights.get(subject) ?? 0n;
    }
    evaluations.set(poll.id, {
      title: poll.title,
      threshold,
      approveKey,
      approveOptionLabel,
      matterType,
      matterTypeIsLegacyDefault: isLegacyDefault,
      results,
      ballotAnnotations,
      evaluation: evaluateBankruptcyArticle64({
        threshold,
        approveCount: approve?.count ?? 0,
        approveWeight: approve?.weight ?? 0,
        totalAttendees: pollTotalAttendees,
        totalUnsecuredWeight,
        weightBasis,
        matterType,
        matterTypeIsLegacyDefault: isLegacyDefault,
        eligibleTotalCount: pollEligibleTotalCount,
        absentCount: pollAbsentCount,
        securedOnlyInHeadcountCount: securedOnlyAttendedCount,
        abstainCount: abstain?.count ?? 0,
        abstainWeight: abstain?.weight ?? 0,
        unvotedAttendeeCount,
        unvotedAttendeeWeight: fixed4ToNumber(unvotedAttendeeWeightScaled),
        securedOnlyCount,
        unapprovedCount,
        headcountBasisMembers,
        amountBasisMembers,
      }),
    });
  }

  return {
    threshold,
    totalAttendees,
    totalUnsecuredWeight,
    eligibleTotalCount,
    absentEligibleCount,
    attendedUnsecuredWeight,
    absentUnsecuredWeight,
    weightBasis,
    weightBasisLabel,
    securedOnlyCount,
    unapprovedCount,
    temporaryWeightCount,
    defaultUnsecured,
    defaultGroups,
    groupsBySubject,
    weights,
    rowWeights,
    namesBySubject,
    securedOnlySubjects,
    evaluations,
  };
}

export type RosterMeetingVoting = ReturnType<typeof buildRosterMeetingVoting>;
export type RosterVotingBasisField = keyof NonNullable<NonNullable<RosterVotingSettings["groups"]>[ReorgVotingGroupKey]>;
