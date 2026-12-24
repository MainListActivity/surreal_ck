import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { HttpError } from "../http-error";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { startQuotaLoop } from "../quota/sweeps";
import { getWorkerLivenessSnapshot, resetWorkerLiveness } from "../quota/worker-liveness";
import type { ActiveBallotMeeting, BallotCoverage, CaptureOutcome } from "./roster-ballot-continuity";
import { BALLOT_SNAPSHOT_LOOP, RosterBallotMonitor, type BallotAlertRow } from "./roster-ballot-monitor";
import { RosterMeetingService } from "./roster";
import type { PrivateMeetingSfu } from "./sfu";

// 告警规则的确定性测试。真实数据库行为见 roster.integration.test.ts。
const MINUTE = 60_000;
let spy: ReturnType<typeof spyOn>;
beforeEach(() => { spy = spyOn(console, "error").mockImplementation(() => {}); resetWorkerLiveness(); });
afterEach(() => { spy.mockRestore(); resetWorkerLiveness(); });

function world() {
  const state = {
    now: Date.UTC(2026, 11, 24), down: false, sendDown: false, sent: [] as OpsAlert[], captured: [] as string[], preserved: [] as string[],
    active: [] as ActiveBallotMeeting[], rows: new Map<string, BallotAlertRow>(),
    capture: {} as Record<string, () => CaptureOutcome | Promise<CaptureOutcome>>, coverage: {} as Record<string, BallotCoverage | Error>,
  };
  const boot = () => new RosterBallotMonitor({
    active: async () => { if (state.down) throw new Error("db down"); return state.active; },
    capture: async (database) => { state.captured.push(database); return (state.capture[database] ?? (() => "unchanged" as const))(); },
    coverage: async (database) => {
      const value = state.coverage[database] ?? "covered";
      if (value instanceof Error) throw value;
      return value;
    },
    preserve: async (database) => { state.preserved.push(database); return false; },
  }, {
    load: async () => { if (state.down) throw new Error("db down"); return [...state.rows.values()]; },
    save: async (key, row) => { if (state.down) throw new Error("db down"); state.rows.set(key, row); },
    remove: async (key) => { state.rows.delete(key); },
  }, async (alert) => { if (state.sendDown) throw new Error("outlet down"); state.sent.push(alert); }, () => state.now);
  const rounds = async (monitor: RosterBallotMonitor, count: number) => {
    for (let round = 0; round < count; round++) { await monitor.scan().catch(() => undefined); state.now += MINUTE / 2; }
  };
  return { state, boot, rounds, keys: () => state.sent.map(({ key }) => key) };
}
const meeting = (database: string, remaining?: number): ActiveBallotMeeting => ({ database, meeting: "roster_meeting:a", remaining });
const fail = () => { throw new Error("query failed"); };

test("数据库断开后恢复：连续失败才告警，只发一次，恢复后通知一次；再次断开重新告警", async () => {
  const { state, boot, rounds, keys } = world();
  const monitor = boot();
  state.down = true;
  await rounds(monitor, 2);
  expect(keys()).toEqual([]);
  await rounds(monitor, 20);
  expect(state.sent).toMatchObject([{ key: "roster-ballot-snapshot-loop", severity: "warning", detail: { error: "Error", failures: 3 } }]);
  state.down = false;
  await rounds(monitor, 3);
  expect(keys()).toEqual(["roster-ballot-snapshot-loop", "roster-ballot-snapshot-loop:recovered"]);
  expect(state.sent[1]?.severity).toBe("info");
  state.down = true;
  await rounds(monitor, 3);
  expect(keys()).toHaveLength(3);
});

