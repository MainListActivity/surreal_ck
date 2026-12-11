import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { Room, ParticipantInfo } from "@livekit/protocol";
import { createApp } from "./app";
import { overrideEnv } from "./env";
import type { AppBindings } from "./hono-types";
import type { MiddlewareHandler } from "hono";
import { PrivateMeetingSfu } from "./meeting/sfu";
import { SfuStateStore } from "./meeting/sfu-persistence";
import { MeetingV2, type MeetingRoomState, type MeetingStore } from "./routes/meeting-v2-state";

// 桥接只读副本的整应用装配测试：闸的命中与放行必须逐路径断言——
// 名册路由以 / 装配且注册在 V2 之前，闸一旦挂错范围就会溢出到会议以外的全部写入口。

const key = "ck-assembly-test";
const secret = "assembly-secret-assembly-secret";
const database = "ws1";
const v2room = "ab".repeat(32);
const joinId = "cd".repeat(32);

const useTestUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("user", { subject: "host-1", raw: { db: database, ac: "admin", exp: Math.floor(Date.now() / 1000) + 600 }, rawToken: "tok" });
  await next();
};

const fakeWorkspaceScope = {
  resolveCollaborationScope: async ({ dbName }: { subject: string; dbName: string }) =>
    ({ kind: "participant", scope: { db: dbName } }) as never,
  hasCurrentAdminScope: async () => true,
};

function upstreamAdmin() {
  return {
    createRoom: async ({ name }: { name: string }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  };
}

function meshState(member: string): MeetingRoomState {
  return {
    host: member, expires: Date.now() + 3600_000, ended: false, version: 1, locked: false,
    invite: null,
    members: [{ member, join_id: joinId, name: "主持人", lease: Date.now() + 300_000 }],
    invitees: [], guests: {}, signals: {},
    media: { topology: "mesh", generation: 1 },
  } as unknown as MeetingRoomState;
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function assembly() {
  const dir = await mkdtemp(join(tmpdir(), "sfu-gate-assembly-"));
  dirs.push(dir);
  // 桥接只读副本：持久化目录只读——isReadonly 为真，任何媒体变更在 sfu 层即 503。
  const sfu = new PrivateMeetingSfu(
    { privateUrl: "http://127.0.0.1:18780", signalUrl: "http://127.0.0.1:18783", key, secret, maxSeats: 4 },
    upstreamAdmin(), Date.now, undefined, undefined, undefined,
    new SfuStateStore(dir, true),
  );
  const writes: { revision: number | null; state: MeetingRoomState }[] = [];
  const store: MeetingStore = {
    read: async (_db, room) => {
      if (room !== v2room) return null;
      return { revision: 1, state: meshState(v2.member(database, "host-1")) };
    },
    write: async (_db, _room, revision, state) => {
      writes.push({ revision, state: JSON.parse(JSON.stringify(state)) as MeetingRoomState });
      return true;
    },
  };
  const v2 = new MeetingV2(store, key, Date.now, sfu);
  const app = createApp({
    requireUser: () => useTestUser,
    workspaceScope: fakeWorkspaceScope as never,
    meetingSfu: sfu,
    meetingV2Service: v2,
    meetingV2CheckActivity: async () => true,
  });
  return { app, sfu, v2, writes };
}

const gateHit = async (res: Response) => {
  expect(res.status).toBe(503);
  expect((await res.json()).error.code).toBe("meeting-sfu-readonly");
};
const gateMiss = async (res: Response) => {
  // 不命中闸的证明：即便深层失败（鉴权/参数/依赖缺席），也绝不出闸的签名响应。
  if (res.status === 503) {
    const body = await res.json().catch(() => null);
    expect(body?.error?.code).not.toBe("meeting-sfu-readonly");
  }
};

test("整装配·桥接期闸的命中：sfu/名册/V2 控制写、webhook 一律 503 可重试", async () => {
  overrideEnv({
    MEETING_SFU_PRIVATE_URL: "http://127.0.0.1:18780",
    MEETING_SFU_SIGNAL_URL: "http://127.0.0.1:18783",
    MEETING_SFU_KEY: key,
    MEETING_SFU_SECRET: secret,
    MEETING_GUEST_ORIGIN: "https://l.maplayer.top",
  });
  try {
    const { app, writes } = await assembly();

    // sfu 控制写：建房。
    await gateHit(await app.request("/api/meeting/sfu/rooms", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seats: 2 }),
    }));

    // 名册公开入口：准入核验。
    await gateHit(await app.request("/api/meeting/roster/verify", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pass: "x", code: "y" }),
    }));

    // 名册管理入口：建会与会议控制（/api/workspaces/:slug/roster-meetings[/...]）。
    for (const path of [
      "/api/workspaces/acme/roster-meetings",
      "/api/workspaces/acme/roster-meetings/roster_meeting:x/end",
    ]) {
      await gateHit(await app.request(path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
      }));
    }

    // V2 命令分派：结束会议是控制写——包括伪装成 status 读的 end 变体（end 没有只读形态）。
    await gateHit(await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "end", room: v2room }),
    }));
    await gateHit(await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "end", room: v2room, action: "status" }),
    }));
    // guest_host 主持动作（准入/撤销访客）同样拦截；status 读动作放行由单元测试覆盖。
    await gateHit(await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "guest_host", room: v2room, action: "revoke", identity: "x" }),
    }));

    // 回归断言：end 与 guest_host 被拦后零副作用——库内无任何写入，
    // 会议版本、结束标记与媒体状态保持原样。
    expect(writes).toEqual([]);
    const probe = await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "renew", room: v2room, join_id: joinId }),
    });
    expect(probe.status).toBe(200);
    // renew 心跳写下的状态证明控制写从未生效：未结束、版本仍 1、媒体仍是 mesh。
    expect(writes.length).toBe(1);
    expect(writes[0]!.state.ended).toBe(false);
    expect(writes[0]!.state.version).toBe(1);
    expect(writes[0]!.state.media?.topology).toBe("mesh");
    writes.length = 0;

    // LiveKit webhook：签名合法的控制在桥接期返回可重投 503。
    const raw = JSON.stringify({ event: "participant_left", room: { name: "ck-meeting-x" }, createdAt: "1" });
    const signature = await new SignJWT({ sha256: createHash("sha256").update(raw).digest("base64") })
      .setProtectedHeader({ alg: "HS256" }).setIssuer(key).setExpirationTime("1m")
      .sign(new TextEncoder().encode(secret));
    const res = await app.request("/internal/meeting/sfu/livekit-webhook", {
      method: "POST", body: raw, headers: { Authorization: signature, "Content-Type": "application/webhook+json" },
    });
    expect(res.status).toBe(503);
  } finally {
    overrideEnv({
      MEETING_SFU_PRIVATE_URL: undefined, MEETING_SFU_SIGNAL_URL: undefined,
      MEETING_SFU_KEY: undefined, MEETING_SFU_SECRET: undefined, MEETING_GUEST_ORIGIN: undefined,
    });
  }
});

