import { expect, test } from "bun:test";
import { MeetingV2, type MeetingRoomState, type MeetingStore } from "./meeting-v2-state";

// 正常（可写）进程的媒体同步回归：end 必须始终同步媒体——含带 action=status 的变体，
// 否则库内已结束、LiveKit 房间仍在，半完成。status 跳过只属 guest_host 纯读轮询。

const key = "sync-test-key-sync-test";
const database = "ws1";
const v2room = "ab".repeat(32);
const joinId = "cd".repeat(32);
const sfuRoom = "11111111-1111-1111-1111-111111111111";

function sfuState(host: string): MeetingRoomState {
  return {
    host, expires: Date.now() + 3600_000, ended: false, version: 1, locked: false,
    invite: null,
    members: [{ member: host, join_id: joinId, name: "主持人", lease: Date.now() + 300_000 }],
    invitees: [], guests: {}, signals: {},
    media: { topology: "sfu", generation: 1, room: sfuRoom },
  } as unknown as MeetingRoomState;
}

function fixture() {
  const endCalls: string[] = [];
  const participantReads: string[] = [];
  let state: MeetingRoomState | null = null;
  const store: MeetingStore = {
    read: async (_db, room) => room === v2room && state ? { revision: 1, state } : null,
    write: async (_db, _room, _revision, next) => {
      state = JSON.parse(JSON.stringify(next)) as MeetingRoomState;
      return true;
    },
  };
  // 结构化替身：只覆盖 syncMedia 路径用到的方法——end 记录调用，其余按空房应答。
  const sfu = {
    isReadonly: false,
    setControllerVerifier: () => undefined,
    end: async (_actor: unknown, id: string) => { endCalls.push(id); },
    participants: async (_actor: unknown, id: string) => { participantReads.push(id); return []; },
  };
  const service = new MeetingV2(store, key, Date.now, sfu as never);
  const host = service.member(database, "host-1");
  state = sfuState(host);
  return { service, host, endCalls, participantReads, store };
}

test("正常进程：end 始终同步媒体——含带 action=status 的变体", async () => {
  const { service, endCalls } = fixture();
  // 普通 end：同步媒体。
  await service.memberCommand(database, service.member(database, "host-1"), { op: "end", room: v2room, join_id: joinId });
  expect(endCalls).toEqual([sfuRoom]);
});

test("正常进程：end 带 action=status 变体仍同步媒体（回归——此前跳过同步造成半完成）", async () => {
  const { service, endCalls } = fixture();
  await service.memberCommand(database, service.member(database, "host-1"),
    { op: "end", room: v2room, join_id: joinId, action: "status" });
  expect(endCalls).toEqual([sfuRoom]);
});

test("正常进程：guest_host 的 status 纯读轮询不触碰媒体（例外唯一归属）", async () => {
  const { service, endCalls, participantReads } = fixture();
  await service.memberCommand(database, service.member(database, "host-1"),
    { op: "guest_host", room: v2room, join_id: joinId, action: "status" });
  expect(endCalls).toEqual([]);
  expect(participantReads).toEqual([]);
});
