import { expect, test } from "bun:test";
import { signInErrorText } from "./shell";
import { shellEn } from "./shell.en";
import { shellZh } from "./shell.zh";

test("英文目录包含标识和客服，并只展示反馈短号", () => {
  expect(shellEn.brand).toBe("Jiji");
  expect(shellEn.support.name).toBe("Jiji Support");
  expect(shellEn.support.receipt("abcdefgh1234")).toContain("#abcdefgh.");
  expect(shellZh.support.name).toBe("吉吉客服");
});

test("登录壳只展示已知文案，临时失败给出重试和服务状态", () => {
  expect(signInErrorText("授权已过期", "zh", shellZh)).toBe("授权已过期");
  expect(signInErrorText("授权已过期", "en", shellEn)).toBe("Could not sign in. Please try again.");
  expect(signInErrorText("SYNTHETIC_PRIVATE_ERROR", "zh", shellZh)).toBe(shellZh.loginError);
  expect(signInErrorText("SYNTHETIC_PRIVATE_ERROR", "zh", shellZh, true)).toBe(shellZh.loginTemporarilyUnavailable);
  expect(signInErrorText("SYNTHETIC_PRIVATE_ERROR", "en", shellEn, true)).toBe(shellEn.loginTemporarilyUnavailable);
});

test("侧栏通知保留中文标点和数量，英文随未读数更新", () => {
  expect(shellZh.quotaNotificationsLabel(0)).toBe("配额通知");
  expect(shellZh.quotaNotificationsLabel(2)).toBe("配额通知，2 条未读");
  expect(shellZh.unreadNotifications(0)).toBe("0 条未读");
  expect(shellEn.quotaNotificationsLabel(2)).toBe("Quota notifications, 2 unread");
});

test("公开会议随页面词典提供客服名称和反馈回执，无需等待工作区外壳", async () => {
  const { meetingEn } = await import("./meeting.en");
  const { meetingZh } = await import("./meeting.zh");
  expect(meetingEn.support).toBe(shellEn.support);
  expect(meetingZh.support).toBe(shellZh.support);
  expect(meetingEn.support.receipt("abcdefgh1234")).not.toContain("1234");
});