test("单个工作区失败不影响其他工作区；只为失败的工作区告警并通知恢复", async () => {
  const { state, boot, rounds, keys } = world();
  const monitor = boot();
  state.active = [meeting("ws_bad", 5 * 60 * MINUTE), meeting("ws_good", 6 * 60 * MINUTE), meeting("ws_free")];
  state.capture.ws_bad = fail;
  await expect(monitor.scan()).rejects.toThrow("1 场会议的表决快照未能采集");
  expect(new Set(state.captured)).toEqual(new Set(["ws_bad", "ws_good", "ws_free"]));
  await rounds(monitor, 30);
  expect(state.sent).toMatchObject([{ key: "roster-ballot-snapshot-stale:ws_bad", severity: "warning",
    detail: { workspace: "ws_bad", expiresAt: expect.any(String), meetings: 1, error: "Error" } }]);
  // 正常的工作区仍按 5 分钟间隔核对。
  expect(state.captured.filter((database) => database === "ws_good").length).toBeGreaterThanOrEqual(3);
  delete state.capture.ws_bad;
  await rounds(monitor, 2);
  expect(keys()).toEqual(["roster-ballot-snapshot-stale:ws_bad", "roster-ballot-snapshot-stale:ws_bad:recovered"]);
});

test("一个工作区无响应时，其他工作区照常采集", async () => {
  const { state, boot } = world();
  const release = Promise.withResolvers<CaptureOutcome>();
  state.active = [meeting("ws_hung", 5 * MINUTE), ...Array.from({ length: 8 }, (_, index) => meeting(`ws_${index}`, 60 * MINUTE))];
  state.capture.ws_hung = () => release.promise;
  const scanning = boot().scan();
  await Bun.sleep(20);
  expect(state.captured).toHaveLength(9);
  release.resolve("unchanged");
  await scanning;
});

test("业务拒绝和没有表决的会议不算故障；工作区未迁移算故障", async () => {
  const { state, boot, rounds, keys } = world();
  const monitor = boot();
  state.active = [meeting("ws_limit", 120 * MINUTE), meeting("ws_idle", 5 * MINUTE)];
  state.capture.ws_limit = () => { throw new HttpError(409, "meeting-archive-roster-limit", "x"); };
  state.capture.ws_idle = () => "skipped";
  for (let round = 0; round < 40; round++) { await monitor.scan(); state.now += MINUTE / 2; }
  expect(keys()).toEqual([]);
  state.active = [meeting("ws_old", 120 * MINUTE)];
  state.capture.ws_old = () => "unready";
  await rounds(monitor, 3);
  expect(state.sent).toMatchObject([{ key: "roster-ballot-snapshot-stale:ws_old", detail: { error: "meeting-ballot-snapshot-unready" } }]);
});

test("距到期 30 分钟内没有可用快照：最高级别告警一次，补上后通知恢复", async () => {
  const { state, boot, rounds, keys } = world();
  const monitor = boot();
  state.capture.ws_a = () => { throw new HttpError(409, "meeting-archive-roster-limit", "x"); };
  state.coverage.ws_a = "missing";
  state.active = [meeting("ws_a", 31 * MINUTE)];
  await monitor.scan();
  expect(keys()).toEqual([]);
  state.active = [meeting("ws_a", 29 * MINUTE)];
  await monitor.scan();
  await rounds(monitor, 5);
  expect(state.sent).toMatchObject([{ severity: "critical", title: "工作区即将到期，进行中的表决没有可用快照",
    detail: { workspace: "ws_a", meeting: "roster_meeting:a", expiresAt: new Date(state.now - 2.5 * MINUTE + 29 * MINUTE).toISOString(), reason: "meeting-archive-roster-limit" } }]);
  // 到期后问题仍在，不能误报恢复。
  state.active = [meeting("ws_a", -MINUTE)];
  await rounds(monitor, 3);
  expect(state.sent).toHaveLength(1);
  state.active = [meeting("ws_a", 5 * MINUTE)];
  delete state.capture.ws_a;
  await rounds(monitor, 2);
  expect(state.sent.at(-1)).toMatchObject({ severity: "info", detail: { outcome: "captured" } });
  expect(state.sent).toHaveLength(2);
});

