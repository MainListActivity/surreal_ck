import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { DateTime, RecordId } from "surrealdb";
import { RosterMeetingService } from "./roster";
import type { RosterSettlementStore, SettlementReceipt } from "./roster-settlement";
import { PrivateMeetingSfu, type SfuActor } from "./sfu";
import { SfuStateStore } from "./sfu-persistence";
import { getWorkerLivenessSnapshot, resetWorkerLiveness } from "../quota/worker-liveness";
import { createHealthRoutes } from "../routes/health";
import { startServer } from "../startup";
import type { EvidenceJobs } from "./evidence-jobs";

// 真实 SFU 控制面 + 真实快照 + 真实恢复逻辑；只替换 LiveKit 上游与数据库会话。
const config = {
  privateUrl: "http://127.0.0.1:18780", signalUrl: "http://127.0.0.1:18783",
  key: "ck-tests", secret: "test-secret-test-secret-test-secret", maxSeats: 20,
};
const workspace = "ws_recovery";
const host: SfuActor = {
  workspace, subject: "roster-host", name: "主持人", workspaceAdmin: true, expiresAt: Date.now() + 3600_000,
};

type MeetingRow = { status: "open" | "closed"; room_id?: string; settlement_pending?: boolean } | null;

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function restarted(meetingIds: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "roster-recovery-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const upstream = { rooms: [] as string[], created: 0, deleted: [] as string[], removed: [] as string[], down: false };
  const admin = {
    createRoom: async ({ name }: { name: string }) => { upstream.created++; upstream.rooms.push(name); return new Room({ name }); },
    listRooms: async () => {
      if (upstream.down) throw new Error("livekit down");
      return upstream.rooms.map((name) => new Room({ name }));
    },
    deleteRoom: async (name: string) => {
      upstream.deleted.push(name);
      upstream.rooms = upstream.rooms.filter((room) => room !== name);
    },
    removeParticipant: async (_room: string, identity: string) => { upstream.removed.push(identity); },
    updateParticipant: async () => new ParticipantInfo(),
    listParticipants: async () => [],
  };
  const boot = (readonly = false) => {
    const sfu = new PrivateMeetingSfu(config, admin, Date.now, undefined, undefined, undefined, new SfuStateStore(dir, readonly));
    cleanups.push(() => sfu.close());
    return sfu;
  };
  const store = new SfuStateStore(dir);
  const before = new PrivateMeetingSfu(config, admin, Date.now, undefined, undefined, undefined, store);
  const rooms: Record<string, string> = {};
  const rows: Record<string, MeetingRow> = {};
  for (const id of meetingIds) {
    const key = `roster_meeting:${id}`;
    rooms[id] = (await before.startRoster(host, 2, undefined, undefined, undefined, key)).id;
    rows[key] = { status: "open", room_id: rooms[id] };
  }
  await store.flush();
  before.close();
  upstream.created = 0;

  const db = { ready: true, reads: 0, hang: false };
  const getSession = async () => ({
    async query(_sql: string, vars?: Record<string, unknown>) {
      db.reads++;
      if (db.hang) return new Promise<never>(() => {});
      if (!db.ready) throw new Error("SurrealDB root connection is not initialized");
      const row = rows[`roster_meeting:${(vars?.id as RecordId).id}`];
      return [row ? [{ id: vars?.id as RecordId, admission: "direct", concurrency: "replace", ...row }] : []];
    },
  });
  const serve = (sfu: PrivateMeetingSfu, settlement?: Partial<RosterSettlementStore>, alerts?: unknown[], evidenceJobs?: Partial<EvidenceJobs>) => new RosterMeetingService({
    evidenceJobs: evidenceJobs as EvidenceJobs | undefined,
    media: sfu, getSession, getPepper: () => "x".repeat(32), settlement: settlement as RosterSettlementStore | undefined,
    companyAlert: async (alert) => { alerts?.push(alert); },
  });
  return { boot, serve, upstream, rooms, rows, db };
}

const admissible = (sfu: PrivateMeetingSfu, room: string) => sfu.credentials(host, room).then(() => 200, (error: { status?: number }) => error.status);

async function untilAdmitted(sfu: PrivateMeetingSfu, room: string, timeout = 20_000) {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    if (await admissible(sfu, room) === 200) return performance.now() - start;
    await Bun.sleep(10);
  }
  throw new Error("会议未在期限内恢复");
}

