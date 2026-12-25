import { describe, expect, test } from "bun:test";
import { captureArchivedTally, buildArchivedMeetingTally, type FrozenVotingBasis, type TallyPoll } from "./roster-meeting-tally";
import type { RosterVotingSettings } from "./roster-meeting-voting";
import {
  applyResultCorrections, correctableContent, planResultCorrection, resultCorrectionChangesSchema, type CorrectableTally, type ResultCorrectionChanges,
} from "./roster-result-correction";

const poll = (id: string, ballots: Array<[string, string, number]>, joined: string[] = []): TallyPoll => ({
  id, title: id, weighted: true, joinedSubjects: [...ballots.map(([subject]) => subject), ...joined],
  results: [{ key: "yes", label: "同意", count: 0, weight: 0 }, { key: "no", label: "反对", count: 0, weight: 0 }],
  ballots: ballots.map(([subject, option, weight]) => ({ subject, option, weight: String(weight), name: subject })),
});
const archive = (weights: Record<string, number | string>, polls: TallyPoll[], options: { grouped?: boolean; settings?: RosterVotingSettings; frozen?: FrozenVotingBasis[]; hasWeightField?: boolean } = {}): CorrectableTally => ({
  basis: JSON.parse(JSON.stringify(captureArchivedTally({
    source: { rows: Object.entries(weights).map(([id, value]) => ({ id, name: `名${id}`, ...(options.grouped ? { reorg_group_summary: value } : { voting_weight: value }) })),
      hasWeightField: options.hasWeightField ?? !options.grouped, votingSettings: options.settings },
    polls, frozenCount: options.frozen?.length ?? 0, threshold: options.grouped ? "reorganization_grouped" : "ordinary", settings: options.settings, cutoff: 1,
  }))) as CorrectableTally["basis"],
  frozen: options.frozen ?? [],
});
const at = "2026-12-24T00:00:00.000Z";
const plan = (current: CorrectableTally, polls: TallyPoll[], changes: ResultCorrectionChanges, version = 2) => planResultCorrection(current, polls, resultCorrectionChangesSchema.parse(changes), version, at);
const refused = (problem: string) => expect.objectContaining({ problem });

