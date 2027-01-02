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

type UpstreamParticipant = { identity: string; name?: string; metadata?: string; canPublish?: boolean };
type Upstream = { rooms: string[]; deleted: string[]; participants?: Record<string, UpstreamParticipant[]> };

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
    listParticipants: async (name: string) => (upstream.participants?.[name] ?? []).map((p) => ({
      identity: p.identity, name: p.name ?? "", metadata: p.metadata ?? "",
      permission: { canPublish: p.canPublish !== false },
    })),
  };
}

/** 微任务泵：等后台成员册重建（fire-and-forget 触发）完成一轮。 */
async function pump(rounds = 8) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

const actor = (overrides: Partial<SfuActor> = {}): SfuActor => ({
  workspace: "workspace1", subject: "host", name: "主持人", expiresAt: Date.now() + 300_000, ...overrides,
});

/** v2 控制面身份：绑定到具体会议房间（内嵌 v2 房间号 + HMAC 摘要），生产上只有读库验证后的 v2 层持有。 */
const controllerSubject = `v2-controller:${"ab".repeat(32)}:testdigest`;
const controller = (overrides: Partial<SfuActor> = {}): SfuActor => actor({ subject: controllerSubject, ...overrides });

/** 测试用数据库验证链：模拟 v2 层按库内会议记录核对——只认正确的绑定身份。 */
const testVerifier = async (_workspace: string, _roomId: string, subject: string) => subject === controllerSubject;

function withVerifier(service: PrivateMeetingSfu): PrivateMeetingSfu {
  service.setControllerVerifier(testVerifier);
  return service;
}

/** 把 create() 建的房标记为 bridged（等价 createPromoted 的房壳属性），免起录制依赖。 */
function markBridged(service: PrivateMeetingSfu, roomId: string) {
  const internal = service as unknown as { rooms: Map<string, { bridged?: boolean }> };
  const room = internal.rooms.get(roomId);
  if (room) room.bridged = true;
}

