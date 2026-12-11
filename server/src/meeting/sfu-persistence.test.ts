import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { PrivateMeetingSfu, type SfuActor } from "./sfu";
import { SfuStateStore } from "./sfu-persistence";

const key = "ck-tests";
const secret = "test-secret-test-secret-test-secret";
const config = { privateUrl: "http://127.0.0.1:18780", signalUrl: "http://127.0.0.1:18783", key, secret, maxSeats: 4 };

type Upstream = { rooms: string[]; deleted: string[] };

function adminFor(upstream: Upstream) {
  return {
    createRoom: async ({ name }: { name: string }) => {
      upstream.rooms.push(name);
      return new Room({ name });
    },
    listRooms: async () => upstream.rooms.map((name) => new Room({ name })),
    deleteRoom: async (name: string) => {
      upstream.deleted.push(name);
      upstream.rooms = upstream.rooms.filter((room) => room !== name);
    },
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  };
}

const actor = (overrides: Partial<SfuActor> = {}): SfuActor => ({
  workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 300_000, ...overrides,
});

const dirs: string[] = [];
async function stateDir() {
  const dir = await mkdtemp(join(tmpdir(), "sfu-state-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

test("散会必删：最后一个房间关闭后快照文件不存在，无控制面状态残留", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const sfu = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor();
  const room = await sfu.create(host, 4);
  await store.flush();
  expect(await Bun.file(join(dir, "sfu-state.json")).exists()).toBe(true);
  await sfu.end(host, room.id);
  await store.flush();
  expect(await Bun.file(join(dir, "sfu-state.json")).exists()).toBe(false);
  sfu.close();
});

test("权限纠正：宽权限的既有目录与快照在写入后收紧为 0700/0600", async () => {
  const dir = await stateDir();
  const { chmod, writeFile, stat } = await import("node:fs/promises");
  await chmod(dir, 0o755);
  await writeFile(join(dir, "sfu-state.json"), JSON.stringify({ version: 1, rooms: [] }), { mode: 0o644 });
  const store = new SfuStateStore(dir);
  await store.load();
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(dir, "sfu-state.json"))).mode & 0o777).toBe(0o600);
});

test("重启收养：房间、参与者、租约与准入全部恢复，authorizeSignal 可签发", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor();
  const room = await first.create(host, 4);
  await first.invite(host, room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  const grant = await first.credentials(guest, room.id);
  await store.flush();
  first.close();

  // 模拟进程重启：上游房间仍在（departureTimeout 内），新实例按快照收养。
  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await second.whenReady();
  const renewed = await second.credentials(guest, room.id);
  expect(renewed.role).toBe("speaker");
  const lease = await second.authorizeSignal(renewed.token);
  expect(lease).toMatchObject({ roomId: room.id, publisher: true });
  // 旧票在租约有效期内同样可恢复信令。
  expect(await second.authorizeSignal(grant.token)).toBeDefined();
  expect(upstream.deleted).toEqual([]);
  second.close();
});

test("无快照（首装/未知）：上游遗留房间绝不删除", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: ["ck-meeting-00000000-0000-0000-0000-000000000000"], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await service.whenReady();
  expect(upstream.deleted).toEqual([]);
  expect(upstream.rooms).toContain("ck-meeting-00000000-0000-0000-0000-000000000000");
  service.close();
});

test("上游已散的录制房：不收养且补走封存入队路径", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const calls: { resume?: boolean; closed: number; stopped: number } = { closed: 0, stopped: 0 };
  const startDaily = async (_w: string, _r: string, _h: string, _at: number, resume?: boolean) => {
    calls.resume = resume;
    return {
      append: async () => {},
      close: async () => { calls.closed++; },
      canStop: async () => true,
      stop: async () => { calls.stopped++; },
      resume: () => {},
    };
  };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, startDaily as never, undefined, store);
  const host = actor();
  const room = await first.create(host, 4);
  // 直接捏造持久态：手工标记录制中（等价于 startDailyRecording 之后的快照）。
  await store.flush();
  first.close();
  const loaded = await store.load();
  if (loaded.kind !== "ok") throw new Error("expected ok snapshot");
  const snapshot = loaded.snapshot;
  snapshot.rooms[0]!.recording = true;
  snapshot.rooms[0]!.id = room.id;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "sfu-state.json"), JSON.stringify(snapshot));

  // 重启时上游房间已散（emptyTimeout 到期或实例重建）。
  upstream.rooms = [];
  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, startDaily as never, undefined, store);
  await second.whenReady();
  await expect(second.credentials(host, room.id)).rejects.toMatchObject({ status: 403 });
  expect(calls).toMatchObject({ resume: true, closed: 1, stopped: 1 });
  second.close();
});

