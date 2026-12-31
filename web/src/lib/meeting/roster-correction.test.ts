import { localTimestamp } from "../local-time";
import { expect, test } from "bun:test";
import type { ManagedCreditorAnnouncement } from "@surreal-ck/shared/creditor-announcements";
import { buildArchivedMeetingTally, type ArchivedTallyBasis, type TallyNotice } from "@surreal-ck/shared/roster-meeting-tally";
import { planResultCorrection, resultCorrectionChangesSchema } from "@surreal-ck/shared/roster-result-correction";
import { meetingEn } from "../i18n/meeting.en";
import { meetingZh } from "../i18n/meeting.zh";
import { tallyNoticeLabel } from "./roster-archive";
import { correctablePeople, correctionChanges, currentRules, outdatedAnnouncements, type CorrectionForm, type PersonEdit } from "./roster-correction";
import type { RosterPollResult } from "./roster-polls";

const ballot = (subject: string, name: string, option: string) => ({ subject, name, option, label: option, weight: "1", version: "v", revision: 1, at: "2026-12-01T00:00:00.000Z", receiptNo: subject });
const polls: RosterPollResult[] = [{ id: "p", version: "v", title: "议题", deadline: "2026-12-01T00:00:00.000Z", allowChange: false, weighted: true, joinedSubjects: [],
  options: [{ key: "yes", label: "同意" }, { key: "no", label: "反对" }], results: [{ key: "yes", label: "同意", count: 0, weight: 0 }, { key: "no", label: "反对", count: 0, weight: 0 }],
  ballots: [ballot("a", "甲", "yes"), ballot("gone", "丙", "no")] }];
const basis: ArchivedTallyBasis = { version: 1, cutoff: 1, threshold: "ordinary", settings: { totalAttendees: 5 }, hasWeightField: true, others: ["gone"], frozenCount: 0,
  voters: [{ subject: "a", name: "甲", votingWeight: "10" }, { subject: "b", name: "乙", votingWeight: "20" }], joined: { p: [0, 2] } };
const tally = buildArchivedMeetingTally(basis, [], polls);
const rules = () => currentRules(tally, basis, []);
const people = correctablePeople(tally, basis, polls);
const edit = (subject: string, patch: Partial<PersonEdit>): PersonEdit => {
  const original = people.find((person) => person.subject === subject)!;
  return { ...original, groups: { ...original.groups }, key: 1, remove: false, original, ...patch };
};

test("更正表单只提交改动的内容，服务端按此得到预期结果", () => {
  expect(people.map(({ subject, listed, voted, attended, weight }) => [subject, listed, voted, attended, weight])).toEqual([
    ["gone", false, true, true, undefined], ["a", true, true, true, 10], ["b", true, false, false, 20]]);
  expect(correctionChanges({ people: [edit("a", {})], rules: rules(), offline: {} }, rules())).toEqual({});
  const form: CorrectionForm = { offline: {}, rules: { ...rules(), threshold: "special", totalAttendees: Number.NaN },
    people: [edit("a", { weight: 30 }), edit("b", { remove: true }), edit("gone", { weight: 4 }),
      { key: 9, name: " 补登 ", weight: 6, securedOnly: false, attended: true, groups: {}, remove: false }] };
  const changes = correctionChanges(form, rules());
  expect(changes).toEqual({ rules: { threshold: "special", totalAttendees: null }, voters: [
    { action: "change", subject: "a", weight: 30 }, { action: "remove", subject: "b" }, { action: "add", subject: "gone", name: "丙", weight: 4 },
    { action: "add", name: "补登", weight: 6, attended: true }] });
  const { outcome } = planResultCorrection({ basis, frozen: [] }, polls, resultCorrectionChangesSchema.parse(changes), 2, "2026-12-24T00:00:00.000Z");
  expect(outcome.polls[0]!.after.basis).toEqual({ approveCount: 1, approveWeight: 30, totalAttendees: 3, totalUnsecuredWeight: 40 });
});

test("分组份额、线下票与撤销；清空后恢复按名册计算", () => {
  const grouped = { ...rules(), threshold: "reorganization_grouped" as const, groups: { ordinary: { totalAmount: 9 } } };
  const entry = { approveCount: 1, approveAmount: 2, nonApproveCount: 0, nonApproveAmount: 0, reference: "决议" };
  const form: CorrectionForm = { people: [edit("a", { groups: { ordinary: 5, tax: undefined } })], rules: { ...grouped, groups: { ordinary: { totalAmount: Number.NaN } } },
    offline: { p: { action: "set", entry }, q: { action: "remove" } } };
  expect(correctionChanges(form, grouped)).toEqual({ voters: [{ action: "change", subject: "a", groups: { ordinary: 5 } }],
    rules: { groups: { ordinary: { totalAmount: null } } }, offlineBallots: { p: entry, q: null } });
});

test("只提示早于更正、仍在公开的本场决议公告", () => {
  const row = (patch: Partial<ManagedCreditorAnnouncement>) => ({ category: "resolution", status: "published", title: "甲会议会议决议公告", body_markdown: "", published_at: "2026-12-01T00:00:00.000Z", ...patch }) as ManagedCreditorAnnouncement;
  const rows = [row({ id: "old" }), row({ id: "body", title: "自拟标题", body_markdown: "关于甲会议的决议" }), row({ id: "draft", status: "draft" }), row({ id: "other", title: "乙会议会议决议公告" }),
    row({ id: "newer", published_at: "2026-12-30T00:00:00.000Z" }), row({ id: "general", category: "general" })];
  expect(outdatedAnnouncements(rows, "甲会议", "2026-12-24T00:00:00.000Z").map(({ id }) => id)).toEqual(["old", "body"]);
});

test("更正说明附时间和补录标注，中英文一致", () => {
  const notice: TallyNotice = { kind: "corrected_snapshot", tallyNoticeText: "", differences: [], correctedAt: "2026-12-24T00:00:00.000Z", offlineBackfilled: true };
  expect(tallyNoticeLabel(notice, meetingZh.tallyNotice)).toBe("结果已更正，已偏离到期前快照；更正时间：" + localTimestamp(notice.correctedAt) + "；含归档后补录的职工组线下票");
  expect(tallyNoticeLabel(notice, meetingEn.tallyNotice)).toContain("no longer follows the snapshot");
  expect(tallyNoticeLabel({ ...notice, kind: "weight_changed", correctedAt: undefined, offlineBackfilled: undefined }, meetingZh.tallyNotice)).toBe(meetingZh.tallyNotice.kinds.weight_changed);
});
