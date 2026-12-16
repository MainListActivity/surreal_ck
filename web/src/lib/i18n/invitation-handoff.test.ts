import { expect, test } from "bun:test";
import { meetingEn } from "./meeting.en";
import { meetingZh } from "./meeting.zh";
import { settingsEn } from "./settings.en";
import { settingsZh } from "./settings.zh";

test("邀请人仅在返回一次性链接时私下转发，加入工作区不代表邮件送达", () => {
  expect(meetingZh.inviteMemberDialog.inviteInstructions("甲")).toContain("如果出现一次性邀请链接");
  expect(meetingEn.inviteMemberDialog.inviteInstructions("A")).toContain("If a one-time invitation link appears");
  expect(settingsZh.workspace.added).toContain("不代表邀请邮件已送达");
  expect(settingsEn.workspace.added).toContain("does not confirm email delivery");
});
