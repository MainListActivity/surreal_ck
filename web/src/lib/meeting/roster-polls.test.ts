import { localTimestamp } from "../local-time";
import { expect, test } from "bun:test";
import { formatBeijingTime } from "@surreal-ck/shared/date-format";
import { buildRosterMeetingVoting, canonicalRosterWeightField, defaultResolutionThreshold } from "@surreal-ck/shared/roster-meeting-voting";
import { buildResolutionAnnouncementDraft, SECURED_ONLY_INELIGIBLE_REASON } from "@surreal-ck/shared/roster-polls";
import { tallyText } from "../i18n/meeting";
import { meetingEn } from "../i18n/meeting.en";
import { meetingZh } from "../i18n/meeting.zh";
import type { SurrealConn } from "../surreal";
import {
  buildRosterBallotsCsv, buildRosterStatementsCsv, canCastRosterBallot, readRosterVotingSource, writeRosterVotingSettings,
  type RosterPoll, type RosterPollResult,
} from "./roster-polls";

test("截止时刻、结束会议和禁止改票都会阻止表决", () => {
  const deadline = "2026-11-26T00:00:00.000Z";
  const end = Date.parse(deadline);
  const poll: RosterPoll = { id: "poll:a", version: "1", title: "议题", deadline, options: [], allowChange: false };
  expect(canCastRosterBallot(poll, end - 1, false)).toBe(true);
  expect(canCastRosterBallot(poll, end, false)).toBe(false);
  expect(canCastRosterBallot(poll, end - 1, true)).toBe(false);
  expect(canCastRosterBallot({ ...poll, deadline: "" }, end - 1, false)).toBe(false);
  const voted = { ...poll, ballot: { option: "yes", at: deadline, receiptNo: "VOT-A91B0000312D" } };
  expect(canCastRosterBallot(voted, end - 1, false)).toBe(false);
  expect(canCastRosterBallot({ ...voted, allowChange: true }, end - 1, false)).toBe(true);
});

test("逐票明细保留权重精度、书面意见和本地时间，转义 CSV 公式与换行", () => {
  const at = "2026-11-26T16:05:03Z";
  expect(formatBeijingTime(at)).toBe("2026-11-27 00:05:03");
  const csv = buildRosterBallotsCsv([{
    subject: "ent_example:one", name: "=示例", label: "不同意", option: "no", weight: "9007199254740993.01",
    note: '核对 "A,B"\n仍有异议', at, version: "a".repeat(64), revision: 2, receiptNo: "VOT-A91B0000312D",
  }]);
  expect(csv).toBe("\uFEFF姓名,选项,权重,书面意见,提交时间（本地时间）,议题版本,提交序号,回执编号\r\n"
    + `'=示例,不同意,9007199254740993.01,"核对 ""A,B""\n仍有异议",${localTimestamp(at)},${"a".repeat(64)},2,VOT-A91B0000312D\r\n`);
});

const verifiedAt = "2026-12-01T02:00:00.000Z";
const rosterRows = [
  { id: "ent_example:one", voting_weight: 400_000, reorg_group_summary: "担保债权组 800000；普通债权组 400000" },
  { id: "ent_example:two", voting_weight: 0, reorg_group_summary: "劳动债权 200" },
  { id: "ent_example:three", voting_weight: 100_000, reorg_group_summary: { ordinary: 100_000 } },
  { id: "ent_example:four", voting_weight: 100_000, reorg_group_summary: { ordinary: 100_000 } },
];
const votes = [
  { subject: "ent_example:one", option: "yes", weight: "1", receiptNo: "VOT-ONE" },
  { subject: "ent_example:two", option: "yes", weight: "1", receiptNo: "VOT-TWO" },
].map((ballot) => ({ ...ballot, name: "同名合成主体", label: "赞成", revision: 1, version: "1", at: verifiedAt }));
const meetingPoll: RosterPollResult = {
  id: "poll:example", title: "表决议题", version: "1", deadline: verifiedAt, allowChange: true,
  joinedSubjects: [],
  options: [{ key: "yes", label: "赞成" }, { key: "no", label: "反对" }], ballots: votes,
  results: [{ key: "yes", label: "赞成", count: 2, weight: 2 }, { key: "no", label: "反对", count: 0, weight: 0 }],
};

test("清算与和解按名册主体去重，只计正权重的到场者和最终选票", () => {
  for (const threshold of ["ordinary", "special"] as const) {
    const voting = buildRosterMeetingVoting({ rows: rosterRows, hasWeightField: true }, [
      { ...meetingPoll, joinedSubjects: ["ent_example:one", "ent_example:two", "ent_example:one"] },
    ], threshold);
    expect(voting.defaultUnsecured).toEqual({ totalAttendees: 1, totalUnsecuredWeight: 600_000 });
    expect(voting.evaluations.get(meetingPoll.id)).toMatchObject({
      threshold, evaluation: { approveCount: 1, approveWeight: 400_000, passed: true },
      results: [{ count: 1, weight: 400_000 }, { count: 0, weight: 0 }],
    });
  }
});

