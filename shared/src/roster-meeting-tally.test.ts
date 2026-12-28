import { describe, expect, test } from "bun:test";
import { archivableTallyNotices, buildArchivedMeetingTally, buildRosterMeetingTally, captureArchivedTally, readArchivedEvaluation, type ArchivedTallyBasis, frozenVoterStanding, readTallyNotice, type FrozenVotingBasis, type TallyNotice, type TallyPoll } from "./roster-meeting-tally";
import { buildRosterMeetingVoting, type RosterVotingSource } from "./roster-meeting-voting";
import { buildResolutionAnnouncementDraft } from "./roster-polls";

const poll = (id: string, ballots: Array<[string, string, number]>, extra: Partial<TallyPoll> = {}): TallyPoll => ({
  id, title: id, weighted: true, joinedSubjects: ballots.map(([subject]) => subject),
  results: [{ key: "yes", label: "同意", count: 0, weight: 0 }, { key: "no", label: "反对", count: 0, weight: 0 }],
  ballots: ballots.map(([subject, option, weight]) => ({ subject, option, weight, name: subject })), ...extra,
});
const rows = (weights: Record<string, number>) => Object.entries(weights).map(([id, voting_weight]) => ({ id, name: id, voting_weight }));
const basis = (pollIds: string[], weights: Record<string, number>, extra: Partial<FrozenVotingBasis> = {}): FrozenVotingBasis => ({
  capturedAt: "2026-12-01T00:00:00.000Z", pollIds, hasWeightField: true,
  voters: Object.entries(weights).map(([subject, votingWeight]) => ({ subject, name: subject, votingWeight: String(votingWeight) })), ...extra,
});
const weightOf = (tally: ReturnType<typeof buildRosterMeetingTally>, id: string, key = "yes") =>
  tally.evaluations.get(id)?.results.find((result) => result.key === key)?.weight;