const dirs: string[] = [];
async function stateDir() {
  const dir = await mkdtemp(join(tmpdir(), "sfu-state-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

test("桥接只读：变更类操作一律 503，信令与续租可服务", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const writable = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor();
  const room = await writable.create(host, 4);
  markBridged(writable, room.id);
  await writable.credentials(host, room.id);
  await store.flush();
  writable.close();

  // 桥接进程：同一目录只读收养，模拟发布切换期的短暂并存副本。
  const bridge = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined,
    new SfuStateStore(dir, true)));
  await bridge.whenReady();
  for (const mutate of [
    () => bridge.create(host, 4),
    () => bridge.kick(host, room.id, host.subject),
    () => bridge.end(host, room.id),
  ]) {
    await expect((async () => mutate())()).rejects.toMatchObject({ status: 503, code: "meeting-sfu-readonly" });
  }
  // 重进重建链在桥接期可服务：invite 是上游库内判定后的内存簿记，凭证与信令不断。
  // bridged 房控制操作只认 v2 控制面身份——快照 host 不参与授权。
  await bridge.invite(controller(), room.id, host.subject, "speaker");
  const renewed = await bridge.credentials(host, room.id);
  expect(renewed.url).toBeTruthy();
  expect(await bridge.authorizeSignal(renewed.token)).toBeDefined();
  // 快照 host 身份不得用于授权：即便与房壳 host 同名，收养房的控制操作也拒绝。
  await expect(bridge.invite(host, room.id, "anyone", "speaker")).rejects.toMatchObject({ status: 403 });

  // 名册房的撤权/结束在桥接期同样 503：assertMutable 在查房之前触发，与房间是否存在无关。
  await expect((async () => bridge.dropRoster(host.workspace, room.id, "someone"))()).rejects.toMatchObject({ status: 503, code: "meeting-sfu-readonly" });
  await expect((async () => bridge.endRoster(host.workspace, room.id))()).rejects.toMatchObject({ status: 503, code: "meeting-sfu-readonly" });
  bridge.close();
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

test("重启收养：房壳恢复、参与者不复活，权威链重建后信令可签发", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor();
  const room = await first.create(host, 4);
  markBridged(first, room.id);
  await first.invite(controller(), room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  const grant = await first.credentials(guest, room.id);
  await store.flush();
  first.close();

  // 模拟进程重启：上游房间仍在（departureTimeout 内），新实例按快照收养房壳。
  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await second.whenReady();
  // 旧票不复活：内存租约不随快照恢复，重进必须重新取票。
  expect(await second.authorizeSignal(grant.token)).toBeUndefined();
  // 权威链重建（库内判定 → invite）后重新取票，信令可签发。
  // bridged 房的 invite 只认 v2 控制面身份，快照 host 不参与授权。
  await expect(second.invite(host, room.id, "speaker", "speaker")).rejects.toMatchObject({ status: 403 });
  await second.invite(controller(), room.id, "speaker", "speaker");
  const renewed = await second.credentials(guest, room.id);
  expect(renewed.role).toBe("speaker");
  const lease = await second.authorizeSignal(renewed.token);
  expect(lease).toMatchObject({ roomId: room.id, publisher: true });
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
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor({ subject: "roster-host", workspaceAdmin: true });
  const room = await first.startRoster(host, 2, undefined, undefined, undefined, "meeting-1");
  await store.flush();
  first.close();

  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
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



test("参与者不落盘：收养空壳，重进须按权威链重建内存项", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor();
  const room = await first.create(host, 4);
  markBridged(first, room.id);
  await first.invite(controller(), room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  await first.credentials(guest, room.id);
  await store.flush();
  first.close();

  // 快照里的参与者只是落盘证据：bridged 房准入永不采用它——权威只在数据库与 v2 链。
  const loaded = await store.load();
  if (loaded.kind !== "ok") throw new Error("expected ok");
  // bridged 房不走证据重建：即便证据在盘，成员册也不会自动复活。

  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await second.whenReady();
  // 内存项未重建前：speaker 直取凭证被拒——权威链（v2 media_credentials 会先 invite）尚未背书。
  await expect(second.credentials(guest, room.id)).rejects.toMatchObject({ status: 403 });
  // 权威链重建（invite 即 v2 侧库内判定通过后的动作）后可取凭证并过信令。
  await second.invite(controller(), room.id, "speaker", "speaker");
  const renewed = await second.credentials(guest, room.id);
  expect(await second.authorizeSignal(renewed.token)).toBeDefined();
  // 主持人同样经 v2 链 invite 重建（生产私有会无内存 host 席，控制操作走控制身份）。
  await second.invite(controller(), room.id, host.subject, "speaker");
  const hostGrant = await second.credentials(host, room.id);
  expect(await second.authorizeSignal(hostGrant.token)).toBeDefined();
  second.close();
});

test("快照结构完整校验：字段畸形即按没有处理且拒绝删房", async () => {
  for (const mutate of [
    (snap: Record<string, unknown>) => { (snap.rooms as Record<string, unknown>[])[0]!.seats = "4"; },
    (snap: Record<string, unknown>) => { delete ((snap.rooms as Record<string, unknown>[])[0]!).expiresAt; },
    (snap: Record<string, unknown>) => { snap.presence = [{}]; },
    (snap: Record<string, unknown>) => { snap.version = 2; },
  ]) {
    const dir = await stateDir();
    const store = new SfuStateStore(dir);
    const upstream: Upstream = { rooms: [], deleted: [] };
    const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
    await first.create(actor(), 2);
    await store.flush();
    first.close();
    const loaded = await store.load();
    if (loaded.kind !== "ok") throw new Error("expected ok");
    const snap = JSON.parse(JSON.stringify(loaded.snapshot)) as Record<string, unknown>;
    mutate(snap);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "sfu-state.json"), JSON.stringify(snap));

    const live: Upstream = { rooms: ["ck-meeting-live-room"], deleted: [] };
    const second = new PrivateMeetingSfu(config, adminFor(live), Date.now, undefined, undefined, undefined, store);
    await second.whenReady();
    // 结构畸形 = 损坏 = 未知：绝不因未知删房。
    expect(live.deleted).toEqual([]);
    second.close();
  }
});

test("启动即清残余 tmp，写失败不被去重吞掉", async () => {
  const dir = await stateDir();
  const { writeFile, readFile, stat } = await import("node:fs/promises");
  const file = join(dir, "sfu-state.json");
  // 伪造残余 tmp 与一个合法快照。
  const store0 = new SfuStateStore(dir);
  const up0: Upstream = { rooms: [], deleted: [] };
  const seed = new PrivateMeetingSfu(config, adminFor(up0), Date.now, undefined, undefined, undefined, store0);
  await seed.create(actor(), 2);
  await store0.flush();
  seed.close();
  await writeFile(`${file}.tmp`, '{"partial":');
  // 新实例 load 即清 tmp。
  const store = new SfuStateStore(dir);
  await store.load();
  await expect(stat(`${file}.tmp`)).rejects.toThrow();

  // 写失败不被去重吞掉：篡改为只读目录制造写失败，相同内容恢复可写后必须再写。
  const upstream: Upstream = { rooms: [], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  await service.whenReady();
  const before = await readFile(file, "utf8");
  // 直接驱动 schedule 同一内容两次：中间制造一次失败。
  const target = JSON.parse(before) as { rooms: unknown[] };
  target.rooms.push({ id: "phantom", workspace: "w", host: "h", seats: 1, expiresAt: Date.now() + 1000, managed: false, locked: false, nextHand: 1 });
  const serialized = JSON.stringify(target);
  const { rm, mkdir, rmdir } = await import("node:fs/promises");
  await rm(file);
  // 失败注入：把 tmp 路径做成目录——writeFile 必败，且不受权限纠正影响。
  await mkdir(`${file}.tmp`);
  store.schedule(serialized);
  // 写失败必须向 await 方传播（撤权原子化依赖此语义）：拒绝而非静默成功。
  await expect(store.flush()).rejects.toThrow();
  // 写入确实失败：目标文件不存在（tmp 是目录，writeFile 必败）。
  await expect(readFile(file, "utf8")).rejects.toThrow();
  await rmdir(`${file}.tmp`);
  // 同样的内容再次 schedule 必须真的再写：失败那次不算写过（去重只认已落盘内容）。
  store.schedule(serialized);
  await store.flush();
  expect(await readFile(file, "utf8")).toBe(serialized);
  service.close();
});

test("名册管理房重接线前 authorizeSignal 拒签，重建内存项并重接线后恢复", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor({ subject: "roster-host", workspaceAdmin: true });
  const room = await first.startRoster(host, 2, undefined, undefined, undefined, "meeting-1");
  await first.credentials(host, room.id);
  await store.flush();
  first.close();

  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await second.whenReady();
  // 重接线前准入 503 可重试（needsRewire），绝不误答 403 也不放行。
  await expect(second.credentials(host, room.id)).rejects.toMatchObject({ status: 503 });
  // 重接线后主持人凭库内身份（workspaceAdmin）重建内存项，信令恢复。
  expect(second.attachRoster(host.workspace, room.id, undefined, () => {})).toBe(true);
  const renewed = await second.credentials(host, room.id);
  expect(await second.authorizeSignal(renewed.token)).toBeDefined();
  second.close();
});

test("未知活房：本地无内存态但上游活着一律 503 可重试，永不封存；上游明确死亡才按散房判", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  // 上游有一个快照毫无记录的房间（快照过期/丢失场景）。
  const orphanId = "11111111-1111-1111-1111-111111111111";
  const upstream: Upstream = { rooms: [`ck-meeting-${orphanId}`], deleted: [] };
  const calls: { closed: number } = { closed: 0 };
  const startDaily = async () => ({
    append: async () => {}, close: async () => { calls.closed++; },
    canStop: async () => true, stop: async () => {}, resume: () => {},
  });
  const service = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, startDaily as never, undefined, store));
  await service.whenReady();
  const host = actor();
  // 准入一律 503 而非 403：状态未知时误答 403 会终结客户端重连。
  await expect(service.credentials(host, orphanId)).rejects.toMatchObject({ status: 503 });
  await expect(service.invite(controller(), orphanId, "x", "speaker")).rejects.toMatchObject({ status: 503 });
  // 永不封存、永不删房。
  expect(calls.closed).toBe(0);
  expect(upstream.deleted).toEqual([]);
  // 负例：从未存在过的房间仍是普通 403。
  await expect(service.credentials(host, "22222222-2222-2222-2222-222222222222")).rejects.toMatchObject({ status: 403 });

  // 上游明确确认房间不存在（listRooms 成功且不再含）后：复查判死，准入回到 403 终态。
  upstream.rooms = [];
  const internal = service as unknown as { revalidateUnknown(): Promise<void> };
  await internal.revalidateUnknown();
  await expect(service.credentials(host, orphanId)).rejects.toMatchObject({ status: 403 });
  expect(calls.closed).toBe(0);
  service.close();
});