test("计票卡与公告逐议题区分未到持票人、到场未投者和未加入投票者", () => {
  const rows = [
    { id: "pass-only", name: "仅持票", voting_weight: 25 },
    { id: "joined-only", name: "到场未投", voting_weight: 25, reorg_group_summary: "普通债权 25" },
    { id: "voted-only", name: "未加入但投票", voting_weight: 50, reorg_group_summary: "普通债权 50" },
  ];
  const polls = [{
    ...meetingPoll, id: "early", title: "早期议题", ballots: [], joinedSubjects: [],
  }, {
    ...meetingPoll, id: "late", title: "后期议题", joinedSubjects: ["joined-only"],
    ballots: [{ ...votes[0]!, subject: "voted-only", name: "未加入但投票" }],
  }];
  const source = { rows, hasWeightField: true };
  const voting = buildRosterMeetingVoting(source, polls, "ordinary");
  const early = voting.evaluations.get("early")!;
  const late = voting.evaluations.get("late")!;
  if (early.threshold === "reorganization_grouped" || late.threshold === "reorganization_grouped") {
    throw new Error("应使用普通决议口径");
  }
  expect(early.evaluation.totalAttendees).toBe(0);
  expect(late.evaluation).toMatchObject({
    totalAttendees: 2, approveCount: 1, unvotedAttendeeCount: 1, absentCount: 1,
    headcountBasisMembers: [{ subject: "joined-only" }, { subject: "voted-only" }],
    amountBasisMembers: [
      { subject: "pass-only", attended: false }, { subject: "joined-only", attended: true }, { subject: "voted-only", attended: true },
    ],
  });
  expect(tallyText(undefined, late.evaluation, "zh", meetingZh.voting)).toContain("1/2 人");
  const notice = buildResolutionAnnouncementDraft({
    meetingTitle: "出席口径", scheduledAt: verifiedAt,
    totalAttendees: voting.totalAttendees, totalUnsecuredWeight: voting.totalUnsecuredWeight,
    polls: [early, late],
  }).body_markdown;
  expect(notice).toContain("人数基数明细（2 人）");
  expect(notice).toContain("到场未投（出席");
  expect(notice).toContain("未加入但投票（出席");
  expect(notice).toContain("仅持票（缺席");
  const grouped = buildRosterMeetingVoting(source, polls, "reorganization_grouped");
  expect(grouped.evaluations.get("early")).toMatchObject({
    reorganizationGroups: { groups: [{ key: "ordinary", totalAttendees: 0 }] },
  });
  expect(grouped.evaluations.get("late")).toMatchObject({
    reorganizationGroups: { groups: [{ key: "ordinary", totalAttendees: 2 }] },
  });
});

test("案件程序给出默认门槛，组数及金额可核定，职工台账和名册合计避免重复计算", () => {
  expect(defaultResolutionThreshold("conciliation")).toBe("special");
  expect(defaultResolutionThreshold(undefined)).toBe("ordinary");
  expect(canonicalRosterWeightField([{ key: "voting_weight", field_type: "decimal" }])).toBe("voting_weight");
  expect(canonicalRosterWeightField([{ key: "voting_weight", field_type: "text" }])).toBeUndefined();
  const source = { rows: rosterRows, hasWeightField: true, employeeTotalAmount: 300 };
  const threshold = defaultResolutionThreshold("reorganization");
  const voting = buildRosterMeetingVoting(source, [meetingPoll], threshold, {
    groups: { ordinary: { totalAttendees: 2, totalAmount: 600_000 }, employee: { totalAmount: 0 } },
  });
  expect(voting.threshold).toBe("reorganization_grouped");
  expect(voting.defaultGroups.employee).toMatchObject({ totalAttendees: 1, totalAmount: 300 });
  expect(voting.evaluations.get(meetingPoll.id)).toMatchObject({
    reorganizationGroups: {
      status: "basis_insufficient",
      groups: [
        { key: "secured", approveAmount: 800_000, status: "passed" },
        { key: "employee", totalAmount: 0, status: "basis_insufficient" },
        { key: "ordinary", totalMembers: 3, totalAttendees: 2, approveAmount: 400_000, status: "failed" },
      ],
    },
  });
  const manual = buildRosterMeetingVoting(source, [meetingPoll], threshold, {
    threshold: "special", totalAttendees: 2, totalUnsecuredWeight: 100_000,
  });
  expect(manual.evaluations.get(meetingPoll.id)).toMatchObject({
    threshold: "special", evaluation: { totalAttendees: 2, totalUnsecuredWeight: 100_000, passed: false },
  });
});

test("无权重列且无案件核定债权额时不再静默按人头 1 计票，标记待核定法定口径", () => {
  const voting = buildRosterMeetingVoting({ rows: [], hasWeightField: false }, [
    { ...meetingPoll, joinedSubjects: ["ent_example:three"] },
  ], "ordinary");
  expect(voting.weightBasis).toBe("unapproved_statutory");
  expect(voting.defaultUnsecured).toEqual({ totalAttendees: 0, totalUnsecuredWeight: 0 });
  expect(voting.evaluations.get(meetingPoll.id)).toMatchObject({
    evaluation: { basisInsufficient: true, passed: false, weightBasis: "unapproved_statutory" },
  });
});

