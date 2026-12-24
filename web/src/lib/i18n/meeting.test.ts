import { expect, test } from "bun:test";
import { formatVoterStandingZh, type VoterStanding } from "@surreal-ck/shared/roster-meeting-voting";
import { buildResolutionAnnouncementDraft, evaluateBankruptcyArticle64, formatVotingBasisList } from "@surreal-ck/shared/roster-polls";
import { checkMeetingSupport } from "../meeting/browser-support";
import { deviceErrorText } from "../meeting/local-media";
import { RosterRequestError } from "../meeting/roster";
import { minutesErrorText, minutesFieldCode, meetingFeedback, rosterFieldText, rosterIssueText, rosterSettlementIssueText, tallyText, voterStandingText } from "./meeting";
import { meetingEn } from "./meeting.en";
import { meetingZh } from "./meeting.zh";

test("会议设备、浏览器、入场和表决错误按语言展示", () => {
  const zh = meetingZh.feedback;
  const en = meetingEn.feedback;
  const nonSecure = { userAgent: "", isSecureContext: false, hasPeerConnection: false, hasGetUserMedia: false, hasGetDisplayMedia: false };
  expect(checkMeetingSupport(nonSecure)).toEqual({ kind: "unsupported", reason: "会议需要 HTTPS 安全连接" });
  expect(checkMeetingSupport(nonSecure, en)).toEqual({ kind: "unsupported", reason: "Meetings require a secure HTTPS connection" });
  expect(deviceErrorText(new DOMException("", "NotAllowedError"), "Microphone", en.deviceDetail)).toContain("browser blocked access");
  expect(meetingFeedback(zh.roster.replaced, zh.roster, en.roster)).toBe("This pass was used on another device. Your session has ended.");
  const closed = new RosterRequestError(409, "表决已截止或会议已结束", "meeting-poll-closed");
  expect(rosterIssueText(closed, "Fallback", "zh", zh)).toBe(closed.message);
  expect(rosterIssueText(closed, "Fallback", "en", en)).toBe("Voting is closed or the meeting has ended.");
  expect(rosterFieldText("登记编号", "suffix4", "en", en)).toBe("登记编号 (last four characters)");
});

test("表决基准与工作区名称使用原业务数据，中英文仅改变展示", () => {
  const standing = {
    modeLabel: meetingZh.voting.thresholds.reorganization_grouped,
    summaryText: "原表决权口径。",
    groupSummary: { secured: 1250.5 },
    votingWeight: 0,
  };
  expect(voterStandingText(standing, "zh", meetingZh.voting)).toBe(standing.summaryText);
  expect(voterStandingText(standing, "en", meetingEn.voting)).toContain("Secured creditors: 1,250.5");
  const grouped = { groups: [], status: "all_passed" as const, summaryText: "原法定计票结果。" };
  expect(tallyText(grouped, undefined, "zh", meetingZh.voting)).toBe(grouped.summaryText);
  expect(tallyText(grouped, undefined, "en", meetingEn.voting)).toContain("within 10 days");
  expect(meetingEn.inviteMemberDialog.inviteInstructions("原工作区名称")).toContain("“原工作区名称”");
});

test("中英文计票帮助按议题说明入会截止时间、实际投票与仅持证的区别", () => {
  const zh = meetingZh.rosterMeetingRecords;
  const en = meetingEn.rosterMeetingRecords;
  expect(zh.attendanceRule).toContain("在该议题表决截止前有入会记录，或在该议题实际投票");
  expect(zh.attendanceRule).toContain("仅持有效参会凭证不算出席");
  expect(en.attendanceRule).toContain("joined the meeting before that poll closed or cast a vote in it");
  expect(en.attendanceRule).toContain("Holding a valid pass alone does not count");
  expect(zh.rosterWeightBasis("权重")).toContain("「权重」大于 0");
  expect(en.rosterWeightBasis("权重")).toContain("greater than 0 in “权重”");
});

test("会议纪要支持状态码和旧中文记录，旧诊断只在中文界面显示", () => {
  expect(minutesFieldCode("待确认", meetingZh.feedback.minutesDecision)).toBe("pending");
  expect(minutesFieldCode("pending", meetingZh.feedback.minutesDecision)).toBe("pending");
  expect(minutesFieldCode("金额", meetingZh.feedback.minutesChecks)).toBe("amount");
  expect(minutesErrorText("modelEmpty", "en", meetingEn)).toBe(meetingEn.feedback.minutesFailure.modelEmpty);
  expect(minutesErrorText("旧诊断", "en", meetingEn)).toBe(meetingEn.meetingNotes.unknownCause);
  expect(minutesErrorText("旧诊断", "zh", meetingZh)).toBe("旧诊断");
  const standing = { threshold: "ordinary", basis: "amount", votingWeight: 800, groupSummary: {} } as const;
  expect(voterStandingText(standing, "en", meetingEn.voting)).toContain("eligible unsecured voting weight: 800");
});

