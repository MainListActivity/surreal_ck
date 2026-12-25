import { fixed4ToNumber, resolutionNoticeZh, type EmployeeOfflineBallot, type ReorgVotingGroupKey, type ReorgVotingShares, type ResolutionThresholdKind } from "@surreal-ck/shared/roster-polls";
import { rosterVotingSettingsSchema, type RosterVotingSettings } from "@surreal-ck/shared/roster-meeting-voting";
import type { ArchivedTallyBasis, FrozenVotingBasis, RosterMeetingTally } from "@surreal-ck/shared/roster-meeting-tally";
import type { CorrectedVoterChange, ResultCorrectionChanges } from "@surreal-ck/shared/roster-result-correction";
import type { ManagedCreditorAnnouncement } from "@surreal-ck/shared/creditor-announcements";
import type { RosterPollResult } from "./roster-polls";

type PersonFields = { weight?: number; securedOnly: boolean; attended: boolean; groups: ReorgVotingShares };
/** 可更正的人员。listed 为 false 表示参过会但归档时不在计票名册。 */
export type CorrectablePerson = PersonFields & { subject: string; name: string; listed: boolean; voted: boolean };
export type PersonEdit = PersonFields & { key: number; subject?: string; name: string; remove: boolean; original?: CorrectablePerson };
type RuleFields = { threshold: ResolutionThresholdKind; totalAttendees?: number; totalUnsecuredWeight?: number;
  groups: Partial<Record<ReorgVotingGroupKey, { totalAttendees?: number; totalAmount?: number }>>; approveKeys: Record<string, string> };
export type OfflineEdit = { action: "set"; entry: Partial<EmployeeOfflineBallot> } | { action: "remove" };
export type CorrectionForm = { people: PersonEdit[]; rules: RuleFields; offline: Record<string, OfflineEdit> };

export function correctablePeople(tally: RosterMeetingTally, basis: ArchivedTallyBasis, polls: readonly RosterPollResult[]): CorrectablePerson[] {
  const voted = new Map(polls.flatMap(({ ballots }) => ballots.map(({ subject, name }) => [subject, name] as const)));
  const attended = new Set(voted.keys());
  for (const indexes of Object.values(basis.joined)) {
    for (const index of indexes) {
      const subject = basis.voters[index]?.subject ?? basis.others[index - basis.voters.length];
      if (subject !== undefined) attended.add(subject);
    }
  }
  const listed = [...tally.weights].map(([subject, weight]): CorrectablePerson => ({
    subject, name: tally.namesBySubject.get(subject) ?? subject, listed: true, voted: voted.has(subject), attended: attended.has(subject),
    weight: fixed4ToNumber(weight), securedOnly: tally.securedOnlySubjects.has(subject), groups: tally.groupsBySubject.get(subject) ?? {},
  }));
  const outside = [...attended].filter((subject) => !tally.weights.has(subject)).map((subject): CorrectablePerson => ({
    subject, name: voted.get(subject) ?? subject, listed: false, voted: voted.has(subject), attended: true, weight: undefined, securedOnly: false, groups: {},
  }));
  return [...outside, ...listed];
}

export function currentRules(tally: RosterMeetingTally, basis: ArchivedTallyBasis, frozen: readonly FrozenVotingBasis[]): RuleFields {
  // 按快照计票的会议以最近一份快照的规则为准。
  const latest = frozen.at(-1);
  const settings: RosterVotingSettings = latest ? rosterVotingSettingsSchema.safeParse(latest.votingSettings).data ?? {} : basis.settings;
  return { threshold: tally.threshold, totalAttendees: settings.totalAttendees, totalUnsecuredWeight: settings.totalUnsecuredWeight,
    groups: structuredClone(settings.groups ?? {}), approveKeys: Object.fromEntries([...tally.evaluations].map(([id, { approveKey }]) => [id, approveKey])) };
}

const finite = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const sameShares = (left: ReorgVotingShares, right: ReorgVotingShares) =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])].every((group) => (finite(left[group as ReorgVotingGroupKey]) ?? 0) === (right[group as ReorgVotingGroupKey] ?? 0));
const shares = (groups: ReorgVotingShares) => Object.fromEntries(Object.entries(groups).filter(([, share]) => finite(share)));