test("收养的管理房重接线前准入 503、attachRoster 后恢复", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor({ subject: "roster-host", workspaceAdmin: true });
  const room = await first.startRoster(host, 2, undefined, undefined, undefined, "meeting-1");
  await store.flush();
  first.close();

  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await second.whenReady();
  expect(second.adoptedManagedRooms()).toEqual([{ workspace: "workspace1", roomId: room.id, meetingId: "meeting-1" }]);
  await expect(second.credentials(host, room.id)).rejects.toMatchObject({ status: 503 });
  const recording = { append: async () => {} };
  expect(second.attachRoster("workspace1", room.id, recording, () => {})).toBe(true);
  expect(second.adoptedManagedRooms()).toEqual([]);
  const grant = await second.credentials(host, room.id, true);
  expect(grant.role).toBe("host");
  second.close();
});


test("损坏快照：拒绝删除上游存活房间，且不阻塞新会议创建", async () => {
  const dir = await stateDir();
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "sfu-state.json"), "{not json");
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: ["ck-meeting-live-room"], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await service.whenReady();
  // 快照损坏意味着状态未知而非「没有会议」：存活房间必须原样保留。
  expect(upstream.deleted).toEqual([]);
  expect(upstream.rooms).toContain("ck-meeting-live-room");
  const room = await service.create(actor(), 2);
  expect(room.id).toBeTruthy();
  service.close();
});



test("撤权参与者如实落盘并在收养后保持撤权，不可凭旧票重连", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor();
  const room = await first.create(host, 4);
  await first.invite(host, room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  const grant = await first.credentials(guest, room.id);
  // 撤权（与 releasePromoted 相同的内存语义：revoked + 租约归零）。
  const internal = first as unknown as { rooms: Map<string, { participants: Map<string, { revoked: boolean; leaseUntil: number }> }> };
  const victim = [...internal.rooms.get(room.id)!.participants.values()].find((p) => (p as unknown as { memberSubject: string }).memberSubject === "speaker");
  victim!.revoked = true;
  victim!.leaseUntil = 0;
  // 触发一次串行变更让快照写穿。
  await first.credentials(host, room.id);
  await store.flush();
  first.close();

  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await second.whenReady();
  // 旧票在形式上仍有效，但 revoked 状态随快照恢复，信令拒签。
  expect(await second.authorizeSignal(grant.token)).toBeUndefined();
  // 以同身份重新取凭证同样被拒（mintCredentials 查 revoked）。
  await expect(second.credentials(guest, room.id)).rejects.toMatchObject({ status: 403 });
  second.close();
});

test("租约已到期的参与者收养时不复活", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor();
  const room = await first.create(host, 4);
  await first.invite(host, room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  const grant = await first.credentials(guest, room.id);
  // host 同样在会（租约未过期），作为对照验证过期只影响该参与者。
  await first.credentials(host, room.id);
  await store.flush();
  first.close();

  // 停机时间超过租约：把 guest 租约改到过去（等价语义）。
  const loaded = await store.load();
  if (loaded.kind !== "ok") throw new Error("expected ok");
  const snapshot = loaded.snapshot;
  for (const participant of snapshot.rooms[0]!.participants) {
    if (participant.memberSubject === "speaker") participant.leaseUntil = Date.now() - 1000;
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "sfu-state.json"), JSON.stringify(snapshot));

  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await second.whenReady();
  // 过期租约不复活：旧票拒签。
  expect(await second.authorizeSignal(grant.token)).toBeUndefined();
  // 但房间与 host 的未过期租约照常恢复——过期只影响该参与者。
  const hostGrant = await second.credentials(host, room.id);
  expect(await second.authorizeSignal(hostGrant.token)).toBeDefined();
  second.close();
});

test("名册管理房重接线前 authorizeSignal 拒签，attachRoster 后恢复", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  const host = actor({ subject: "roster-host", workspaceAdmin: true });
  const room = await first.startRoster(host, 2, undefined, undefined, undefined, "meeting-1");
  // 名册主持是工作区成员，经成员凭证路径入会（rosterCredentials 是外部会话通道）。
  const grant = await first.credentials(host, room.id);
  await store.flush();
  first.close();

  const second = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await second.whenReady();
  // 重接线前：即使票在有效期内，信令也拒签。
  expect(await second.authorizeSignal(grant.token)).toBeUndefined();
  // 重接线后恢复。
  expect(second.attachRoster(host.workspace, room.id, undefined, () => {})).toBe(true);
  expect(await second.authorizeSignal(grant.token)).toBeDefined();
  second.close();
});