test("未知活房的信令准入：返回 unavailable 而非拒绝；确认死亡后恢复终态拒绝", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor();
  const room = await first.create(host, 4);
  const grant = await first.credentials(host, room.id);
  first.close();
  // 快照丢失（模拟快照文件损坏被按没有处理）但上游房间仍在。
  const { rm } = await import("node:fs/promises");
  await rm(join(dir, "sfu-state.json"), { force: true });
  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await second.whenReady();
  expect(await second.authorizeSignal(grant.token)).toBe("unavailable");
  // 负例：从未存在过的房间信令票据是真实拒绝（undefined → 403 终态）。
  const other = withVerifier(new PrivateMeetingSfu(config, adminFor({ rooms: [], deleted: [] }), Date.now, undefined, undefined, undefined, new SfuStateStore(await stateDir())));
  await other.whenReady();
  expect(await other.authorizeSignal(grant.token)).toBeUndefined();
  second.close();
  other.close();
});

test("控制身份绑定到具体房间：验证通过才缓存，A 房身份在 B 房无效，验证失败不绑定", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store);
  // 数据库验证链只认 roomA 的绑定身份——模拟 v2 层按库内会议记录核对媒体房间。
  const roomASubject = controllerSubject;
  service.setControllerVerifier(async (_w, roomId, subject) => subject === roomASubject && roomId === roomA);
  const host = actor();
  const roomA = (await service.create(host, 2)).id;
  const roomB = (await service.create(host, 2)).id;
  markBridged(service, roomA);
  markBridged(service, roomB);
  // 正确房间 + 正确身份：验证通过并缓存，invite 成功。
  await service.invite(controller(), roomA, "speaker", "speaker");
  // 同一身份用在 B 房：验证链拒绝（库内记录的媒体房间不符），invite 403。
  await expect(service.invite(controller(), roomB, "speaker", "speaker")).rejects.toMatchObject({ status: 403 });
  // 前缀相同但摘要/房间伪造的身份：验证失败不绑定，绝不按前缀放行。
  const forged = actor({ subject: `v2-controller:${"ff".repeat(32)}:forged` });
  await expect(service.invite(forged, roomA, "speaker", "speaker")).rejects.toMatchObject({ status: 403 });
  // 负例：无验证链（未接线）时空快照新实例面对的是未知活房——一律 503 可重试，
  // 绝不按前缀放行、也绝不误答 403 终结重连。
  const noVerifier = new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, new SfuStateStore(await stateDir()));
  await noVerifier.whenReady();
  await expect(noVerifier.invite(controller(), roomA, "speaker", "speaker")).rejects.toMatchObject({ status: 503 });
  service.close();
  noVerifier.close();
});

