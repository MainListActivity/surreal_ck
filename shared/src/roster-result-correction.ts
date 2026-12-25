import { z } from "zod";
import { employeeOfflineBallotSchema, rosterVotingSettingsSchema, type RosterVotingSettings } from "./roster-meeting-voting";
import {
  buildArchivedMeetingTally, type AppliedCorrection, type ArchivedEvaluation, type ArchivedTallyBasis, type FrozenVoter, type FrozenVotingBasis,
  type RosterMeetingTally, type TallyPoll, type TallyWeight,
} from "./roster-meeting-tally";
import {
  fixed4ToNumber, REORG_VOTING_GROUP_KEYS, RESOLUTION_THRESHOLD_KINDS, scaleFixed4,
  type EmployeeOfflineBallot, type ReorganizationGroupedEvaluation, type ReorgVotingGroupKey, type ReorgVotingGroupResult, type ResolutionThresholdKind,
} from "./roster-polls";

/** 归档后更正计票依据。只能改人员、权重、规则和补录的线下票，不含任何投票选择。 */
const MAX_AMOUNT = 1e14;
export const MAX_CORRECTED_PEOPLE = 500;
const amount = z.number().nonnegative().max(MAX_AMOUNT);
const count = z.int().nonnegative().max(1_000_000);
const key = z.string().min(1).max(200);
const voterChangeSchema = z.strictObject({
  action: z.enum(["add", "change", "remove"]),
  /** 新增未参会的人员时留空，由服务端编号。 */
  subject: key.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  weight: amount.optional(),
  securedOnly: z.boolean().optional(),
  groups: z.partialRecord(z.enum(REORG_VOTING_GROUP_KEYS), amount).optional(),
  attended: z.boolean().optional(),
});
export const resultCorrectionChangesSchema = z.strictObject({
  voters: z.array(voterChangeSchema).max(MAX_CORRECTED_PEOPLE).optional(),
  /** null 表示取消人工核定，恢复按名册计算。 */
  rules: z.strictObject({
    threshold: z.enum(RESOLUTION_THRESHOLD_KINDS).optional(),
    totalAttendees: count.nullable().optional(),
    totalUnsecuredWeight: amount.nullable().optional(),
    groups: z.partialRecord(z.enum(REORG_VOTING_GROUP_KEYS), z.strictObject({
      totalAttendees: count.nullable().optional(), totalAmount: amount.nullable().optional(),
    })).optional(),
    approveKeys: z.record(key, key).optional(),
  }).optional(),
  /** null 表示撤销补录。 */
  offlineBallots: z.record(key, employeeOfflineBallotSchema.nullable()).optional(),
});
export type ResultCorrectionChanges = z.infer<typeof resultCorrectionChangesSchema>;
export type CorrectedVoterChange = NonNullable<ResultCorrectionChanges["voters"]>[number];
export const correctionReasonSchema = z.string().trim().min(1).max(2000);

export type SavedCorrection = { version: number; correctedAt: string; changes: ResultCorrectionChanges };
export type CorrectableTally = { basis: ArchivedTallyBasis; frozen: readonly FrozenVotingBasis[] };

export const RESULT_CORRECTION_PROBLEMS = {
  unknown_person: "要更正的人员不在本场会议的计票名册中",
  duplicate_person: "同一人员只能更正一次，或该人员已在计票名册中",
  name_required: "新增人员须填写姓名",
  nothing_for_person: "请填写该人员需要更正的内容",
  remove_only: "移出的人员不能同时修改其他内容",
  secured_with_weight: "仅有担保债权的人员，表决权金额应为 0",
  employee_weight: "职工债权人只能更正职工组份额，不能填写普通表决权金额",
  voted_absent: "该人员已投票，不能改为未出席",
  unknown_poll: "议题不存在或不属于本场会议",
  unknown_option: "同意选项不属于该议题",
  offline_not_allowed: "只有重整计划分组表决的议题可以补录职工组线下票",
  offline_missing: "该议题没有可撤销的线下票",
  unchanged: "提交的内容与当前结果的依据相同，无需更正",
} as const;
export type ResultCorrectionProblem = keyof typeof RESULT_CORRECTION_PROBLEMS;
export class ResultCorrectionError extends Error {
  constructor(readonly problem: ResultCorrectionProblem) { super(RESULT_CORRECTION_PROBLEMS[problem]); }
}
const refuse = (problem: ResultCorrectionProblem): never => { throw new ResultCorrectionError(problem); };