function silence() {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(() => spy.mockRestore());
  return spy;
}

for (const seconds of [1, 5]) {
  test(`数据库晚 ${seconds} 秒就绪：就绪前 503，就绪后 2.5 秒内可入会`, async () => {
    silence();
    const world = await restarted(["live"]);
    world.db.ready = false;
    const sfu = world.boot();
    const recovery = world.serve(sfu).recoverMedia();
    await sfu.whenReady();
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      expect(await admissible(sfu, world.rooms.live!)).toBe(503);
      await Bun.sleep(50);
    }
    world.db.ready = true;
    const elapsed = await untilAdmitted(sfu, world.rooms.live!);
    console.info(`[recovery-timing] 数据库晚 ${seconds}s：就绪到可入会 ${Math.round(elapsed)}ms`);
    expect(elapsed).toBeLessThan(2500);
    await recovery;
    expect(world.upstream).toMatchObject({ created: 0, deleted: [], removed: [] });
  }, 30_000);
}

for (const seconds of [1, 5]) {
  test(`启动流程：数据库晚 ${seconds} 秒，握手完成后立即恢复，开始监听时已可入会`, async () => {
    silence();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warn.mockRestore());
    const world = await restarted(["live"]);
    world.db.ready = false;
    const sfu = world.boot();
    const service = world.serve(sfu);
    const upAt = performance.now() + seconds * 1000;
    let connectedAt = 0;
    let atListen: unknown;
    const running = await startServer({
      host: "127.0.0.1", port: 18081, envName: "test", backgroundWorkers: false,
      probeNativeQuotaHttp: async () => {}, initRootConnection: async () => {},
      checkRootConnection: async () => { world.db.ready ||= performance.now() >= upAt; return world.db.ready; },
      verifyNativeQuotaRootHandshake: async () => { connectedAt = performance.now(); },
      ensureSystemSchema: async () => { expect(world.db.reads).toBe(0); },
      seedSystemAdmins: async () => {}, seedQuotaPlans: async () => {}, migrateAllWorkspaces: async () => {},
      createApp: () => ({ fetch: () => new Response("ok"), startMeetingRecovery: () => service.startRecovery() }),
      serve: () => ({ stop() {} }), closeRootConnection: async () => {},
    });
    atListen = await admissible(sfu, world.rooms.live!);
    const now = performance.now();
    console.info(`[recovery-timing] 启动流程，数据库晚 ${seconds}s：握手完成到可入会 ${Math.round(now - connectedAt)}ms，数据库就绪到可入会 ${Math.round(now - upAt)}ms`);
    expect(atListen).toBe(200);
    expect(now - connectedAt).toBeLessThan(500);
    await running.shutdown("test");
  }, 20_000);
}

test("数据库一直不就绪：始终 503、重试有界、不散房，关停立即返回", async () => {
  silence();
  const world = await restarted(["live"]);
  world.db.ready = false;
  const sfu = world.boot();
  const recovery = world.serve(sfu).startRecovery();
  for (const until = Date.now() + 4000; Date.now() < until; await Bun.sleep(100)) {
    expect(await admissible(sfu, world.rooms.live!)).toBe(503);
  }
  // 0、0.25、0.75、1.75、3.75 秒各一次；既不忙等也不重叠。
  expect(world.db.reads).toBeGreaterThanOrEqual(4);
  expect(world.db.reads).toBeLessThanOrEqual(6);
  const stopping = performance.now();
  await recovery.stop();
  expect(performance.now() - stopping).toBeLessThan(200);
  const reads = world.db.reads;
  world.db.ready = true;
  await Bun.sleep(2200);
  expect(world.db.reads).toBe(reads);
  expect(await admissible(sfu, world.rooms.live!)).toBe(503);
  expect(world.upstream).toMatchObject({ created: 0, deleted: [], removed: [] });
}, 15_000);

test("读取挂起也不阻塞关停，且只占用一次在途读取", async () => {
  silence();
  const world = await restarted(["live"]);
  world.db.hang = true;
  const sfu = world.boot();
  const recovery = world.serve(sfu).startRecovery();
  await Bun.sleep(1500);
  expect(world.db.reads).toBe(1);
  expect(await admissible(sfu, world.rooms.live!)).toBe(503);
  await recovery.stop();
  expect(world.upstream.deleted).toEqual([]);
});

