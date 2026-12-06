import { expect, test } from "bun:test";
import { checkMeetingSupport } from "../meeting/browser-support";
import { deviceErrorText } from "../meeting/local-media";
import { RosterRequestError } from "../meeting/roster";
import { minutesErrorText, minutesFieldCode, meetingFeedback, rosterFieldText, rosterIssueText, tallyText, voterStandingText } from "./meeting";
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
  expect(voterStandingText(standing, "en", meetingEn.voting)).toContain("Secured creditors: CNY 1,250.5");
  const grouped = { groups: [], status: "all_passed" as const, summaryText: "原法定计票结果。" };
  expect(tallyText(grouped, undefined, "zh", meetingZh.voting)).toBe(grouped.summaryText);
  expect(tallyText(grouped, undefined, "en", meetingEn.voting)).toContain("within 10 days");
  expect(meetingEn.inviteMemberDialog.inviteInstructions("原工作区名称")).toContain("“原工作区名称”");
});

test("会议纪要支持状态码和旧中文记录，旧诊断只在中文界面显示", () => {
  expect(minutesFieldCode("待确认", meetingZh.feedback.minutesDecision)).toBe("pending");
  expect(minutesFieldCode("pending", meetingZh.feedback.minutesDecision)).toBe("pending");
  expect(minutesFieldCode("金额", meetingZh.feedback.minutesChecks)).toBe("amount");
  expect(minutesErrorText("modelEmpty", "en", meetingEn)).toBe(meetingEn.feedback.minutesFailure.modelEmpty);
  expect(minutesErrorText("旧诊断", "en", meetingEn)).toBe(meetingEn.meetingNotes.unknownCause);
  expect(minutesErrorText("旧诊断", "zh", meetingZh)).toBe("旧诊断");
  const standing = { threshold: "ordinary", basis: "amount", votingWeight: 800, groupSummary: {} } as const;
  expect(voterStandingText(standing, "en", meetingEn.voting)).toContain("CNY 800");
});