test("建房时绑定创建者控制身份：createPromoted 的房控制操作无需再次验证", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const daily = async () => ({
    append: async () => {}, close: async () => {}, canStop: async () => true, stop: async () => {}, resume: () => {},
  });
  const recordTrack = async () => "ok" as const;
  const admins = { ...adminFor(upstream), listParticipants: async () => [], updateRoomMetadata: async () => {} };
  const service = new PrivateMeetingSfu(config, admins as never, Date.now, recordTrack as never, daily as never, undefined, store);
  // 未注册验证链：建房绑定仍应自足——创建者即控制面。
  const room = await service.createPromoted(controller(), 4);
  await service.invite(controller(), room.id, "speaker", "speaker");
  // 负例：同前缀不同 digest 的身份不是创建者，控制操作拒绝。
  const other = actor({ subject: `v2-controller:${"cd".repeat(32)}:other` });
  await expect(service.invite(other, room.id, "speaker", "speaker")).rejects.toMatchObject({ status: 403 });
  service.close();
});

/** 独立房收养恢复链的通用搭建：建房→邀请→取票→落盘→新实例收养。 */
async function adoptIndependent(upstream: Upstream, dir: string, store: SfuStateStore, opts: { revoke?: boolean } = {}) {
  const first = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  const host = actor();
  const room = await first.create(host, 4);
  await first.invite(host, room.id, "speaker", "speaker");
  const guest = actor({ subject: "speaker" });
  const grant = await first.credentials(guest, room.id);
  const hostGrant = await first.credentials(host, room.id);
  if (opts.revoke) {
    const internal = first as unknown as { rooms: Map<string, { bySubject: Map<string, { id: string }> }> };
    const identity = internal.rooms.get(room.id)!.bySubject.get("speaker")!.id;
    await first.kick(host, room.id, identity);
    // 踢人驱出上游在真实环境即断连；本测试的假上游 removeParticipant 是空操作——
    // 恰好模拟 dot 要求的「仍连着但已撤权」极端窗。
  }
  await store.flush();
  first.close();
  const second = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await second.whenReady();
  return { room, guest, grant, hostGrant, host, second };
}

