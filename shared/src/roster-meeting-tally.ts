import {
  buildRosterMeetingVoting, createCaseClaimResolver, defaultResolutionThreshold, describeVoterStanding, rosterVotingSettingsSchema,
  type CaseUnsecuredVotingWeight, type RosterMeetingVoting, type RosterVotingPoll, type RosterVotingRow,
  type RosterVotingSettings, type RosterVotingSource, type VoterStanding,
} from "./roster-meeting-voting";
import { fixed4ToNumber, REORG_VOTING_GROUP_KEYS, scaleFixed4, type ReorgVotingShares, type ResolutionThresholdKind } from "./roster-polls";

/** 到期前最后一份快照中的一位参会人。字段与快照明细一致，可直接用 JSON 传输。 */
export type FrozenVoter = {
  subject: string; name?: string; votingWeight?: unknown; groups?: unknown; employeeOnly?: boolean;
  claim?: Omit<CaseUnsecuredVotingWeight, "unsecuredWeight"> & { unsecuredWeight: string };
};
/** 有人在到期后投过票时保留的计票依据。 */
export type FrozenVotingBasis = {
  capturedAt: string; pollIds: string[]; hasWeightField: boolean;
  procedureType?: unknown; votingSettings?: unknown; employeeTotalAmount?: unknown; voters: FrozenVoter[];
};

export type TallyWeight = { weight: number; securedOnly?: true; groups?: ReorgVotingShares };
export type TallyDifference = {
  subject: string; name: string;
  /** 投票时写入选票的权重。 */
  recorded?: number;
  /** 本次计票采用的权重。缺省表示不在计票名册中。 */
  counted?: TallyWeight;
  /** 当前债权数据对应的权重。缺省表示已不在名册中。 */
  current?: TallyWeight;
};
export const TALLY_NOTICE_KINDS = ["snapshot", "snapshot_changed", "weight_changed", "corrected", "corrected_snapshot"] as const;
export type TallyNotice = {
  kind: typeof TALLY_NOTICE_KINDS[number]; tallyNoticeText: string; capturedAt?: string; differences: TallyDifference[];
  /** 归档只保留部分明细时的总人数。 */
  differenceTotal?: number;
  /** 归档后更正过的会议：更正时间，以及该议题是否有归档后补录的线下票。 */
  correctedAt?: string; offlineBackfilled?: true;
};
export const tallyNoticeZh: Record<TallyNotice["kind"], string> = {
  snapshot: "计票按到期前快照",
  snapshot_changed: "计票按到期前快照，之后债权数据有变更",
  weight_changed: "计票权重与投票时记录的权重不同，计票结果未作改动",
  corrected: "结果已更正",
  corrected_snapshot: "结果已更正，已偏离到期前快照",
};

export type TallyPoll = RosterVotingPoll & { weighted?: boolean };
export type RosterMeetingTally = Omit<RosterMeetingVoting, "evaluations"> & {
  evaluations: RosterMeetingVoting["evaluations"];
  notices: Map<string, TallyNotice>;
  /** 使用快照计票的议题，不受当前计票设置影响。 */
  frozenPolls: ReadonlySet<string>;
};

/** 快照没有覆盖的设置不能在事后补上；同意选项和职代会线下票属于表决记录，允许补录。 */
function frozenSettings(basis: FrozenVotingBasis, current: RosterVotingSettings): RosterVotingSettings {
  const frozen = rosterVotingSettingsSchema.safeParse(basis.votingSettings).data ?? {};
  return {
    threshold: frozen.threshold, totalAttendees: frozen.totalAttendees, totalUnsecuredWeight: frozen.totalUnsecuredWeight, groups: frozen.groups,
    approveKeys: { ...current.approveKeys, ...frozen.approveKeys },
    employeeOfflineBallots: current.employeeOfflineBallots ?? frozen.employeeOfflineBallots,
  };
}

/** 首次归档采用的人员、权重和规则。归档后据此重算，结果不随名册和设置变化。 */
export type ArchivedTallyBasis = {
  version: 1; cutoff: number; threshold: ResolutionThresholdKind; settings: RosterVotingSettings;
  hasWeightField: boolean; employeeTotalAmount?: unknown; procedureType?: unknown; votingSettings?: unknown; voters: FrozenVoter[];
  /** 出席按人员编号记录：先是 voters 的顺序，再是 others。 */
  others: string[]; joined: Record<string, number[]>;
  /** 归档时使用的到期前快照份数，用于核对。 */
  frozenCount: number;
  /** 由更正记录推算得出，不写入首次归档的依据。 */
  correction?: AppliedCorrection;
};
export type AppliedCorrection = {
  version: number; correctedAt: string;
  /** 有归档后补录线下票的议题。 */
  offlinePolls: string[];
  /** 更正时增加或改过出席状态的人员，签到归档需要列出。 */
  people: { subject: string; name: string }[];
};

