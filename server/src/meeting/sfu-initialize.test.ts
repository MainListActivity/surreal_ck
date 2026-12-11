import { expect, test } from "bun:test";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { PrivateMeetingSfu, type SfuActor } from "./sfu";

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

test("启动不删除上游遗留房间：旧版本活房在首发后原样保留", async () => {
  const upstream: Upstream = { rooms: ["ck-meeting-legacy-live", "ck-meeting-legacy-empty"], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now);
  // 触发 initialize（首次建房路径）。
  const room = await service.create(actor(), 2);
  expect(room.id).toBeTruthy();
  expect(upstream.deleted).toEqual([]);
  expect(upstream.rooms).toContain("ck-meeting-legacy-live");
  expect(upstream.rooms).toContain("ck-meeting-legacy-empty");
  service.close();
});

test("建房、凭证签发与散房路径不受去删房影响", async () => {
  const upstream: Upstream = { rooms: [], deleted: [] };
  const service = new PrivateMeetingSfu(config, adminFor(upstream), Date.now);
  const host = actor();
  const room = await service.create(host, 2);
  const grant = await service.credentials(host, room.id);
  expect(grant.token.length).toBeGreaterThan(0);
  await service.end(host, room.id);
  expect(upstream.deleted).toEqual([`ck-meeting-${room.id}`]);
  service.close();
});