function upstreamJoin(upstream: Upstream, roomId: string, tokenPayloadSub: string, metadata = "", name = "参会人") {
  upstream.participants ??= {};
  upstream.participants[`ck-meeting-${roomId}`] ??= [];
  upstream.participants[`ck-meeting-${roomId}`]!.push({ identity: tokenPayloadSub, metadata, name });
}

function subOf(token: string): string {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string };
}

test("独立房收养：快照只作索引——重新取票前 503 可重试，取票复权后过信令", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, guest, grant, second } = await adoptIndependent(upstream, dir, store);
  upstreamJoin(upstream, room.id, subOf(grant.token).sub);
  // 首次触发返回 unavailable（503 语义：恢复进行中），后台重建完成。
  expect(await second.authorizeSignal(grant.token)).toBe("unavailable");
  await pump();
  // 索引恢复完成但租约未重建：仍 503 可重试——快照不背书授权，必须实时核验链重新取票。
  expect(await second.authorizeSignal(grant.token)).toBe("unavailable");
  // 重新取票（生产客户端重连期补缴租约同路径）：租约重建，原票信令即放行。
  await second.credentials(guest, room.id);
  const lease = await second.authorizeSignal(grant.token);
  expect(lease).toMatchObject({ roomId: room.id, publisher: true });
  second.close();
});

test("独立房收养：撤权证据是单向闸——仍连着也不复权", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, grant, second } = await adoptIndependent(upstream, dir, store, { revoke: true });
  upstreamJoin(upstream, room.id, subOf(grant.token).sub);
  expect(await second.authorizeSignal(grant.token)).toBe("unavailable");
  await pump();
  // 重建完成后仍 undefined→403 语义：撤权不误放。
  expect(await second.authorizeSignal(grant.token)).toBeUndefined();
  second.close();
});