test("整装配·桥接期闸的放行：心跳/续租/信令票据与会议以外的写入口不被误拦", async () => {
  overrideEnv({
    MEETING_SFU_PRIVATE_URL: "http://127.0.0.1:18780",
    MEETING_SFU_SIGNAL_URL: "http://127.0.0.1:18783",
    MEETING_SFU_KEY: key,
    MEETING_SFU_SECRET: secret,
    MEETING_GUEST_ORIGIN: "https://l.maplayer.top",
  });
  try {
    const { app } = await assembly();

    // 主持端 status 轮询是读动作——桥接期必须放行，否则 Host UI 在切换窗内全线报错。
    const hostStatus = await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "guest_host", room: v2room, join_id: joinId, action: "status" }),
    });
    expect(hostStatus.status).toBe(200);

    // V2 心跳（renew）真正走通——不是仅靠失败形态绕开闸。
    const renew = await app.request("/api/meeting/v2/member", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "renew", room: v2room, join_id: joinId }),
    });
    expect(renew.status).toBe(200);

    // sfu 白名单：续租取票（credentials）与只读接口不被闸拦（深层 403/404 证明请求穿过了闸）。
    await gateMiss(await app.request("/api/meeting/sfu/rooms/11111111-1111-1111-1111-111111111111/credentials", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    }));
    const availability = await app.request("/api/meeting/sfu/availability");
    expect(availability.status).toBe(200);

    // 名册只读：pass-status 不拦。
    await gateMiss(await app.request("/api/meeting/roster/pass-status?pass=x"));

    // 名册信令流票据：stream-token 是白名单放行项。
    await gateMiss(await app.request("/api/meeting/roster/stream-token", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    }));

    // 会议以外的写入口绝不能被闸溢出拦截——名册路由以 / 装配且注册在 V2/工作区/AI 之前。
    // AI 写入口：未装配时 501（有具体错误码），绝不为闸的 503。
    const chat = await app.request("/api/chat", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "hi" }),
    });
    expect(chat.status).not.toBe(503);
    // 工作区写入口。
    await gateMiss(await app.request("/api/workspaces", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    }));
    // 债权人申报写入口。
    await gateMiss(await app.request("/api/claims/portal/submit", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
    }));
  } finally {
    overrideEnv({
      MEETING_SFU_PRIVATE_URL: undefined, MEETING_SFU_SIGNAL_URL: undefined,
      MEETING_SFU_KEY: undefined, MEETING_SFU_SECRET: undefined, MEETING_GUEST_ORIGIN: undefined,
    });
  }
});