test("恢复中途失败：已恢复的会议立即可入会，失败的保持 503 并在重试后恢复", async () => {
  silence();
  const world = await restarted(["good", "flaky"]);
  const flaky = world.rows["roster_meeting:flaky"]!;
  let broken = true;
  Object.defineProperty(world.rows, "roster_meeting:flaky", { get() { if (broken) throw new Error("query failed"); return flaky; } });
  const sfu = world.boot();
  const recovery = world.serve(sfu).recoverMedia();
  expect(await untilAdmitted(sfu, world.rooms.good!)).toBeLessThan(500);
  expect(await admissible(sfu, world.rooms.flaky!)).toBe(503);
  broken = false;
  expect(await untilAdmitted(sfu, world.rooms.flaky!)).toBeLessThan(2500);
  await recovery;
  expect(world.upstream).toMatchObject({ created: 0, deleted: [], removed: [] });
});

test("媒体服务晚就绪：不把空清单当作无需恢复", async () => {
  silence();
  const world = await restarted(["live"]);
  world.upstream.down = true;
  const sfu = world.boot();
  const recovery = world.serve(sfu).recoverMedia();
  await Bun.sleep(600);
  expect(await admissible(sfu, world.rooms.live!)).toBe(503);
  world.upstream.down = false;
  expect(await untilAdmitted(sfu, world.rooms.live!)).toBeLessThan(2500);
  await recovery;
});

test("重启前已结束、收尾中、已删除或已换房的会议都不恢复", async () => {
  const ids = ["live", "closed", "settling", "receipted", "removed", "moved"];
  const world = await restarted(ids);
  world.rows["roster_meeting:closed"]!.status = "closed";
  world.rows["roster_meeting:settling"]!.settlement_pending = true;
  world.rows["roster_meeting:removed"] = null;
  world.rows["roster_meeting:moved"]!.room_id = "another-room";
  const settlement: Partial<RosterSettlementStore> = {
    lookup: async (_db, meeting) => meeting === "roster_meeting:receipted"
      ? { closed_at: new DateTime(), room: world.rooms.receipted } as SettlementReceipt : undefined,
  };
  const sfu = world.boot();
  await world.serve(sfu, settlement).recoverMedia();
  expect(await admissible(sfu, world.rooms.live!)).toBe(200);
  for (const id of ids.slice(1)) expect([id, await admissible(sfu, world.rooms[id]!)]).toEqual([id, 403]);
  expect(world.upstream.deleted.sort()).toEqual(ids.slice(1).map((id) => `ck-meeting-${world.rooms[id]}`).sort());
  expect(world.upstream).toMatchObject({ created: 0, removed: [] });
});

test("发布重叠期：桥接只读副本恢复在开会议但不散房，正式进程只散一次，双方都不建房不踢人", async () => {
  const world = await restarted(["live", "closed"]);
  world.rows["roster_meeting:closed"]!.status = "closed";
  const drained: string[] = [];
  const jobs = (name: string) => ({ start: () => { drained.push(name); } });
  const bridge = world.boot(true);
  const main = world.boot();
  await Promise.all([
    world.serve(bridge, undefined, [], jobs("bridge")).startRecovery().settled,
    world.serve(main, undefined, [], jobs("main")).startRecovery().settled,
  ]);
  for (const sfu of [bridge, main]) expect(await admissible(sfu, world.rooms.live!)).toBe(200);
  expect(await admissible(bridge, world.rooms.closed!)).toBe(503);
  expect(await admissible(main, world.rooms.closed!)).toBe(403);
  expect(world.upstream).toMatchObject({ created: 0, deleted: [`ck-meeting-${world.rooms.closed}`], removed: [] });
  // 封存队列只由正式进程续跑。
  expect(drained).toEqual(["main"]);
});

