import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { MeetingV2 } from "./meeting-v2-state";
import type { MeetingRoomState, MeetingStore } from "./meeting-v2-state";

const key = "test-key-test-key";
const digest = (domain: string, value: string) =>
  createHmac("sha256", key).update(JSON.stringify(["meeting-v2", domain, value])).digest("hex");

const v2room = "ab".repeat(32);
const sfuRoom = "11111111-1111-1111-1111-111111111111";
const database = "ws1";

function stateOf(overrides: Partial<MeetingRoomState> = {}): MeetingRoomState {
  return {
    host: "member:x", expires: Date.now() + 3600_000, ended: false, version: 1, locked: false,
    invite: null, members: [], invitees: [], guests: {}, signals: {},
    media: { topology: "sfu", generation: 1, room: sfuRoom },
    ...overrides,
  } as MeetingRoomState;
}

function storeWith(state: MeetingRoomState | null, id = v2room): MeetingStore {
  return {
    read: async (_db, room) => state && room === id ? { revision: 1, state } : null,
    write: async () => true,
  };
}

const validSubject = `v2-controller:${v2room}:${digest(database, v2room)}`;

test("控制身份以数据库会议记录为准：正确绑定通过，伪造/串房/散会/错房一律拒绝", async () => {
  const service = new MeetingV2(storeWith(stateOf()), key);
  // 正例：摘要正确 + 库内会议活跃 + 媒体房间正是被操作的 SFU 房。
  expect(await service.verifyController(database, sfuRoom, validSubject)).toBe(true);

  // 负例①：前缀正确但摘要伪造（不知道 HMAC 密钥）。
  expect(await service.verifyController(database, sfuRoom, `v2-controller:${v2room}:forged`)).toBe(false);
  // 负例②：摘要真实但串房——A 会议的控制身份操作 B 会议的 SFU 房。
  expect(await service.verifyController(database, "22222222-2222-2222-2222-222222222222", validSubject)).toBe(false);
  // 负例③：摘要对应别的 v2 房间（digest 输入不含本房）。
  const otherV2 = "cd".repeat(32);
  const otherSubject = `v2-controller:${otherV2}:${digest(database, otherV2)}`;
  expect(await service.verifyController(database, sfuRoom, otherSubject)).toBe(false);
  // 负例④：旧格式（无内嵌房间号）或畸形主体。
  expect(await service.verifyController(database, sfuRoom, "v2-controller:testdigest")).toBe(false);
  expect(await service.verifyController(database, sfuRoom, "v2-controller:")).toBe(false);

  // 负例⑤：会议已结束——即便摘要与房间都对，控制面不再有任何权限。
  const ended = new MeetingV2(storeWith(stateOf({ ended: true })), key);
  expect(await ended.verifyController(database, sfuRoom, validSubject)).toBe(false);
  // 负例⑥：会议已过期。
  const expiredService = new MeetingV2(storeWith(stateOf({ expires: Date.now() - 1 })), key);
  expect(await expiredService.verifyController(database, sfuRoom, validSubject)).toBe(false);
  // 负例⑦：库内会议记录不存在。
  const missing = new MeetingV2(storeWith(null), key);
  expect(await missing.verifyController(database, sfuRoom, validSubject)).toBe(false);
  // 负例⑧：会议存在但媒体仍是 mesh（从未升级到该 SFU 房）。
  const mesh = new MeetingV2(storeWith(stateOf({ media: { topology: "mesh", generation: 1 } } as never)), key);
  expect(await mesh.verifyController(database, sfuRoom, validSubject)).toBe(false);
  // 负例⑨：库读取失败（异常）按拒绝判——unknown 不放行。
  const failing: MeetingStore = { read: async () => { throw new Error("db down"); }, write: async () => true };
  const down = new MeetingV2(failing, key);
  expect(await down.verifyController(database, sfuRoom, validSubject)).toBe(false);
});