test("计票卡和决议公告按语言显示双基数名单、出席状态和计入金额", () => {
  const headcountBasisMembers = [
    { subject: "a", name: "担保银行", attended: true, unsecuredAmount: 0, securedOnly: true },
  ];
  const amountBasisMembers = [
    { subject: "b", name: "企业乙", attended: false, unsecuredAmount: 1250.25, securedOnly: false },
  ];
  const headcountText = "Headcount basis roster (1): 担保银行 (Attended, secured claims only, CNY 0 counted)";
  const amountText = "Unsecured claim amount basis roster (1): 企业乙 (Absent, CNY 1,250.25 counted)";
  expect(formatVotingBasisList("headcount", headcountBasisMembers, meetingEn.votingBasisList)).toBe(headcountText);
  expect(formatVotingBasisList("amount", amountBasisMembers, meetingEn.votingBasisList)).toBe(amountText);
  expect(formatVotingBasisList("headcount", headcountBasisMembers, meetingZh.votingBasisList))
    .toBe("人数基数明细（1 人）：担保银行（出席，仅有财产担保，计入金额 0 元）");
  const input = {
    meetingTitle: "示例会",
    scheduledAt: "2026-12-06T02:00:00Z",
    totalAttendees: 1,
    totalUnsecuredWeight: 1250.25,
    polls: [{
      title: "表决事项", threshold: "ordinary" as const, approveOptionLabel: "赞成", results: [],
      evaluation: evaluateBankruptcyArticle64({
        threshold: "ordinary", matterType: "other", approveCount: 0, approveWeight: 0,
        totalAttendees: 1, totalUnsecuredWeight: 1250.25, headcountBasisMembers, amountBasisMembers,
      }),
    }],
  };
  const en = buildResolutionAnnouncementDraft(input, meetingEn).body_markdown;
  expect(en).toContain("**Headcount basis roster (1)**: 担保银行 (Attended, secured claims only, CNY 0 counted)");
  expect(en).toContain("**Unsecured claim amount basis roster (1)**: 企业乙 (Absent, CNY 1,250.25 counted)");
  expect(en).toContain("Headcount basis: attendees eligible to vote on this matter");
  const zh = buildResolutionAnnouncementDraft(input).body_markdown;
  expect(zh).toContain("**人数基数明细（1 人）**：担保银行（出席，仅有财产担保，计入金额 0 元）");
  expect(zh).toContain("**金额基数明细（1 人）**：企业乙（缺席，计入金额 1,250.25 元）");
  expect(buildResolutionAnnouncementDraft(input, meetingZh)).toEqual(buildResolutionAnnouncementDraft(input));
});

test("计票条件、事项类型及决议公告的自动生成文案随语言切换", () => {
  const evaluation = evaluateBankruptcyArticle64({
    threshold: "ordinary", matterType: "other", approveCount: 2, totalAttendees: 3,
    approveWeight: 250, totalUnsecuredWeight: 1000, eligibleTotalCount: 4, securedOnlyInHeadcountCount: 1,
  });
  expect(meetingEn.votingDetails.countCondition(evaluation)).toBe("Headcount condition: 2/3 (66.67%; statutory requirement: > 50%) — Met");
  expect(meetingEn.votingDetails.weightCondition(evaluation)).toBe("Claim amount condition: CNY 250 / CNY 1,000 (25.00%; statutory requirement: ≥ 50%) — Not met");
  const matterTypes = ["other", "conciliation_agreement", "distribution_plan"] as const;
  expect(matterTypes.map(matterType => meetingEn.votingDetails.matterType({ ...evaluation, matterType })))
    .toEqual(["Other", "Conciliation agreement", "Bankruptcy estate distribution plan"]);
  expect(meetingZh.votingDetails.countCondition(evaluation)).toBe(evaluation.countConditionText);
  expect(meetingZh.votingDetails.weightCondition(evaluation)).toBe(evaluation.weightConditionText);
  const input = {
    meetingTitle: "Example meeting", scheduledAt: "2026-12-06T02:00:00Z",
    eligibleTotalCount: 4, totalAttendees: 3, totalUnsecuredWeight: 1000, securedOnlyCount: 1,
    polls: [{
      title: "Example poll", threshold: "ordinary" as const, approveOptionLabel: "Yes",
      evaluation, results: [{ key: "yes", label: "Yes", count: 2, weight: 250 }],
    }],
  };
  const draft = buildResolutionAnnouncementDraft(input, meetingEn);
  expect(draft.title).toBe("Example meeting — Meeting Resolution Notice");
  expect(draft.body_markdown).toStartWith("# Example meeting — Meeting Resolution Notice\n");
  for (const text of [
    "## 1. Meeting and statutory attendance",
    "**Creditors eligible to vote (roster total)**: 4 people",
    "**Eligible creditors who were absent**: 1 person",
    "1 creditor holding only secured claims",
    "including 1 secured-only creditor;",
    "**Claim amount basis**: Case-approved unsecured claim amounts",
    "**Applicable standard**: Bankruptcy liquidation / ordinary resolution",
    "**Voting conclusion**: **Not passed (one or both statutory thresholds not met)**",
    "| Voting option | Headcount | Unsecured claim amount represented (CNY) |",
  ]) expect(draft.body_markdown).toContain(text);
  expect(draft.body_markdown).toEndWith("This notice is hereby issued.");
  expect(draft.body_markdown).not.toMatch(/\p{Script=Han}/u);
  expect(buildResolutionAnnouncementDraft({ ...input, securedOnlyCount: 2 }, meetingEn).body_markdown)
    .toContain("2 creditors holding only secured claims");
  expect(meetingEn.votingBasisList.attendanceSummary(4, 3, 2, 1)).toContain("including 2 secured-only creditors;");
  const chinese = buildResolutionAnnouncementDraft(input, meetingZh);
  expect(chinese.title).toBe("Example meeting会议决议公告");
  expect(chinese.body_markdown).toContain("**表决结论**：**未获通过（未达法定双过半）**");
  expect(chinese.body_markdown).toEndWith("特此公告。");
});

