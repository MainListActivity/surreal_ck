import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "svelte/compiler";
import { checkMeetingSupport } from "../meeting/browser-support";
import { deviceErrorText } from "../meeting/local-media";
import { RosterRequestError } from "../meeting/roster";
import { meetingFeedback, rosterFieldText, rosterIssueText, tallyText, voterStandingText } from "./meeting";
import { meetingEn } from "./meeting.en";
import { meetingZh } from "./meeting.zh";

test("会议与邀请界面不硬编码中文文案（含无障碍属性和脚本）", () => {
  const directory = new URL("../../features/meeting/", import.meta.url);
  const files = readdirSync(directory).filter(file => file.endsWith(".svelte")).map(file => new URL(file, directory));
  files.push(new URL("../../components/InviteMemberDialog.svelte", import.meta.url));
  const violations: string[] = [];
  for (const file of files) {
    const ast = parse(readFileSync(file, "utf8"), { modern: true });
    function visit(node: unknown): void {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== "object") return;
      const fields = node as Record<string, unknown>;
      const value = fields.type === "Text" ? fields.data : fields.type === "Literal" ? fields.value
        : fields.type === "TemplateElement" ? (fields.value as { cooked?: unknown } | undefined)?.cooked
          : undefined;
      if (typeof value === "string" && /\p{Script=Han}/u.test(value)) {
        violations.push(`${file.pathname}: ${value.trim()}`);
      }
      for (const [key, child] of Object.entries(fields)) {
        if (key !== "metadata" && key !== "loc" && key !== "comments") visit(child);
      }
    }
    visit(ast.fragment);
    visit(ast.instance?.content);
    visit(ast.module?.content);
  }
  expect(violations).toEqual([]);
});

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