export function captureArchivedTally(input: {
  source: RosterVotingSource & { procedureType?: unknown; votingSettings?: unknown }; polls: readonly TallyPoll[]; frozenCount: number;
  threshold: ResolutionThresholdKind; settings?: RosterVotingSettings; cutoff: number;
}): ArchivedTallyBasis {
  const { source, polls } = input;
  const claimFor = createCaseClaimResolver(source);
  const voters = source.rows.map((row): FrozenVoter => {
    const claim = claimFor(row);
    return { subject: String(row.id), name: typeof row.name === "string" ? row.name : row.name == null ? undefined : String(row.name),
      votingWeight: row.voting_weight == null ? undefined : String(row.voting_weight), groups: row.reorg_group_summary,
      ...(row.employee_only ? { employeeOnly: true } : {}),
      ...(claim ? { claim: { ...claim, unsecuredWeight: String(claim.unsecuredWeight) } } : {}) };
  });
  const position = new Map(voters.map(({ subject }, index) => [subject, index]));
  const others: string[] = [];
  const joined = Object.fromEntries(polls.map((poll) => [poll.id, poll.joinedSubjects.map((subject) => {
    let index = position.get(subject);
    if (index === undefined) {
      index = voters.length + others.push(subject) - 1;
      position.set(subject, index);
    }
    return index;
  })]));
  const { employeeTotalAmount } = source;
  return { version: 1, cutoff: input.cutoff, threshold: input.threshold, settings: input.settings ?? {}, hasWeightField: source.hasWeightField,
    employeeTotalAmount: employeeTotalAmount == null ? undefined : String(employeeTotalAmount),
    procedureType: source.procedureType, votingSettings: source.votingSettings, voters, others, joined, frozenCount: input.frozenCount };
}

/** 出席人员恢复为首次归档时的名单。 */
export function restoreJoinedSubjects<T extends TallyPoll>(basis: ArchivedTallyBasis, polls: readonly T[]): T[] {
  const subjectAt = (index: number) => basis.voters[index]?.subject ?? basis.others[index - basis.voters.length];
  return polls.map((poll) => ({ ...poll,
    joinedSubjects: (basis.joined[poll.id] ?? []).map(subjectAt).filter((subject): subject is string => subject !== undefined) }));
}

/** 按归档依据计票。更正过的会议，依据和快照都已套用更正。 */
export function buildArchivedMeetingTally(basis: ArchivedTallyBasis, frozen: readonly FrozenVotingBasis[], polls: readonly TallyPoll[]): RosterMeetingTally {
  const resolvedClaims = new Map<string, CaseUnsecuredVotingWeight>();
  const rows = basis.voters.map((voter): RosterVotingRow => {
    const claim = restoredClaim(voter.claim);
    if (claim) resolvedClaims.set(voter.subject, claim);
    return { id: voter.subject, name: voter.name, voting_weight: voter.votingWeight, reorg_group_summary: voter.groups, employee_only: voter.employeeOnly };
  });
  const tally = buildRosterMeetingTally({ rows, hasWeightField: basis.hasWeightField, employeeTotalAmount: basis.employeeTotalAmount, resolvedClaims },
    frozen, restoreJoinedSubjects(basis, polls), basis.threshold, basis.settings);
  const { correction } = basis;
  if (!correction) return tally;
  const notices = new Map(polls.map(({ id }): [string, TallyNotice] => {
    const noted = tally.notices.get(id);
    const kind = tally.frozenPolls.has(id) ? "corrected_snapshot" : "corrected";
    return [id, { ...noted, kind, tallyNoticeText: tallyNoticeZh[kind], differences: noted?.differences ?? [],
      correctedAt: correction.correctedAt, ...(correction.offlinePolls.includes(id) ? { offlineBackfilled: true as const } : {}) }];
  }));
  return { ...tally, notices };
}