const roundAmount = (value: number) => fixed4ToNumber(scaleFixed4(value));

function correctVoter(voter: FrozenVoter, change: CorrectedVoterChange, hasWeightField: boolean): FrozenVoter {
  const next = { ...voter };
  if (change.groups) next.groups = Object.fromEntries(Object.entries(change.groups).filter(([, share]) => share > 0).map(([group, share]) => [group, roundAmount(share)]));
  if (change.weight === undefined && change.securedOnly === undefined) return next;
  if (voter.employeeOnly) return refuse("employee_weight");
  const securedOnly = change.securedOnly ?? false;
  if (securedOnly && (change.weight ?? 0) > 0) return refuse("secured_with_weight");
  const weight = securedOnly ? 0 : change.weight ?? (voter.claim ? fixed4ToNumber(BigInt(voter.claim.unsecuredWeight)) : Number(voter.votingWeight ?? 0));
  // 没有权重列的名册只能按核定债权额计票。
  if (voter.claim || securedOnly || !hasWeightField) {
    next.claim = { approved: true, unsecuredWeight: String(scaleFixed4(weight)), usedTemporaryWeight: voter.claim?.usedTemporaryWeight ?? false,
      hasSecuredClaim: securedOnly || (voter.claim?.hasSecuredClaim ?? false), securedOnly };
  }
  // 分组表决用名册权重核对投票时的记录，两处须一致。
  if (hasWeightField) next.votingWeight = String(roundAmount(weight));
  return next;
}

function correctVoters(voters: readonly FrozenVoter[], hasWeightField: boolean, changes: readonly (CorrectedVoterChange & { subject: string })[]) {
  const bySubject = new Map(changes.map((change) => [change.subject, change]));
  const kept = voters.flatMap((voter) => {
    const change = bySubject.get(voter.subject);
    if (!change) return [voter];
    return change.action === "remove" ? [] : [correctVoter(voter, change, hasWeightField)];
  });
  const added = changes.filter(({ action }) => action === "add")
    .map((change) => correctVoter({ subject: change.subject, name: change.name }, change, hasWeightField));
  return [...kept, ...added];
}

function correctSettings(current: RosterVotingSettings, { rules, offlineBallots }: ResultCorrectionChanges): RosterVotingSettings {
  const next: RosterVotingSettings = { ...current };
  if (rules?.threshold) next.threshold = rules.threshold;
  if (rules?.totalAttendees !== undefined) next.totalAttendees = rules.totalAttendees ?? undefined;
  if (rules?.totalUnsecuredWeight !== undefined) next.totalUnsecuredWeight = rules.totalUnsecuredWeight ?? undefined;
  for (const [group, patch] of Object.entries(rules?.groups ?? {})) {
    const merged = { ...next.groups?.[group as ReorgVotingGroupKey] };
    if (patch.totalAttendees !== undefined) merged.totalAttendees = patch.totalAttendees ?? undefined;
    if (patch.totalAmount !== undefined) merged.totalAmount = patch.totalAmount ?? undefined;
    next.groups = { ...next.groups, [group]: merged };
  }
  if (rules?.approveKeys) next.approveKeys = { ...next.approveKeys, ...rules.approveKeys };
  if (offlineBallots) {
    const entries = new Map(Object.entries(next.employeeOfflineBallots ?? {}));
    for (const [poll, entry] of Object.entries(offlineBallots)) {
      if (entry) entries.set(poll, entry); else entries.delete(poll);
    }
    next.employeeOfflineBallots = Object.fromEntries(entries);
  }
  return next;
}

