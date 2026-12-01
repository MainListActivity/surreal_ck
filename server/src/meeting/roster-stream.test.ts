import { expect, mock, test } from "bun:test";
import { RosterMeetingEvents, RosterStreamTokens } from "./roster-stream";

const scope = { database: "ws_fixture", meetingId: "roster_meeting:a" };

test("名册事件只唤醒对应库、会议和接收方，注销后停止投递", () => {
  const events = new RosterMeetingEvents();
  const admin = mock();
  const a = mock();
  const b = mock();
  const otherDatabase = mock();
  const otherMeeting = mock();
  events.subscribe({ ...scope, role: "admin" }, admin);
  const unsubscribe = events.subscribe({ ...scope, role: "creditor", passId: "a" }, a);
  events.subscribe({ ...scope, role: "creditor", passId: "b" }, b);
  events.subscribe({ ...scope, database: "ws_other", role: "creditor", passId: "a" }, otherDatabase);
  events.subscribe({ ...scope, meetingId: "roster_meeting:b", role: "admin" }, otherMeeting);

  events.publish(scope.database, scope.meetingId, { targetPassId: "a" });
  expect(admin).toHaveBeenCalledTimes(1);
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).not.toHaveBeenCalled();
  events.publish(scope.database, scope.meetingId, "admin");
  expect(admin).toHaveBeenCalledTimes(2);
  expect(a).toHaveBeenCalledTimes(1);
  unsubscribe();
  events.publish(scope.database, scope.meetingId, "all");
  expect(admin).toHaveBeenCalledTimes(3);
  expect(a).toHaveBeenCalledTimes(1);
  expect(b).toHaveBeenCalledTimes(1);
  expect(otherDatabase).not.toHaveBeenCalled();
  expect(otherMeeting).not.toHaveBeenCalled();
});

test("流票据绑定身份，60 秒到期，同一个票据只能成功兑换一次", () => {
  const binding = { ...scope, role: "creditor", passId: "roster_meeting_pass:a" } as const;
  let time = 1000;
  const tokens = new RosterStreamTokens<typeof binding>(() => time);
  const { streamToken, expiresInSec } = tokens.issue(binding);
  expect(streamToken).toMatch(/^[\w-]{43}$/u);
  expect(expiresInSec).toBe(60);
  expect(tokens.redeem(streamToken, ({ database }) => database === "ws_other")).toBeUndefined();
  expect(tokens.redeem(streamToken, ({ passId }) => passId === "roster_meeting_pass:b")).toBeUndefined();
  time += 59_999;
  expect(tokens.redeem(streamToken, () => true)).toEqual(binding);
  expect(tokens.redeem(streamToken, () => true)).toBeUndefined();

  const expired = tokens.issue(binding).streamToken;
  time += 60_000;
  expect(tokens.redeem(expired, () => true)).toBeUndefined();
  expect(tokens.redeem("some.oidc.jwt", () => true)).toBeUndefined();
});