test("主持端从所选名册投影份额，从非草稿职工台账与案件核定债权读取基数并保存核定设置", async () => {
  const calls: { sql: string; vars?: Record<string, unknown> }[] = [];
  const conn: Pick<SurrealConn, "query"> = {
    async query<T>(sql: string, vars?: Record<string, unknown>): Promise<T[]> {
      calls.push({ sql, vars });
      if (sql.includes("FROM employee_claim")) return [300] as T[];
      if (sql.includes("FROM claim_submission")) return [{ id: "claim_submission:1", roster_id: "creditor_roster:1", identity_code: "ID-1" }] as T[];
      if (sql.includes("FROM claim_decision")) {
        return [
          { submission_id: "claim_submission:1", version: 1, confirmed_principal: 100 },
          { submission_id: "claim_submission:1", version: 2, confirmed_principal: 250 },
        ] as T[];
      }
      if (sql.includes("voting_settings")) return ["roster_meeting:example"] as T[];
      return rosterRows as T[];
    },
  };
  expect(await readRosterVotingSource(conn, "ent_example", "voting_weight", true, "id_no")).toEqual({
    rows: rosterRows,
    hasWeightField: true,
    employeeTotalAmount: 300,
    caseClaims: [{
      roster_id: "creditor_roster:1",
      identity_code: "ID-1",
      claim_items: undefined,
      decision: { submission_id: "claim_submission:1", version: 2, confirmed_principal: 250 },
    }],
  });
  expect(calls[0]?.vars).toMatchObject({ table: "ent_example", weight: "voting_weight", summary: "reorg_group_summary", checkField: "id_no" });
  expect(calls[1]?.sql).toContain("publicity_status != 'draft'");
  await writeRosterVotingSettings(conn, "roster_meeting:example", { threshold: "special" });
  const saveCall = calls.find(({ sql }) => sql.includes("voting_settings"));
  expect(saveCall?.vars?.settings).toEqual({ threshold: "special" });
  expect(String(saveCall?.vars?.meeting)).toBe("roster_meeting:example");
});

test("问答纪要 CSV 转义公式前缀并保留身份尾号与本地时间", () => {
  const statements = [{
    id: "roster_meeting_statement:1",
    kind: "question" as const,
    attendee_name: "=张三",
    identity_hint: "尾号 4321",
    content: "异议说明\n第二行",
    created_at: "2026-11-26T16:05:03Z",
  }];
  const csv = buildRosterStatementsCsv(statements);
  expect(csv).toBe(
    "\uFEFF类型,姓名,身份尾号,内容,提交时间（本地时间）\r\n"
    + '现场提问,\'=张三,尾号 4321,"异议说明\n第二行",' + localTimestamp(statements[0].created_at) + '\r\n',
  );
  expect(buildRosterStatementsCsv(statements, meetingEn.rosterExports)).toContain("Ending in 4321");
});

test("逐票明细 CSV 在和解/分配方案中为无表决权有担保债权人标注第 59 条第 3 款并输出权重 0", () => {
  const csv = buildRosterBallotsCsv(
    [
      {
        subject: "ent_roster:a",
        name: "企业甲",
        option: "approve",
        label: "赞成",
        weight: "1",
        note: "",
        at: "2026-11-26T16:05:03Z",
        version: "v1",
        revision: 1,
        receiptNo: "R-1",
      },
      {
        subject: "ent_roster:s",
        name: "担保银行",
        option: "approve",
        label: "赞成",
        weight: "1",
        note: "",
        at: "2026-11-26T16:06:03Z",
        version: "v1",
        revision: 1,
        receiptNo: "R-2",
      },
    ],
    undefined,
    {
      "ent_roster:a": { counted: true, effectiveWeight: 102_500 },
      "ent_roster:s": {
        counted: false,
        effectiveWeight: 0,
        ineligibleReason: "无表决权（第 59 条第 3 款），不计入",
      },
    },
  );
  expect(csv).toContain("企业甲,赞成,102500,");
  expect(csv).toContain("担保银行,赞成（无表决权（第 59 条第 3 款），不计入）,0,");
});

test("英文逐票明细只翻译无表决权标注，保留原选项及有效权重", () => {
  const csv = buildRosterBallotsCsv([{
    subject: "bank", name: "担保银行", option: "approve", label: "赞成", weight: "1000",
    at: "2026-12-06T02:00:00Z", version: "v1", revision: 1, receiptNo: "R-1",
  }], meetingEn.rosterExports, {
    bank: { counted: false, effectiveWeight: 0, ineligibleReason: SECURED_ONLY_INELIGIBLE_REASON },
  });
  expect(csv).toContain("担保银行,赞成 (No voting rights (Art. 59(3)); not counted),0,");
  expect(csv).not.toContain(SECURED_ONLY_INELIGIBLE_REASON);
});