/** 全部议题的计票依据都套用同一份更正。没有改到的人员和规则保持原样。 */
function applyChanges({ basis, frozen }: CorrectableTally, { version, correctedAt, changes }: SavedCorrection): CorrectableTally {
  const voters = (changes.voters ?? []).map((change) => ({ ...change, subject: change.subject! }));
  const nextVoters = correctVoters(basis.voters, basis.hasWeightField, voters);
  // 出席名单按序号保存，人员增减后须重新编号。
  const attendance = voters.filter(({ attended }) => attended !== undefined);
  const present = attendance.filter(({ attended }) => attended).map(({ subject }) => subject);
  const absent = new Set(attendance.filter(({ attended }) => !attended).map(({ subject }) => subject));
  const position = new Map(nextVoters.map(({ subject }, index) => [subject, index]));
  const others: string[] = [];
  const joined = Object.fromEntries(Object.entries(basis.joined).map(([poll, indexes]) => {
    const subjects = indexes.map((index) => basis.voters[index]?.subject ?? basis.others[index - basis.voters.length])
      .filter((subject): subject is string => subject !== undefined && !absent.has(subject));
    return [poll, [...new Set([...subjects, ...present])].map((subject) => {
      let index = position.get(subject);
      if (index === undefined) {
        index = nextVoters.length + others.push(subject) - 1;
        position.set(subject, index);
      }
      return index;
    })];
  }));
  const settings = correctSettings(basis.settings, changes);
  const names = new Map(basis.voters.map(({ subject, name }) => [subject, name]));
  const people = new Map((basis.correction?.people ?? []).map((person) => [person.subject, person]));
  for (const { subject, name, action, attended } of voters) {
    if (action === "add" || attended !== undefined) people.set(subject, { subject, name: name ?? names.get(subject) ?? people.get(subject)?.name ?? "" });
  }
  const offlinePolls = new Set(basis.correction?.offlinePolls);
  for (const [poll, entry] of Object.entries(changes.offlineBallots ?? {})) {
    if (entry) offlinePolls.add(poll); else offlinePolls.delete(poll);
  }
  const correction: AppliedCorrection = { version, correctedAt, offlinePolls: [...offlinePolls], people: [...people.values()] };
  return {
    basis: { ...basis, voters: nextVoters, others, joined, settings, votingSettings: settings, correction },
    frozen: frozen.map((snapshot) => ({ ...snapshot, voters: correctVoters(snapshot.voters, snapshot.hasWeightField, voters),
      votingSettings: correctSettings(rosterVotingSettingsSchema.safeParse(snapshot.votingSettings).data ?? {}, changes) })),
  };
}

export function applyResultCorrections(original: CorrectableTally, corrections: readonly SavedCorrection[]): CorrectableTally {
  return corrections.reduce(applyChanges, original);
}

const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left < right ? -1 : 1).map(([name, entry]) => [name, sorted(entry)]))
    : value;
/** 计票依据的固定文本，不含更正时间等说明。用于核对是否有实际改动，以及读回时是否一致。 */
export function correctableContent({ basis: { correction: _correction, votingSettings: _raw, ...basis }, frozen }: CorrectableTally): string {
  return JSON.stringify(sorted(JSON.parse(JSON.stringify({ basis, frozen: frozen.map((snapshot) => ({ ...snapshot,
    votingSettings: rosterVotingSettingsSchema.safeParse(snapshot.votingSettings).data ?? {} })) }))));
}

