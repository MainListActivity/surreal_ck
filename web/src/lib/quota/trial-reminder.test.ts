import { expect, test } from "bun:test";
import { dismissTrialReminder, nextTrialCheck, trialReminderBand, trialReminderDismissed, trialReminderKey } from "./trial-reminder";

const day = 86_400_000;
test("7 / 3 / 1 天边界由服务端剩余毫秒决定，截止后与无效值不提醒", () => {
  expect([8 * day, 7 * day + 1, 7 * day, 3 * day + 1, 3 * day, day + 1, day, 1, 0, -1, NaN, Infinity]
    .map(trialReminderBand)).toEqual([null, null, 7, 7, 3, 3, 1, 1, null, null, null, null]);
  expect(nextTrialCheck(3 * day + 200)).toBe(200);
  expect(nextTrialCheck(day + 500)).toBe(500);
  expect(nextTrialCheck(day)).toBe(300_000);
});

test("同一试用同一档只打扰一次；下一档、换账号和另一工作区不串", () => {
  const memory = new Map<string, string>();
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, data: string) => { memory.set(key, data); } };
  const key = trialReminderKey("owner-test", "ws-a");
  const end = "2026-12-20T07:00:00.000Z";
  dismissTrialReminder(storage, key, end, 7);
  expect(trialReminderDismissed(storage, key, end, 7)).toBe(true);
  expect(trialReminderDismissed(storage, key, end, 3)).toBe(false);
  dismissTrialReminder(storage, key, end, 3);
  dismissTrialReminder(storage, key, end, 7); // stale second tab must not undo a more urgent dismissal
  expect(trialReminderDismissed(storage, key, end, 3)).toBe(true);
  expect(trialReminderDismissed(storage, key, end, 1)).toBe(false);
  expect(trialReminderDismissed(storage, key, "2026-12-27T07:00:00.000Z", 7)).toBe(false);
  expect(trialReminderDismissed(storage, trialReminderKey("member-test", "ws-a"), end, 7)).toBe(false);
  expect(trialReminderDismissed(storage, trialReminderKey("owner-test", "ws-b"), end, 7)).toBe(false);
});

test("无本地存储时，当前页面仍可关闭本档", () => {
  const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
  const key = trialReminderKey("owner-no-storage", "x");
  dismissTrialReminder(blocked, key, "2026-12-25", 1);
  expect(trialReminderDismissed(blocked, key, "2026-12-25", 1)).toBe(true);
});
