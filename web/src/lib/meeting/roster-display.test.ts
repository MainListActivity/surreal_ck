import { expect, test } from "bun:test";
import { isFutureMeeting, rosterDisplayStatus } from "./roster-display";

const now = Date.parse("2026-12-25T12:00:00Z");
const future = { status:"open" as const, scheduled_at:"2026-12-25T12:01:00Z" };
test("planned start does not imply the existing meeting admission is closed", () => {
  expect(rosterDisplayStatus(future, now)).toBe("scheduled");
  expect(rosterDisplayStatus({...future,room_id:"fixture"},now)).toBe("earlyRoom");
  expect(rosterDisplayStatus(future, now+60_000)).toBe("open");
});
test("pending settlement, closure and actual admission deadline take precedence", () => {
  expect(rosterDisplayStatus({...future,settlement_pending:true},now)).toBe("sealing");
  expect(rosterDisplayStatus({...future,status:"closed"},now)).toBe("ended");
  expect(rosterDisplayStatus({...future,ends_at:"2026-12-25T12:00:00Z"},now)).toBe("entryClosed");
});
test("future dates use exact absolute instant independent of time zone", () => {
  expect(isFutureMeeting("2026-12-25T20:00:00+08:00",now)).toBe(false);
  expect(isFutureMeeting("2026-12-25T05:00:00-07:00",now)).toBe(false);
  expect(isFutureMeeting("2026-12-25T20:00:01+08:00",now)).toBe(true);
  expect(isFutureMeeting(undefined,now)).toBe(false);
  expect(isFutureMeeting("invalid",now)).toBe(false);
});