test("发布重叠期：另一后端刚预留的开会凭证不被清掉，超时残留才散房并告警一次", async () => {
  const world = await restarted(["starting", "stale"]);
  for (const id of ["starting", "stale"]) world.rows[`roster_meeting:${id}`]!.room_id = undefined;
  const receipts: Record<string, Partial<SettlementReceipt>> = {
    "roster_meeting:starting": { start_token: "a", start_reserved_at: new DateTime(new Date()) },
    "roster_meeting:stale": { start_token: "b", start_reserved_at: new DateTime(new Date(Date.now() - 60_000)) },
  };
  const failed: string[] = [];
  const settlement: Partial<RosterSettlementStore> = {
    lookup: async (_db, meeting) => receipts[meeting] as SettlementReceipt,
    failedStart: async (_db, meeting) => { failed.push(meeting); },
    recordFailure: async () => {}, alertDue: async () => true, markAlerted: async () => {},
  };
  const alerts: unknown[] = [];
  const sfu = world.boot();
  const recovery = world.serve(sfu, settlement, alerts).recoverMedia();
  await Bun.sleep(600);
  expect(world.upstream.deleted).toEqual([`ck-meeting-${world.rooms.stale}`]);
  expect(await admissible(sfu, world.rooms.starting!)).toBe(503);
  // 另一后端完成开会：凭证转正、会议写入房间号。
  receipts["roster_meeting:starting"] = { room: world.rooms.starting };
  world.rows["roster_meeting:starting"]!.room_id = world.rooms.starting;
  expect(await untilAdmitted(sfu, world.rooms.starting!)).toBeLessThan(2500);
  await recovery;
  expect(failed).toEqual(["roster_meeting:stale"]);
  expect(alerts).toHaveLength(1);
  expect(world.upstream).toMatchObject({ created: 0, removed: [] });
});

const patrolStatus = async () => {
  const response = await createHealthRoutes({ checkHealthProbe: async () => true, checkRootConnection: async () => true }).request("/health");
  const body = await response.json() as { quotaWorker: { loops: { loop: string }[] } };
  return body.quotaWorker.loops.find((entry) => entry.loop === "roster-meeting-settlement");
};

test("到期结算巡检登记进 /health：正常、故障、业务拒绝、未启动各自可辨", async () => {
  silence();
  resetWorkerLiveness();
  cleanups.push(resetWorkerLiveness);
  const { HttpError } = await import("../http-error");
  const world = await restarted([]);
  const patrol = async (due: () => Promise<SettlementReceipt[]>, attention?: () => Promise<never>) => {
    resetWorkerLiveness();
    const deferred: unknown[] = [];
    const stop = world.serve(world.boot(), { due, attention, defer: async (row) => { deferred.push(row); },
      recordFailure: async () => {}, alertDue: async () => false }, [], {}).startSettlementPatrol();
    await Bun.sleep(20);
    await stop?.();
    return { status: await patrolStatus(), deferred: deferred.length };
  };
  const receipt = { database: workspace, meeting: "roster_meeting:live" } as SettlementReceipt;

  expect((await patrol(async () => [])).status).toEqual({
    loop: "roster-meeting-settlement", ok: true, ticks: 1, secondsSinceLastSuccess: expect.any(Number), consecutiveErrors: 0, lastError: null,
  } as never);
  expect((await patrol(async () => { throw new Error("db down"); })).status)
    .toMatchObject({ ok: false, ticks: 1, consecutiveErrors: 1, lastError: "Error", secondsSinceLastSuccess: null });
  // 依赖故障：处理完其余会议后才把本轮记为失败。
  expect(await patrol(async () => [receipt, receipt], async () => { throw new HttpError(503, "x", "x"); }))
    .toMatchObject({ deferred: 2, status: { ok: false, consecutiveErrors: 1, lastError: "RosterSettlementSweepError" } });
  // 单场会议的业务拒绝走该会议自己的告警，不把整个站点判为后台异常。
  expect(await patrol(async () => [receipt], async () => { throw new HttpError(409, "x", "x"); }))
    .toMatchObject({ deferred: 1, status: { ok: true, consecutiveErrors: 0 } });

  resetWorkerLiveness();
  const unwired = new RosterMeetingService({ media: world.boot(), getPepper: () => "x".repeat(32), requireEvidence: true });
  expect(unwired.startSettlementPatrol()).toBeUndefined();
  expect(await patrolStatus()).toMatchObject({ ok: false, ticks: 0, consecutiveErrors: 1, lastError: "NotStarted" });
  expect(getWorkerLivenessSnapshot().ok).toBeFalse();
});