export type CorrectedGroupSummary = Pick<ReorgVotingGroupResult, "key" | "approveCount" | "approveAmount" | "totalAttendees" | "totalAmount" | "status">;
export type CorrectedPollSummary = {
  threshold: ResolutionThresholdKind; approveKey: string;
  outcome: "passed" | "failed" | "pending"; groupOutcome?: ReorganizationGroupedEvaluation["status"];
  results: { key: string; label: string; count: number; weight: number }[];
  /** 分组表决的人数和金额见 groups。 */
  basis?: { approveCount: number; approveWeight: number; totalAttendees: number; totalUnsecuredWeight: number };
  groups?: CorrectedGroupSummary[];
  offline?: EmployeeOfflineBallot;
};
export type CorrectedPoll = { id: string; title: string; before: CorrectedPollSummary; after: CorrectedPollSummary; snapshot?: true };
export type CorrectedPersonState = TallyWeight & { attended: boolean };
export type CorrectedPerson = { subject: string; name: string; before?: CorrectedPersonState; after?: CorrectedPersonState };
export type ResultCorrectionOutcome = {
  /** 套用后的完整内容，与人员编号一起固定下来。 */
  changes: ResultCorrectionChanges; polls: CorrectedPoll[]; people: CorrectedPerson[]; offlineBackfilled: string[];
};

function summarize(evaluation: ArchivedEvaluation): CorrectedPollSummary {
  const shared = { threshold: evaluation.threshold, approveKey: evaluation.approveKey,
    results: evaluation.results.map(({ key: option, label, count: votes, weight }) => ({ key: option, label, count: votes, weight })) };
  if (evaluation.threshold === "reorganization_grouped") {
    const grouped = evaluation.reorganizationGroups;
    return { ...shared, groupOutcome: grouped?.status ?? "basis_insufficient",
      outcome: !grouped || grouped.status === "basis_insufficient" ? "pending" : grouped.status === "all_passed" ? "passed" : "failed",
      groups: (grouped?.groups ?? []).map(({ key: group, approveCount, approveAmount, totalAttendees, totalAmount, status }) =>
        ({ key: group, approveCount, approveAmount, totalAttendees, totalAmount, status })),
      ...(evaluation.employeeOfflineBallot ? { offline: evaluation.employeeOfflineBallot } : {}) };
  }
  const { approveCount, approveWeight, totalAttendees, totalUnsecuredWeight, basisInsufficient, passed } = evaluation.evaluation;
  return { ...shared, outcome: basisInsufficient ? "pending" : passed ? "passed" : "failed",
    basis: { approveCount, approveWeight, totalAttendees, totalUnsecuredWeight } };
}

function personState(tally: RosterMeetingTally, attended: ReadonlySet<string>, subject: string): CorrectedPersonState | undefined {
  const weight = tally.weights.get(subject);
  if (weight === undefined) return undefined;
  return { attended: attended.has(subject), weight: fixed4ToNumber(weight),
    ...(tally.securedOnlySubjects.has(subject) ? { securedOnly: true as const } : {}),
    ...(tally.threshold === "reorganization_grouped" ? { groups: tally.groupsBySubject.get(subject) ?? {} } : {}) };
}

function attendees(basis: ArchivedTallyBasis, polls: readonly TallyPoll[]) {
  const found = new Set(polls.flatMap(({ ballots }) => ballots.map(({ subject }) => subject)));
  for (const indexes of Object.values(basis.joined)) {
    for (const index of indexes) {
      const subject = basis.voters[index]?.subject ?? basis.others[index - basis.voters.length];
      if (subject !== undefined) found.add(subject);
    }
  }
  return found;
}