/** 旧归档只保存了判定结果，没有保存计票依据。 */
export type ArchivedEvaluation = RosterMeetingVoting["evaluations"] extends Map<string, infer Evaluation> ? Evaluation : never;
export function readArchivedEvaluation(value: unknown): ArchivedEvaluation | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const found = value as Partial<{ threshold: string; approveKey: string; results: unknown; evaluation: unknown; reorganizationGroups: unknown }>;
  const judged = found.threshold === "reorganization_grouped" ? found.reorganizationGroups : found.evaluation;
  return typeof found.threshold === "string" && typeof found.approveKey === "string" && Array.isArray(found.results) && judged !== null && typeof judged === "object"
    ? value as ArchivedEvaluation : undefined;
}

const restoredClaim = (claim: FrozenVoter["claim"]): CaseUnsecuredVotingWeight | undefined =>
  claim && { ...claim, unsecuredWeight: BigInt(claim.unsecuredWeight) };

/** 快照名册加上续费后才加入并实际投票的人，避免已投的票因不在快照中而失效。 */
function frozenSource(basis: FrozenVotingBasis, current: RosterVotingSource, voters: ReadonlySet<string>): RosterVotingSource {
  const resolvedClaims = new Map<string, CaseUnsecuredVotingWeight>();
  const known = new Set<string>();
  const rows: RosterVotingRow[] = basis.voters.map((voter) => {
    known.add(voter.subject);
    const claim = restoredClaim(voter.claim);
    if (claim) resolvedClaims.set(voter.subject, claim);
    return { id: voter.subject, name: voter.name, voting_weight: voter.votingWeight, reorg_group_summary: voter.groups, employee_only: voter.employeeOnly };
  });
  const claimFor = createCaseClaimResolver(current);
  for (const row of current.rows) {
    const subject = String(row.id);
    if (known.has(subject) || !voters.has(subject)) continue;
    const claim = claimFor(row);
    if (claim) resolvedClaims.set(subject, claim);
    rows.push(row);
  }
  return { rows, hasWeightField: basis.hasWeightField, employeeTotalAmount: basis.employeeTotalAmount, resolvedClaims };
}

function weightReader(voting: RosterMeetingVoting) {
  const grouped = voting.threshold === "reorganization_grouped";
  return (subject: string): TallyWeight | undefined => {
    const weight = voting.weights.get(subject);
    if (weight === undefined) return undefined;
    return {
      weight: fixed4ToNumber(weight),
      ...(voting.securedOnlySubjects.has(subject) ? { securedOnly: true as const } : {}),
      ...(grouped ? { groups: voting.groupsBySubject.get(subject) ?? {} } : {}),
    };
  };
}

/** 分组表决按各组份额计票；其他表决按金额和是否仅有担保债权计票。 */
function sameWeight(left: TallyWeight | undefined, right: TallyWeight | undefined, grouped: boolean) {
  if (!left || !right) return left === right;
  if (grouped) return REORG_VOTING_GROUP_KEYS.every((key) => (left.groups?.[key] ?? 0) === (right.groups?.[key] ?? 0));
  return left.weight === right.weight && left.securedOnly === right.securedOnly;
}

/**
 * 会议计票。有人在到期后投过票的会议，快照所含议题固定按到期前最后一份快照计票，其他议题按当前数据。
 * 权重与投票时或当前数据不同，只附说明和差异，不改变结果。
 */