describe("会议计票口径", () => {
  test("没有快照依据时结果与原计票完全一致，权重不同只加说明", () => {
    const polls = [poll("p", [["a", "yes", 10], ["b", "no", 20]])];
    const same = { rows: rows({ a: 10, b: 20 }), hasWeightField: true };
    expect(buildRosterMeetingTally(same, [], polls, "special").notices.size).toBe(0);
    const changed = { rows: rows({ a: 90, b: 20 }), hasWeightField: true };
    const tally = buildRosterMeetingTally(changed, [], polls, "special");
    expect(tally.evaluations).toEqual(buildRosterMeetingVoting(changed, polls, "special").evaluations);
    expect(tally.notices.get("p")).toMatchObject({ kind: "weight_changed", differences: [{ subject: "a", recorded: 10, counted: { weight: 90 } }] });
    // 未绑定权重列的选票记录的是人数，不能与债权额比较。
    expect(buildRosterMeetingTally(changed, [], [poll("p", [["a", "yes", 1]], { weighted: false })], "special").notices.size).toBe(0);
  });

  test("快照议题按快照计票，规则和名册一并固定；其他议题按当前数据", () => {
    const frozen = basis(["p"], { a: 10, b: 20 }, { votingSettings: { threshold: "special" } });
    const current = { rows: rows({ a: 900, late: 5 }), hasWeightField: true };
    const polls = [poll("p", [["a", "yes", 10], ["late", "no", 5]]), poll("q", [["a", "yes", 900]])];
    const tally = buildRosterMeetingTally(current, [frozen], polls, "ordinary", { threshold: "ordinary", totalUnsecuredWeight: 1 });
    expect([weightOf(tally, "p"), weightOf(tally, "p", "no"), weightOf(tally, "q")]).toEqual([10, 5, 900]);
    expect(tally.evaluations.get("p")?.threshold).toBe("special");
    expect(tally.evaluations.get("q")?.threshold).toBe("ordinary");
    expect([...tally.frozenPolls]).toEqual(["p"]);
    const notice = tally.notices.get("p")!;
    expect(notice.kind).toBe("snapshot_changed");
    expect(notice.differences.map(({ subject }) => subject).sort()).toEqual(["a", "b"]);
    expect(notice.differences.find(({ subject }) => subject === "b")).toEqual({ subject: "b", name: "b", counted: { weight: 20 } });
    expect(tally.notices.has("q")).toBe(false);
  });

  test("数据没有变化时只注明按快照计票；多份快照取最近使用的一份", () => {
    const polls = [poll("p", [["a", "yes", 10]])];
    const source = { rows: rows({ a: 30 }), hasWeightField: true };
    const later = basis(["p"], { a: 30 }, { capturedAt: "2026-12-03T00:00:00.000Z" });
    const tally = buildRosterMeetingTally(source, [basis(["p"], { a: 10 }), later], polls, "special");
    expect(weightOf(tally, "p")).toBe(30);
    expect(tally.notices.get("p")).toMatchObject({ kind: "snapshot", capturedAt: later.capturedAt, differences: [{ subject: "a", recorded: 10 }] });
    const clean = buildRosterMeetingTally(source, [later], [poll("p", [["a", "yes", 30]])], "special");
    expect(clean.notices.get("p")).toMatchObject({ kind: "snapshot", differences: [] });
  });

  test("重整分组按快照份额计票，份额变化列入差异", () => {
    const frozen = basis(["p"], { a: 10 }, { procedureType: "reorganization" });
    frozen.voters[0]!.groups = { ordinary: 10 };
    const current = { rows: [{ id: "a", name: "a", voting_weight: 10, reorg_group_summary: { ordinary: 70 } }], hasWeightField: true };
    const tally = buildRosterMeetingTally(current, [frozen], [poll("p", [["a", "yes", 10]])], "reorganization_grouped");
    expect(tally.evaluations.get("p")?.threshold).toBe("reorganization_grouped");
    expect(tally.groupsBySubject.get("a")).toEqual({ ordinary: 10 });
    expect(tally.notices.get("p")).toMatchObject({ kind: "snapshot_changed",
      differences: [{ subject: "a", counted: { groups: { ordinary: 10 } }, current: { groups: { ordinary: 70 } } }] });
  });

  test("归档明细有总上限，已投票的人优先保留，并写明总人数", () => {
    const differences = [{ subject: "x", name: "x" }, { subject: "y", name: "y", recorded: 1 }, { subject: "z", name: "z" }];
    const notice: TallyNotice = { kind: "snapshot_changed", tallyNoticeText: "", differences };
    expect(archivableTallyNotices(new Map([["p", notice]]), 1).get("p")).toMatchObject({ differences: [{ subject: "y" }], differenceTotal: 3 });
    expect(archivableTallyNotices(new Map([["p", notice]])).get("p")).toEqual(notice);
  });

  test("回执使用快照中的本户权重；旧归档没有说明", () => {
    const frozen = basis(["p"], { a: 10 });
    expect(frozenVoterStanding(frozen, "a")).toMatchObject({ basis: "amount", votingWeight: 10 });
    expect(frozenVoterStanding(frozen, "b")).toBeUndefined();
    expect(readTallyNotice({ passed: true })).toBeUndefined();
    expect(readTallyNotice({ tallyNotice: { kind: "other", differences: [] } })).toBeUndefined();
  });

  test("首次归档的依据往返保存后重算，结果与原计票一致，不受之后的数据和设置影响", () => {
    const reorganized: RosterVotingSource = { hasWeightField: true, employeeTotalAmount: 300, rows: [
      { id: "a", name: "甲", voting_weight: 10, reorg_group_summary: "普通债权 400000；劳动债权 200" },
      { id: "b", name: "乙", voting_weight: 0.0001, reorg_group_summary: { ordinary: 100000 } },
      { id: "c", name: null, employee_only: true },
    ] };
    const claimed: RosterVotingSource = { hasWeightField: true, rows: [{ id: "a", name: "甲", voting_weight: 1, identity_code: " x1 " }, { id: "b", name: "乙", voting_weight: 20 }],
      claimSubmissions: [{ id: "s", roster_id: "elsewhere", identity_code: "X1", claim_items: [{ nature: "ordinary", principal: 70 }] }],
      claimDecisions: [{ submission_id: "s", version: 1, confirmed_principal: 50.5 }] } as unknown as RosterVotingSource;
    for (const [source, threshold] of [[reorganized, "reorganization_grouped"], [claimed, "special"]] as const) {
      const polls = [poll("p", [["a", "yes", 10], ["b", "no", 20]], { joinedSubjects: ["b", "guest", "a"] }), poll("q", [], { joinedSubjects: ["guest"] })];
      const settings = { approveKeys: { p: "no" }, totalAttendees: 5 };
      const live = buildRosterMeetingTally(source, [basis(["q"], { a: 3 })], polls, threshold, settings);
      const saved = JSON.parse(JSON.stringify(captureArchivedTally({ source, polls, frozenCount: 1, threshold, settings, cutoff: 1 }))) as ArchivedTallyBasis;
      // 之后的入会流水不改变出席名单。
      const later = polls.map((entry) => ({ ...entry, joinedSubjects: ["a", "b", "late"] }));
      const again = buildArchivedMeetingTally(saved, [basis(["q"], { a: 3 })], later);
      expect(again.evaluations).toEqual(live.evaluations);
      expect(again.notices).toEqual(live.notices);
      expect(JSON.stringify(saved)).not.toContain("x1");
    }
  });

  test("旧归档只取可识别的判定结果；决议公告草稿逐项带上计票说明", () => {
    const evaluation = buildRosterMeetingVoting({ rows: rows({ a: 1 }), hasWeightField: true }, [poll("p", [["a", "yes", 1]])], "special").evaluations.get("p")!;
    expect(readArchivedEvaluation(JSON.parse(JSON.stringify(evaluation)))).toMatchObject({ approveKey: "yes", threshold: "special" });
    for (const broken of [null, "通过", {}, { threshold: "special", approveKey: "yes", results: [] }]) expect(readArchivedEvaluation(broken)).toBeUndefined();
    const draft = (tallyNotice?: string) => buildResolutionAnnouncementDraft({ meetingTitle: "会议", scheduledAt: "2026-12-01T00:00:00Z",
      totalAttendees: 1, totalUnsecuredWeight: 1, polls: [{ ...evaluation, tallyNotice }] }).body_markdown;
    expect(draft("计票按到期前快照")).toContain("- **计票说明**：计票按到期前快照");
    expect(draft()).not.toContain("计票说明");
  });
});