test("参会页区分已核定金额、待核定和仅有财产担保，兼容旧中文状态", () => {
  const base = { threshold: "ordinary", groupSummary: {}, votingWeight: 0 } as const;
  const approved = { ...base, basis: "amount", votingWeight: 1250 } as const;
  expect(voterStandingText(approved, "en", meetingEn.voting)).toContain("Your eligible unsecured voting weight: 1,250");
  expect(voterStandingText(approved, "en", meetingEn.voting)).not.toContain("CNY");
  for (const [basis, status] of [
    ["unapproved", "Your unsecured claim amount has not been verified."],
    ["secured_only", "You hold secured claims only."],
  ] as const) {
    const standing: VoterStanding = { ...base, basis };
    const summaryText = formatVoterStandingZh(standing);
    const historical = { groupSummary: {}, votingWeight: 0, modeLabel: meetingZh.voting.thresholds.ordinary, summaryText };
    expect(voterStandingText(standing, "en", meetingEn.voting)).toContain(status);
    expect(voterStandingText(historical, "en", meetingEn.voting)).toContain(status);
    expect(voterStandingText(standing, "zh", meetingZh.voting)).toBe(summaryText);
  }
});

test("D50：日常和正式会议删除告知采用相同离线上限，不混淆合同期限或下载者副本", () => {
  for (const key of ["deleteDailyWarning", "deleteFormalWarning"] as const) {
    expect(meetingZh.rosterMeetingAdmin[key]).toContain("已删除内容不会从在线存储恢复；离线备份中的副本最长保留 35 天后自动失效，期间不会被重新上线。");
    expect(meetingEn.rosterMeetingAdmin[key]).toContain("Deleted content will not be restored from online storage. Copies in offline backups expire automatically after at most 35 days and will not be brought back online during that time.");
  }
  expect(meetingZh.rosterMeetingAdmin.deleteFormalWarning).toContain("请核对会议标识并再次确认");
  expect(meetingEn.rosterMeetingAdmin.deleteFormalWarning).toContain("Downloaded copies cannot be recalled. Verify the meeting ID and confirm:");
});


test("名册会议开始未确认与工作区只读错误明确双语提示，不误报投票结果未知", () => {
  const start = new RosterRequestError(503, "会议开始凭证暂未确认，请稍后重试", "meeting-settlement-unavailable");
  const expired = new RosterRequestError(409, "托管订阅已失效，工作区目前只读，仍可查看和导出数据。", "workspace-read-only");
  expect(rosterSettlementIssueText(start, meetingEn.feedback, true)).toBe("The meeting start could not be confirmed. Try again shortly.");
  expect(rosterSettlementIssueText(start, meetingZh.feedback, true)).toBe(start.message);
  expect(rosterSettlementIssueText(start, meetingEn.feedback)).toBeUndefined();
  expect(rosterIssueText(expired, "fallback", "en", meetingEn.feedback)).toBe("The hosted subscription has expired. This workspace is now read-only. You can still view and export data.");
  expect(rosterIssueText(expired, "fallback", "zh", meetingZh.feedback)).toBe(expired.message);
  expect(rosterIssueText(new RosterRequestError(500, "Other error"), "fallback", "en", meetingEn.feedback)).toBe("fallback");
});

test("到期续投的拒绝原因双语明确，不显示为未知错误", () => {
  const codes = ["snapshot-missing", "not-admitted", "not-listed", "content-changed", "voter-changed"];
  for (const [language, copy] of [["zh", meetingZh], ["en", meetingEn]] as const) {
    const texts = codes.map(code => rosterIssueText(new RosterRequestError(409, "服务端原因", `meeting-ballot-${code}`), "fallback", language, copy.feedback));
    expect(texts).toEqual(Object.values(copy.feedback.ballotRefused));
    expect(new Set(texts).size).toBe(codes.length);
  }
});