test("采集失败但已有快照仍可用时不升级；无法确认时连续失败才升级", async () => {
  const { state, boot, rounds, keys } = world();
  const monitor = boot();
  state.active = [meeting("ws_a", 20 * MINUTE)];
  state.capture.ws_a = fail;
  await rounds(monitor, 4);
  expect(keys()).toEqual(["roster-ballot-snapshot-stale:ws_a"]);
  // 新发布的表决不在旧快照中。
  state.coverage.ws_a = new Error("unreadable");
  await monitor.published("ws_a", "roster_meeting:a");
  await rounds(monitor, 1);
  expect(state.sent.filter(({ severity }) => severity === "critical")).toHaveLength(1);
});

test("订阅突然终止、没有经过临近到期阶段也会告警；会议结束后关闭告警", async () => {
  const { state, boot, rounds } = world();
  const monitor = boot();
  state.active = [meeting("ws_a", -MINUTE)];
  state.coverage.ws_a = "missing";
  await rounds(monitor, 2);
  expect(state.captured).toEqual([]);
  expect(state.sent).toMatchObject([{ severity: "critical", title: "工作区已到期，进行中的表决没有可用快照" }]);
  state.active = [];
  await rounds(monitor, 2);
  expect(state.sent).toHaveLength(2);
  expect(state.sent[1]).toMatchObject({ severity: "info", detail: { workspace: "ws_a", outcome: "meeting-ended" } });
});

test("告警出口不可用时留到下一轮补发，先故障后恢复；重启后不重复告警", async () => {
  const { state, boot, rounds, keys } = world();
  state.active = [meeting("ws_a", 120 * MINUTE)];
  state.capture.ws_a = fail;
  state.sendDown = true;
  let monitor = boot();
  await rounds(monitor, 4);
  expect([keys(), state.rows.size]).toEqual([[], 0]);
  state.sendDown = false;
  await rounds(monitor, 1);
  expect([keys(), state.rows.size]).toEqual([["roster-ballot-snapshot-stale:ws_a"], 1]);
  monitor = boot();
  await rounds(monitor, 6);
  expect(keys()).toHaveLength(1);
  state.sendDown = true;
  delete state.capture.ws_a;
  await rounds(monitor, 2);
  state.sendDown = false;
  await rounds(monitor, 2);
  expect(keys()).toEqual(["roster-ballot-snapshot-stale:ws_a", "roster-ballot-snapshot-stale:ws_a:recovered"]);
  expect(state.rows.size).toBe(0);
});

test("/health：正常、连续失败、恢复和未启动各自可辨", async () => {
  const status = () => getWorkerLivenessSnapshot().loops.find(({ loop }) => loop === BALLOT_SNAPSHOT_LOOP);
  const { state, boot } = world();
  const monitor = boot();
  state.down = true;
  const loop = startQuotaLoop({ name: BALLOT_SNAPSHOT_LOOP, intervalMs: 10, random: () => 0, runOnce: () => monitor.scan() });
  await Bun.sleep(60);
  expect(status()).toMatchObject({ ok: false, lastError: "Error", secondsSinceLastSuccess: null });
  expect(status()!.consecutiveErrors).toBeGreaterThanOrEqual(2);
  state.down = false;
  for (let wait = 0; wait < 200 && status()!.consecutiveErrors; wait++) await Bun.sleep(10);
  expect(status()).toMatchObject({ ok: true, consecutiveErrors: 0 });
  loop.stop();
  await monitor.idle();

  resetWorkerLiveness();
  const unwired = new RosterMeetingService({ media: {} as PrivateMeetingSfu, getPepper: () => "x".repeat(32), requireEvidence: true });
  expect(unwired.startSettlementPatrol()).toBeUndefined();
  expect(status()).toMatchObject({ ok: false, ticks: 0, lastError: "NotStarted" });
});