export function buildRosterMeetingTally(
  current: RosterVotingSource,
  frozen: readonly FrozenVotingBasis[],
  polls: readonly TallyPoll[],
  defaultThreshold: ResolutionThresholdKind,
  settings: RosterVotingSettings = {},
): RosterMeetingTally {
  const live = buildRosterMeetingVoting(current, polls, defaultThreshold, settings);
  const evaluations = new Map(live.evaluations);
  const notices = new Map<string, TallyNotice>();
  const frozenPolls = new Set<string>();
  const basisByPoll = new Map<string, FrozenVotingBasis>();
  // 依据按最近一次使用的先后排列，后一份取代前一份。
  for (const basis of frozen) {
    for (const id of basis.pollIds) basisByPoll.set(id, basis);
  }

  const groups = new Map<FrozenVotingBasis | undefined, TallyPoll[]>();
  for (const poll of polls) {
    const basis = basisByPoll.get(poll.id);
    groups.set(basis, [...groups.get(basis) ?? [], poll]);
  }
  let headline: RosterMeetingVoting = live;
  let headlineAt = -1;
  for (const [basis, covered] of groups) {
    let voting = live;
    if (basis) {
      const voters = new Set(covered.flatMap(({ ballots }) => ballots.map(({ subject }) => subject)));
      voting = buildRosterMeetingVoting(frozenSource(basis, current, voters), polls,
        defaultResolutionThreshold(basis.procedureType), frozenSettings(basis, settings));
      const order = frozen.indexOf(basis);
      if (order > headlineAt) { headline = voting; headlineAt = order; }
      for (const { id } of covered) {
        frozenPolls.add(id);
        evaluations.set(id, voting.evaluations.get(id)!);
      }
    }
    const grouped = voting.threshold === "reorganization_grouped";
    // 当前数据按同一口径重算，避免把计票口径设置的差异当作债权变更。
    const now = basis ? buildRosterMeetingVoting(current, [], voting.threshold) : live;
    const counted = weightReader(voting), latest = weightReader(now);
    const nameOf = (subject: string, fallback = subject) => voting.namesBySubject.get(subject) ?? now.namesBySubject.get(subject) ?? fallback;
    const changed = basis ? [...new Set([...voting.weights.keys(), ...now.weights.keys()])]
      .filter((subject) => !sameWeight(counted(subject), latest(subject), grouped)) : [];

    for (const poll of covered) {
      const ballots = new Map(poll.ballots.map((ballot) => [ballot.subject, ballot]));
      const recordedOf = (subject: string) => {
        const ballot = ballots.get(subject);
        return poll.weighted && ballot ? fixed4ToNumber(scaleFixed4(ballot.weight)) : undefined;
      };
      const subjects = new Set(changed);
      for (const subject of ballots.keys()) {
        const recorded = recordedOf(subject);
        // 分组份额没有写入选票，以名册权重列判断投票后是否有变化。
        const basisWeight = grouped ? fixed4ToNumber(voting.rowWeights.get(subject) ?? 0n) : counted(subject)?.weight ?? 0;
        if (recorded !== undefined && recorded !== basisWeight) subjects.add(subject);
      }
      if (!basis && !subjects.size) continue;
      const kind = !basis ? "weight_changed" : changed.length ? "snapshot_changed" : "snapshot";
      notices.set(poll.id, {
        kind, tallyNoticeText: tallyNoticeZh[kind], ...(basis ? { capturedAt: basis.capturedAt } : {}),
        differences: [...subjects].map((subject) => {
          const recorded = recordedOf(subject), used = counted(subject), present = latest(subject);
          return { subject, name: nameOf(subject, ballots.get(subject)?.name), ...(recorded === undefined ? {} : { recorded }),
            ...(used ? { counted: used } : {}), ...(present ? { current: present } : {}) };
        }),
      });
    }
  }
  return { ...headline, evaluations, notices, frozenPolls };
}

/** 参会人在快照计票议题中的表决权口径。不在快照中时返回 undefined，由当前口径处理。 */
export function frozenVoterStanding(basis: Pick<FrozenVotingBasis, "voters" | "procedureType" | "votingSettings" | "hasWeightField">, subject: string): VoterStanding | undefined {
  const voter = basis.voters.find((entry) => entry.subject === subject);
  return voter && describeVoterStanding({
    procedureType: basis.procedureType, votingSettings: basis.votingSettings, hasWeightField: basis.hasWeightField,
    votingWeight: basis.hasWeightField ? voter.votingWeight : 0, groupSummary: voter.groups,
    caseClaim: restoredClaim(voter.claim), employeeOnly: voter.employeeOnly === true,
  });
}

/** 归档与计票在同一事务写入，差异明细需有上限，避免大名册撑破单次写入限额。 */
export const MAX_ARCHIVED_DIFFERENCES = 5_000;

/** 供归档保存的说明：一场会议合计不超过上限，已投票的人优先保留。 */
export function archivableTallyNotices(notices: ReadonlyMap<string, TallyNotice>, limit = MAX_ARCHIVED_DIFFERENCES): Map<string, TallyNotice> {
  const share = Math.floor(limit / Math.max(1, notices.size));
  return new Map([...notices].map(([id, notice]) => {
    if (notice.differences.length <= share) return [id, notice];
    const ordered = [...notice.differences].sort((left, right) => Number(right.recorded !== undefined) - Number(left.recorded !== undefined));
    return [id, { ...notice, differences: ordered.slice(0, share), differenceTotal: notice.differences.length }];
  }));
}

/** 归档中保存的说明。旧归档没有此字段。 */
export function readTallyNotice(value: unknown): TallyNotice | undefined {
  if (value === null || typeof value !== "object" || !("tallyNotice" in value)) return undefined;
  const notice = value.tallyNotice as Partial<TallyNotice> | null | undefined;
  return notice && TALLY_NOTICE_KINDS.some((kind) => kind === notice.kind) && Array.isArray(notice.differences) ? notice as TallyNotice : undefined;
}