/** 核对更正内容并算出更正前后的结果。不合规时抛出 ResultCorrectionError。 */
export function planResultCorrection(current: CorrectableTally, polls: readonly TallyPoll[], requested: ResultCorrectionChanges, version: number, correctedAt: string)
: { next: CorrectableTally; outcome: ResultCorrectionOutcome } {
  const { basis, frozen } = current;
  const known = new Set([basis, ...frozen].flatMap(({ voters }) => voters.map(({ subject }) => subject)));
  const voted = new Map(polls.flatMap(({ ballots }) => ballots.map(({ subject, name }) => [subject, name] as const)));
  const presentBefore = attendees(basis, polls);
  const seen = new Set<string>();
  const voters = (requested.voters ?? []).map((change, index) => {
    // 归档时不在名册但参过会的人沿用原编号，其已投的票按新权重计入。
    const subject = change.subject ?? (change.action === "add" ? `correction:${version}:${index + 1}` : refuse("unknown_person"));
    if (seen.has(subject)) return refuse("duplicate_person");
    seen.add(subject);
    const { name, weight, securedOnly, groups, attended } = change;
    if (change.action === "add") {
      if (known.has(subject)) return refuse("duplicate_person");
      if (change.subject && !presentBefore.has(subject)) return refuse("unknown_person");
      if (!name && !voted.get(subject)) return refuse("name_required");
    } else {
      if (!known.has(subject)) return refuse("unknown_person");
      const empty = weight === undefined && securedOnly === undefined && groups === undefined && attended === undefined;
      if (change.action === "change" && empty) return refuse("nothing_for_person");
      if (change.action === "remove" && !empty) return refuse("remove_only");
    }
    if (attended === false && voted.has(subject)) return refuse("voted_absent");
    return { ...change, subject, ...(change.action === "add" ? { name: name ?? voted.get(subject) } : { name: undefined }) };
  });
  const byId = new Map(polls.map((poll) => [poll.id, poll]));
  for (const [poll, option] of Object.entries(requested.rules?.approveKeys ?? {})) {
    if (!byId.has(poll)) refuse("unknown_poll");
    if (!byId.get(poll)!.results.some(({ key: known }) => known === option)) refuse("unknown_option");
  }
  const changes = JSON.parse(JSON.stringify({ ...requested, voters: voters.length ? voters : undefined })) as ResultCorrectionChanges;
  const next = applyChanges(current, { version, correctedAt, changes });
  if (correctableContent(current) === correctableContent(next)) refuse("unchanged");

  const before = buildArchivedMeetingTally(basis, frozen, polls);
  const after = buildArchivedMeetingTally(next.basis, next.frozen, polls);
  for (const [poll, entry] of Object.entries(changes.offlineBallots ?? {})) {
    if (!byId.has(poll)) refuse("unknown_poll");
    const [was, now] = [before.evaluations.get(poll)!, after.evaluations.get(poll)!];
    if (entry && now.threshold !== "reorganization_grouped") refuse("offline_not_allowed");
    if (!entry && !(was.threshold === "reorganization_grouped" && was.employeeOfflineBallot)) refuse("offline_missing");
  }
  const presentAfter = attendees(next.basis, polls);
  return { next, outcome: {
    changes,
    polls: polls.map(({ id, title }) => ({ id, title, before: summarize(before.evaluations.get(id)!), after: summarize(after.evaluations.get(id)!),
      ...(after.frozenPolls.has(id) ? { snapshot: true as const } : {}) })),
    people: voters.map(({ subject, name }) => {
      const [was, now] = [personState(before, presentBefore, subject), personState(after, presentAfter, subject)];
      return { subject, name: name ?? before.namesBySubject.get(subject) ?? after.namesBySubject.get(subject) ?? subject,
        ...(was ? { before: was } : {}), ...(now ? { after: now } : {}) };
    }),
    offlineBackfilled: Object.entries(changes.offlineBallots ?? {}).flatMap(([poll, entry]) => entry ? [poll] : []),
  } };
}

/** 管理员查看的一个更正版本。首次归档为第 1 版。 */
export type ResultCorrectionVersion = ResultCorrectionOutcome & {
  version: number; correctedAt: string; correctedBy: string; correctedByName: string; reason: string;
  /** 另存的更正记录。会议没有存证包时缺省。 */
  evidence?: { recorded: boolean; root?: string;
    /** 存证包已开始删除：complete 为包和更正记录都已删除，incomplete 为需要重新执行删除。 */
    deletion?: "incomplete" | "complete" };
};
export type ResultCorrectionPreview = Omit<ResultCorrectionOutcome, "changes"> & { baseVersion: number; digest: string };