/** 只提交与当前结果不同的内容，未改动的项目不发送。 */
export function correctionChanges(form: CorrectionForm, rules: RuleFields): ResultCorrectionChanges {
  const voters = form.people.flatMap((person): CorrectedVoterChange[] => {
    const { original } = person;
    if (person.remove) return original?.listed ? [{ action: "remove", subject: original.subject }] : [];
    const weight = finite(person.weight);
    if (!original?.listed) {
      return [{ action: "add", ...(original ? { subject: original.subject } : {}), ...(person.name.trim() ? { name: person.name.trim() } : {}),
        ...(person.securedOnly ? { securedOnly: true } : weight === undefined ? {} : { weight }),
        ...(Object.keys(shares(person.groups)).length ? { groups: shares(person.groups) } : {}),
        ...(original && person.attended === original.attended ? {} : { attended: person.attended }) }];
    }
    const change: CorrectedVoterChange = { action: "change", subject: original.subject,
      ...(person.securedOnly !== original.securedOnly ? { securedOnly: person.securedOnly } : {}),
      ...(!person.securedOnly && weight !== undefined && (weight !== original.weight || person.securedOnly !== original.securedOnly) ? { weight } : {}),
      ...(sameShares(person.groups, original.groups) ? {} : { groups: shares(person.groups) }),
      ...(person.attended === original.attended ? {} : { attended: person.attended }) };
    return Object.keys(change).length > 2 ? [change] : [];
  });
  const changed = <T,>(next: T | undefined, before: T | undefined) => next === before ? undefined : next ?? null;
  const groups = Object.fromEntries(Object.keys({ ...form.rules.groups, ...rules.groups }).flatMap((key) => {
    const group = key as ReorgVotingGroupKey;
    const totalAttendees = changed(finite(form.rules.groups[group]?.totalAttendees), rules.groups[group]?.totalAttendees);
    const totalAmount = changed(finite(form.rules.groups[group]?.totalAmount), rules.groups[group]?.totalAmount);
    return totalAttendees === undefined && totalAmount === undefined ? [] : [[group, {
      ...(totalAttendees === undefined ? {} : { totalAttendees }), ...(totalAmount === undefined ? {} : { totalAmount }) }]];
  }));
  const approveKeys = Object.fromEntries(Object.entries(form.rules.approveKeys).filter(([poll, option]) => rules.approveKeys[poll] !== option));
  const totalAttendees = changed(finite(form.rules.totalAttendees), rules.totalAttendees);
  const totalUnsecuredWeight = changed(finite(form.rules.totalUnsecuredWeight), rules.totalUnsecuredWeight);
  const nextRules = {
    ...(form.rules.threshold === rules.threshold ? {} : { threshold: form.rules.threshold }),
    ...(totalAttendees === undefined ? {} : { totalAttendees }), ...(totalUnsecuredWeight === undefined ? {} : { totalUnsecuredWeight }),
    ...(Object.keys(groups).length ? { groups } : {}), ...(Object.keys(approveKeys).length ? { approveKeys } : {}),
  };
  const offline = Object.entries(form.offline).map(([poll, edit]) => [poll, edit.action === "remove" ? null : edit.entry as EmployeeOfflineBallot] as const);
  return { ...(voters.length ? { voters } : {}), ...(Object.keys(nextRules).length ? { rules: nextRules } : {}),
    ...(offline.length ? { offlineBallots: Object.fromEntries(offline) } : {}) };
}

/** 早于更正、仍在公开的本场决议公告。公告没有会议编号，按系统生成的标题或正文中的会议名称识别。 */
export function outdatedAnnouncements(rows: readonly ManagedCreditorAnnouncement[], meetingTitle: string, correctedAt: string, titles: readonly string[] = [resolutionNoticeZh.title(meetingTitle)]) {
  return rows.filter(({ category, status, title, body_markdown, published_at }) => category === "resolution" && status === "published"
    && (titles.includes(title) || (!!meetingTitle.trim() && body_markdown.includes(meetingTitle))) && (!published_at || Date.parse(published_at) < Date.parse(correctedAt)));
}
