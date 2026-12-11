/**
 * 测试夹具：真实进程级 SFU 服务。以独立进程启动/终止（SIGTERM），
 * 跨进程共用同一快照目录，验证重启后同一客户端凭证继续可用。
 * 上游 LiveKit 由独立的 fake-livekit 进程扮演（不随本进程重启）。
 */
import { PrivateMeetingSfu, type SfuActor } from "../sfu";
import { SfuStateStore } from "../sfu-persistence";

const port = Number(process.env.HARNESS_PORT ?? 18791);
const stateDir = process.env.SFU_STATE_DIR!;
const upstreamUrl = process.env.FAKE_LIVEKIT_URL ?? "http://127.0.0.1:18790";
const key = "ck-tests";
const secret = "test-secret-test-secret-test-secret";

type Json = Record<string, unknown>;
const call = async (method: string, path: string, body?: Json) => {
  const res = await fetch(`${upstreamUrl}${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return res.json() as never;
};

const admin = {
  createRoom: async ({ name }: { name: string }) => call("POST", "/rooms", { name }),
  listRooms: async () => ((await call("GET", "/rooms")) as { rooms: string[] }).rooms.map((name) => ({ name })),
  deleteRoom: async (name: string) => call("DELETE", `/rooms/${name}`),
  removeParticipant: async () => {},
  updateParticipant: async () => ({}),
  listParticipants: async (name: string) =>
    ((await call("GET", `/rooms/${name}/participants`)) as { participants: { identity: string; name: string; metadata: string; canPublish: boolean }[] })
      .participants.map((p) => ({ ...p, permission: { canPublish: p.canPublish } })),
};

// 进程类型只作夹具，admin 形状与生产 RoomServiceClient 的 Twirp 返回不同但接口面相容。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const service = new PrivateMeetingSfu(
  { privateUrl: upstreamUrl, signalUrl: "http://127.0.0.1:18783", key, secret, maxSeats: 8 },
  admin as any, Date.now, undefined, undefined, undefined, new SfuStateStore(stateDir),
);

const actorOf = (subject: string, name: string): SfuActor => ({
  workspace: "workspace1", subject, name, expiresAt: Date.now() + 3_600_000,
});

const server = Bun.serve({
  port, hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const send = (status: number, value: unknown) => new Response(JSON.stringify(value ?? {}), { status, headers: { "content-type": "application/json" } });
    try {
      if (url.pathname === "/ready") return send(serviceReady ? 200 : 503, {});
      if (url.pathname === "/create" && req.method === "POST") {
        const { subject, name } = await req.json() as { subject: string; name: string };
        const room = await service.create(actorOf(subject, name), 8);
        return send(200, room);
      }
      if (url.pathname === "/credentials" && req.method === "POST") {
        const { roomId, subject, name, consent } = await req.json() as { roomId: string; subject: string; name: string; consent?: boolean };
        const grant = await service.credentials(actorOf(subject, name), roomId, consent === true);
        return send(200, grant);
      }
      if (url.pathname === "/invite" && req.method === "POST") {
        const { roomId, subject, name, invitee, role } = await req.json() as { roomId: string; subject: string; name: string; invitee: string; role: "speaker" | "listener" };
        return send(200, await service.invite(actorOf(subject, name), roomId, invitee, role));
      }
      if (url.pathname === "/validate" && req.method === "GET") {
        const token = url.searchParams.get("token") ?? "";
        const lease = await service.authorizeSignal(token);
        if (lease === "unavailable") return send(503, {});
        if (!lease) return send(403, {});
        return send(200, lease);
      }
      if (url.pathname === "/recording" && req.method === "GET") {
        const subject = url.searchParams.get("subject") ?? "";
        const roomId = url.searchParams.get("roomId") ?? "";
        return send(200, { recording: await service.recording(actorOf(subject, "x"), roomId) });
      }
      if (url.pathname === "/flush" && req.method === "POST") {
        await (service as unknown as { persistence?: { flush: () => Promise<void> } }).persistence?.flush();
        return send(200, {});
      }
      if (url.pathname === "/end" && req.method === "POST") {
        const { roomId, subject, name } = await req.json() as { roomId: string; subject: string; name: string };
        await service.end(actorOf(subject, name), roomId);
        return send(200, {});
      }
      return send(404, {});
    } catch (error) {
      const status = typeof (error as { status?: number }).status === "number" ? (error as { status: number }).status : 500;
      return send(status, { code: (error as { code?: string }).code });
    }
  },
});

let serviceReady = false;
void (service as unknown as { whenReady: () => Promise<void> }).whenReady().then(() => {
  serviceReady = true;
  console.log(`sfu-harness listening ${port}`);
});

process.on("SIGTERM", () => {
  server.stop();
  process.exit(0);
});
