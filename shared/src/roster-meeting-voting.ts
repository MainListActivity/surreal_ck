import { Decimal } from "surrealdb";
import { z } from "zod";
import {
  calculateUnsecuredVotingBasis,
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
  scaleFixed4,
  type ReorgVotingBases,
  type ReorgVotingGroupKey,
  type ReorgVotingShares,
  type ResolutionAnnouncementPollSummary,
  type ResolutionThresholdKind,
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

export type RosterVotingRow = { id: unknown; voting_weight?: unknown; reorg_group_summary?: unknown; employee_only?: boolean };
export type RosterVotingSource = {
  hasWeightField: boolean;
  rows: readonly RosterVotingRow[];
  employeeTotalAmount?: unknown;
};
export type RosterVotingPass = {
  row_id: string;
  status: "active" | "revoked";
  opened_at?: string | null;
  lease_state?: "waiting" | "admitted" | "kicked";
};
type RosterVotingBallot = { subject: string; option: string; name: string; weight: string };
export type RosterVotingPoll = {
  id: string;
  title: string;
  results: ResolutionAnnouncementPollSummary["results"];
  ballots: readonly RosterVotingBallot[];
};

function scaledVotingAmount(value: unknown): bigint {
  if (typeof value === "number" || typeof value === "string") return scaleFixed4(value);
  if (value instanceof Decimal || typeof value === "bigint") return scaleFixed4(String(value));
  return 0n;
}

export type VoterStanding = {
  threshold: ResolutionThresholdKind;
  basis: "headcount" | "amount";
  votingWeight: number;
  groupSummary: ReorgVotingShares;
};

export function describeVoterStanding(input: {
  procedureType?: unknown;
  votingSettings?: unknown;
  votingWeight?: unknown;
  groupSummary?: unknown;
  hasWeightField?: boolean;
}): VoterStanding {
  const settings = rosterVotingSettingsSchema.safeParse(input.votingSettings).data;
  const threshold = settings?.threshold ?? defaultResolutionThreshold(input.procedureType);
  const votingWeight = fixed4ToNumber(scaledVotingAmount(input.votingWeight));
  const groupSummary = threshold === "reorganization_grouped" ? parseReorgGroupSummary(input.groupSummary) : {};
  return { threshold, basis: input.hasWeightField === false ? "headcount" : "amount", votingWeight, groupSummary };
}

/** 原始法律回执的中文口径。 */
export function formatVoterStandingZh({ threshold, basis, votingWeight, groupSummary }: VoterStanding): string {
  const modeLabel = RESOLUTION_THRESHOLD_LABELS[threshold];
  const groupedShares = REORG_VOTING_GROUP_KEYS.flatMap((key) => {
    const share = groupSummary[key];
    return share === undefined ? [] : [`${REORG_VOTING_GROUP_LABELS[key]} ${formatVotingAmount(share)} 元`];
  });
  const weightText = votingWeight === 0 ? "当前无表决权权重（如纯有财产担保或未计入普通表决权）"
    : basis === "headcount" ? `本户按人数计权（权重 ${formatVotingAmount(votingWeight)}）`
    : `本户无财产担保债权表决权金额 ${formatVotingAmount(votingWeight)} 元`;
  const shareText = threshold === "reorganization_grouped"
    ? groupedShares.length ? `本户有效表决权份额：${groupedShares.join("；")}` : "本户未登记有效分组表决权份额"
    : weightText;
  return `${modeLabel}。${shareText}。`;
}

export function buildRosterMeetingVoting(
  source: RosterVotingSource,
  passes: readonly RosterVotingPass[],
  polls: readonly RosterVotingPoll[],
  defaultThreshold: ResolutionThresholdKind,
  settings: RosterVotingSettings = {},
) {
  const threshold = settings.threshold ?? defaultThreshold;
  const attended = new Set(passes.flatMap((pass) =>
    pass.status === "active" && pass.opened_at && pass.lease_state !== "kicked" && pass.lease_state !== "waiting"
      ? [pass.row_id] : [],
  ));
  const weights = new Map<string, bigint>();
  if (!source.hasWeightField) {
    for (const subject of attended) weights.set(subject, 10_000n);
  }
  for (const poll of polls) {
    for (const ballot of poll.ballots) {
      attended.add(ballot.subject);
      if (!source.hasWeightField) {
        const weight = scaledVotingAmount(ballot.weight);
        if (weight > (weights.get(ballot.subject) ?? 0n)) weights.set(ballot.subject, weight);
      }
    }
  }

  const groupsBySubject = new Map<string, ReorgVotingShares>();
  for (const row of source.rows) {
    const subject = String(row.id);
    if (source.hasWeightField) weights.set(subject, scaledVotingAmount(row.voting_weight));
    if (row.employee_only) weights.set(subject, 0n);
    if (threshold === "reorganization_grouped") groupsBySubject.set(subject, parseReorgGroupSummary(row.reorg_group_summary));
  }
  const defaultUnsecured = calculateUnsecuredVotingBasis(weights, attended);
  const totalAttendees = resolveBasisOverride(settings.totalAttendees, defaultUnsecured.totalAttendees, true);
  const totalUnsecuredWeight = resolveBasisOverride(settings.totalUnsecuredWeight, defaultUnsecured.totalUnsecuredWeight);
  const defaultGroups: ReorgVotingBases = {};
  const groupBases: ReorgVotingBases = {};
  if (threshold === "reorganization_grouped") {
    for (const key of REORG_VOTING_GROUP_KEYS) {
      let members = 0;
      let attendees = 0;
      let total = 0n;
      for (const [subject, shares] of groupsBySubject) {
        const share = scaleFixed4(shares[key] ?? 0);
        if (share <= 0n) continue;
        members++;
        if (attended.has(subject)) attendees++;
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
      const adjusted = {
        ...basis,
        totalAttendees: resolveBasisOverride(override?.totalAttendees, basis.totalAttendees, true),
        totalAmount: resolveBasisOverride(override?.totalAmount, basis.totalAmount),
      };
      if (basis.totalAmount > 0 || adjusted.totalAmount > 0 || adjusted.totalAttendees > 0) {
        defaultGroups[key] = basis;
        groupBases[key] = adjusted;
      }
    }
  }

  const evaluations = new Map<string, ResolutionAnnouncementPollSummary & { approveKey: string }>();
  for (const poll of polls) {
    const selected = settings.approveKeys?.[poll.id];
    const approveKey = selected && poll.results.some(({ key }) => key === selected) ? selected : detectApproveOptionKey(poll.results);
    const approveOptionLabel = poll.results.find(({ key }) => key === approveKey)?.label ?? approveKey;
    const finalBallots = [...new Map(poll.ballots.map((ballot) => [ballot.subject, ballot])).values()];
    if (threshold === "reorganization_grouped") {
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

    const byOption = new Map<string, { count: number; weight: bigint }>();
    for (const ballot of finalBallots) {
      const weight = weights.get(ballot.subject) === 0n || source.hasWeightField ? weights.get(ballot.subject) ?? 0n
        : scaledVotingAmount(ballot.weight);
      if (weight <= 0n) continue;
      const tally = byOption.get(ballot.option) ?? { count: 0, weight: 0n };
      tally.count++;
      tally.weight += weight;
      byOption.set(ballot.option, tally);
    }
    const results = poll.results.map(({ key, label }) => {
      const option = byOption.get(key);
      return { key, label, count: option?.count ?? 0, weight: fixed4ToNumber(option?.weight ?? 0n) };
    });
    const approve = results.find(({ key }) => key === approveKey);
    evaluations.set(poll.id, {
      title: poll.title, threshold, approveKey, approveOptionLabel, results,
      evaluation: evaluateBankruptcyArticle64({
        threshold, approveCount: approve?.count ?? 0, approveWeight: approve?.weight ?? 0,
        totalAttendees, totalUnsecuredWeight,
      }),
    });
  }

  return { threshold, totalAttendees, totalUnsecuredWeight, defaultUnsecured, defaultGroups, groupsBySubject, evaluations };
}

export type RosterMeetingVoting = ReturnType<typeof buildRosterMeetingVoting>;
export type RosterVotingBasisField = keyof NonNullable<NonNullable<RosterVotingSettings["groups"]>[ReorgVotingGroupKey]>;