test("独立房收养：快照无证据（旧格式/缺失）不补权", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, grant, second } = await adoptIndependent(upstream, dir, store);
  upstreamJoin(upstream, room.id, subOf(grant.token).sub);
  // 抹掉证据模拟旧版快照。
  const loaded = await store.load();
  if (loaded.kind !== "ok") throw new Error("expected ok");
  const snap = JSON.parse(JSON.stringify(loaded.snapshot)) as { rooms: { participants?: unknown }[] };
  delete snap.rooms[0]!.participants;
  await Bun.write(join(dir, "sfu-state.json"), JSON.stringify(snap));
  const third = withVerifier(new PrivateMeetingSfu(config, adminFor(upstream), Date.now, undefined, undefined, undefined, store));
  await third.whenReady();
  expect(await third.authorizeSignal(grant.token)).toBe("unavailable");
  await pump();
  expect(await third.authorizeSignal(grant.token)).toBeUndefined();
  second.close();
  third.close();
});

test("独立房收养：证据即权威——host 控制面纯凭快照恢复，不查上游在场或 metadata", async () => {
  const dir = await stateDir();
  const store = new SfuStateStore(dir);
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, host, hostGrant, second } = await adoptIndependent(upstream, dir, store);
  // 上游无人、无 metadata——恢复不查上游，host 成员册与租约纯凭证据重建。
  expect(await second.authorizeSignal(hostGrant.token)).toBe("unavailable");
  await pump();
  expect(await second.authorizeSignal(hostGrant.token)).toBeDefined();
  const invite = await second.invite(host, room.id, "latecomer", "listener");
  expect(invite.role).toBe("listener");
  second.close();
});

test("重启时信令等同席位取票，不从快照放行，取消和重复请求不占用等待位", async () => {
  const dir = await stateDir();
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, guest, grant, second } = await adoptIndependent(upstream, dir, new SfuStateStore(dir));
  try {
    upstreamJoin(upstream, room.id, subOf(grant.token).sub);
    expect(await second.authorizeSignal(grant.token)).toBe("unavailable");
    await pump();
    const cancel = new AbortController();
    const aborted = second.authorizeSignal(grant.token, cancel.signal);
    await pump();
    cancel.abort();
    expect(await aborted).toBe("unavailable");
    const signal = new AbortController().signal;
    const pending = second.authorizeSignal(grant.token, signal);
    await pump();
    expect(await second.authorizeSignal(grant.token, signal)).toBe("unavailable");
    await second.credentials(guest, room.id);
    expect(await pending).toMatchObject({ roomId: room.id, publisher: true });
  } finally { second.close(); }
});

test("独立房重启后的首次信令可等同席位取票，其他席位取票不能放行", async () => {
  const dir = await stateDir();
  const upstream: Upstream = { rooms: [], deleted: [] };
  const { room, guest, host, grant, second } = await adoptIndependent(upstream, dir, new SfuStateStore(dir));
  try {
    let settled = false;
    const first = second.authorizeSignal(grant.token, new AbortController().signal)
      .finally(() => { settled = true; });
    await pump();
    await second.credentials(host, room.id);
    await pump();
    expect(settled).toBe(false);
    await second.credentials(guest, room.id);
    expect(await first).toMatchObject({ roomId: room.id, identity: subOf(grant.token).sub, publisher: true });
  } finally { second.close(); }
});

test("重启首次信令等不到取票仍返回可重试状态，撤权席位也不能恢复", async () => {
  for (const revoke of [false, true]) {
    const dir = await stateDir();
    const upstream: Upstream = { rooms: [], deleted: [] };
    const { grant, second } = await adoptIndependent(upstream, dir, new SfuStateStore(dir), { revoke });
    try {
      const signal = new AbortController().signal;
      expect(await second.authorizeSignal(grant.token, signal)).toBe("unavailable");
      if (revoke) expect(await second.authorizeSignal(grant.token, signal)).toBeUndefined();
    } finally { second.close(); }
  }
});