describe("归档后更正结果", () => {
  const polls = [poll("p", [["a", "yes", 10], ["b", "no", 20], ["gone", "yes", 5]], ["silent"])];
  const current = archive({ a: 10, b: 20, c: 5, silent: 1 }, polls);

  test("逐项更正人员、权重和规则，前后结果可对照，未改到的保持原样", () => {
    const { next, outcome } = plan(current, polls, {
      voters: [{ action: "change", subject: "a", weight: 30 }, { action: "remove", subject: "c" }, { action: "add", subject: "gone", weight: 7 },
        { action: "add", name: "补登人员", weight: 4, attended: true }, { action: "change", subject: "silent", attended: false }],
      rules: { threshold: "special" },
    });
    const [result] = outcome.polls;
    expect(result!.before).toMatchObject({ threshold: "ordinary", outcome: "failed", basis: { approveCount: 1, approveWeight: 10, totalAttendees: 3, totalUnsecuredWeight: 36 } });
    expect(result!.after).toMatchObject({ threshold: "special", outcome: "failed", basis: { approveCount: 2, approveWeight: 37, totalAttendees: 4, totalUnsecuredWeight: 62 } });
    expect(result!.after.results).toEqual([{ key: "yes", label: "同意", count: 2, weight: 37 }, { key: "no", label: "反对", count: 1, weight: 20 }]);
    expect(outcome.people).toEqual([
      { subject: "a", name: "名a", before: { attended: true, weight: 10 }, after: { attended: true, weight: 30 } },
      { subject: "c", name: "名c", before: { attended: false, weight: 5 } },
      { subject: "gone", name: "gone", after: { attended: true, weight: 7 } },
      { subject: "correction:2:4", name: "补登人员", after: { attended: true, weight: 4 } },
      { subject: "silent", name: "名silent", before: { attended: true, weight: 1 }, after: { attended: false, weight: 1 } },
    ]);
    // 原依据不变；由保存的明细重新套用得到同一版本。
    expect(current.basis.voters.find(({ subject }) => subject === "a")!.votingWeight).toBe("10");
    const replayed = applyResultCorrections(current, [{ version: 2, correctedAt: at, changes: JSON.parse(JSON.stringify(outcome.changes)) as ResultCorrectionChanges }]);
    expect(correctableContent(replayed)).toBe(correctableContent(next));
    const notice = buildArchivedMeetingTally(replayed.basis, replayed.frozen, polls).notices.get("p");
    expect(notice).toMatchObject({ kind: "corrected", tallyNoticeText: "结果已更正", correctedAt: at });

    // 再次更正以最新版本为准，可以恢复人工核定的基数。
    const again = plan(next, polls, { rules: { totalAttendees: 3, totalUnsecuredWeight: 40 } }, 3);
    expect(again.outcome.polls[0]!.before.basis!.totalUnsecuredWeight).toBe(62);
    expect(again.outcome.polls[0]!.after).toMatchObject({ outcome: "passed", basis: { totalUnsecuredWeight: 40, approveWeight: 37 } });
    const restored = plan(again.next, polls, { rules: { totalAttendees: null, totalUnsecuredWeight: null } }, 4);
    expect(correctableContent(restored.next)).toBe(correctableContent(next));
  });

  test("不接受投票选择、无效人员和没有实际改动的提交", () => {
    for (const changes of [{ ballots: [] }, { voters: [{ action: "change", subject: "a", option: "no" }] }, { voters: [{ action: "change", subject: "a", weight: -1 }] },
      { offlineBallots: { p: { approveCount: 1, approveAmount: 1, nonApproveCount: 0, nonApproveAmount: 0 } } }]) {
      expect(resultCorrectionChangesSchema.safeParse(changes).success).toBe(false);
    }
    const cases: Array<[ResultCorrectionChanges, string]> = [
      [{}, "unchanged"], [{ voters: [{ action: "change", subject: "a", weight: 10 }] }, "unchanged"], [{ voters: [{ action: "change", subject: "silent", attended: true }] }, "unchanged"],
      [{ voters: [{ action: "change", subject: "nobody", weight: 1 }] }, "unknown_person"], [{ voters: [{ action: "add", subject: "nobody", name: "x", weight: 1 }] }, "unknown_person"],
      [{ voters: [{ action: "add", subject: "a", weight: 1 }] }, "duplicate_person"], [{ voters: [{ action: "add", weight: 1 }] }, "name_required"],
      [{ voters: [{ action: "change", subject: "a", weight: 1 }, { action: "remove", subject: "a" }] }, "duplicate_person"],
      [{ voters: [{ action: "change", subject: "a" }] }, "nothing_for_person"], [{ voters: [{ action: "remove", subject: "a", weight: 1 }] }, "remove_only"],
      [{ voters: [{ action: "change", subject: "a", attended: false }] }, "voted_absent"], [{ voters: [{ action: "change", subject: "a", weight: 1, securedOnly: true }] }, "secured_with_weight"],
      [{ rules: { approveKeys: { other: "yes" } } }, "unknown_poll"], [{ rules: { approveKeys: { p: "maybe" } } }, "unknown_option"],
      [{ offlineBallots: { p: { approveCount: 1, approveAmount: 1, nonApproveCount: 0, nonApproveAmount: 0, reference: "决议" } } }, "offline_not_allowed"],
    ];
    for (const [changes, problem] of cases) expect(() => plan(current, polls, changes)).toThrow(refused(problem));
  });

  test("到期前快照与首次归档的依据套用同一份更正，只改到指定人员，并注明偏离", () => {
    const frozen: FrozenVotingBasis = { capturedAt: "2026-12-01T00:00:00.000Z", pollIds: ["p"], hasWeightField: true, votingSettings: { threshold: "special" },
      voters: [{ subject: "a", name: "名a", votingWeight: "3" }, { subject: "b", name: "名b", votingWeight: "2" }] };
    const both = [poll("p", [["a", "yes", 3], ["b", "no", 2]]), poll("q", [["a", "yes", 10]])];
    const snapshotted = archive({ a: 10, b: 20 }, both, { frozen: [frozen] });
    const { next, outcome } = plan(snapshotted, both, { voters: [{ action: "change", subject: "b", weight: 1 }] });
    expect(outcome.polls.map(({ id, snapshot, after }) => [id, snapshot, after.threshold, after.results.map(({ weight }) => weight)]))
      .toEqual([["p", true, "special", [3, 1]], ["q", undefined, "ordinary", [10, 0]]]);
    const tally = buildArchivedMeetingTally(next.basis, next.frozen, both);
    expect(tally.notices.get("p")).toMatchObject({ kind: "corrected_snapshot", tallyNoticeText: "结果已更正，已偏离到期前快照", capturedAt: frozen.capturedAt });
    expect(tally.notices.get("q")).toMatchObject({ kind: "corrected" });
    expect(frozen.voters[1]!.votingWeight).toBe("2");
  });

  test("重整分组可更正份额并补录职工组线下票，补录标明为归档后", () => {
    const grouped = [poll("p", [["a", "yes", 0], ["b", "no", 0]])];
    const basis = archive({ a: "普通债权: 10", b: "普通债权: 20", w: "职工债权: 8" }, grouped, { grouped: true });
    const offline = { approveCount: 1, approveAmount: 8, nonApproveCount: 0, nonApproveAmount: 0, reference: "职代会决议第 1 号" };
    const { next, outcome } = plan(basis, grouped, { voters: [{ action: "change", subject: "a", groups: { ordinary: 60 } }], offlineBallots: { p: offline } });
    expect(outcome.polls[0]!.before).toMatchObject({ outcome: "failed", groupOutcome: "all_failed" });
    expect(outcome.polls[0]!.after).toMatchObject({ groupOutcome: "partial_failed", offline });
    expect(outcome.polls[0]!.after.groups!.find(({ key }) => key === "employee")).toMatchObject({ approveCount: 1, approveAmount: 8, status: "passed" });
    expect(outcome).toMatchObject({ offlineBackfilled: ["p"], people: [{ before: { groups: { ordinary: 10 } }, after: { groups: { ordinary: 60 } } }] });
    expect(buildArchivedMeetingTally(next.basis, next.frozen, grouped).notices.get("p")).toMatchObject({ offlineBackfilled: true });
    const undone = plan(next, grouped, { offlineBallots: { p: null } }, 3);
    expect(buildArchivedMeetingTally(undone.next.basis, undone.next.frozen, grouped).notices.get("p")).not.toHaveProperty("offlineBackfilled");
    expect(() => plan(undone.next, grouped, { offlineBallots: { p: null } }, 4)).toThrow(refused("unchanged"));
    expect(() => plan(basis, grouped, { offlineBallots: { other: offline } })).toThrow(refused("unknown_poll"));
  });

  test("没有权重列的名册按核定债权额更正；仅有担保债权的人员不计金额", () => {
    const some = [poll("p", [["a", "yes", 1], ["b", "no", 1]])];
    const { outcome } = plan(archive({ a: 9, b: 9 }, some, { hasWeightField: false }), some,
      { voters: [{ action: "change", subject: "a", weight: 5 }, { action: "change", subject: "b", securedOnly: true }] });
    expect(outcome.polls[0]!.before.outcome).toBe("pending");
    expect(outcome.polls[0]!.after.basis).toEqual({ approveCount: 1, approveWeight: 5, totalAttendees: 2, totalUnsecuredWeight: 5 });
    expect(outcome.people[1]!.after).toEqual({ attended: true, weight: 0, securedOnly: true });
  });
});
