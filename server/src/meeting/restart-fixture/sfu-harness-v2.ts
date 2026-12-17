/**
 * 测试夹具 v2：真实进程级 SFU 服务，挂载真实 createMeetingSfuRoutes 路由层，
 * 上游为真实 LiveKit（独立进程，不随本进程重启）。跨进程共用同一快照目录，
 * 验证重启后同一客户端凭证在真实授权链下继续可用。
 * 与 v1 的差别：v1 的 HTTP 面是手写的简化端点、上游是假 LiveKit；
 * v2 只替换身份判定（requireUser 接缝）与外部录制工厂（startDaily），其余全部真实。
 */
import type { MiddlewareHandler } from "hono";
import { PrivateMeetingSfu } from "../sfu";
import { SfuStateStore } from "../sfu-persistence";
import { createMeetingSfuRoutes } from "../../routes/meeting-sfu";
import type { AppBindings } from "../../hono-types";
import { handleError } from "../../middleware/error";

const port = Number(process.env.HARNESS_PORT ?? 18795);
const stateDir = process.env.SFU_STATE_DIR!;
const livekitUrl = process.env.LIVEKIT_URL ?? "http://127.0.0.1:7890";
const key = "ck-tests";
const secret = "test-secret-test-secret-test-secret";
const pepper = process.env.SFU_STATE_PEPPER ?? "pepper";

// 录制工厂接缝：外部 Daily 录制服务不属于本测试的验证面，
// 但录制状态本身（consent 证据链）走真实内存/快照路径。
const startDaily = async () => ({
  id: "fixture-recording",
  append: async () => undefined,
  jobFailures: async () => ({ failed: false, notFound: [] }),
  close: async () => undefined,
  canStop: async () => true,
  stop: async () => undefined,
  resume: () => undefined,
}) as never;

const recordTrack = async () => undefined as never;

// 撤权落盘故障注入：/aux/fail-flush 开/关。故障注入在 writeFile 层（io 接缝）——
// 写入链、去重、异常传播全部真实，仅磁盘写本身按开关抛错。
import { writeFile } from "node:fs/promises";
let flushFailing = false;
const store = new SfuStateStore(stateDir, false, {
  writeFile: (async (...args: Parameters<typeof writeFile>) => {
    if (flushFailing) throw new Error("injected writeFile failure");
    return writeFile(...args);
  }) as typeof writeFile,
});
const flushOriginal = store.flush.bind(store);

const service = new PrivateMeetingSfu(
  { privateUrl: livekitUrl, signalUrl: "http://127.0.0.1:18783", key, secret, maxSeats: 64 },
  undefined, Date.now, recordTrack, startDaily, undefined, store,
);
void pepper;

// requireUser 测试接缝：bearer 即身份（test-<subject>-<name>），仅替换 OIDC 判定；
// 其后 authenticate 中间件、workspaceScope 核对、授权链全部真实执行。
const requireUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  const token = (c.req.header("authorization") ?? "").replace(/^Bearer /u, "");
  const match = /^test-([a-z0-9-]+)-(.+)$/u.exec(token);
  if (!match) return c.text("Unauthorized", 401);
  c.set("user", {
    subject: match[1],
    raw: { db: "workspace1", ac: "participant", exp: Math.floor(Date.now() / 1000) + 3600, name: decodeURIComponent(match[2]) },
    rawToken: token,
  });
  await next();
};

const inner = createMeetingSfuRoutes({
  config: {
    MEETING_SFU_PRIVATE_URL: livekitUrl,
    MEETING_SFU_SIGNAL_URL: "http://127.0.0.1:18783",
    MEETING_SFU_KEY: key,
    MEETING_SFU_SECRET: secret,
    MEETING_SFU_MAX_SEATS: 64,
  } as never,
  requireUser: () => requireUser,
  checkTokenActivity: async () => true,
  service,
  workspaceScope: {
    resolveCollaborationScope: async ({ dbName }: { subject: string; dbName: string }) =>
      ({ kind: "participant", scope: { db: dbName } }) as never,
    hasCurrentAdminScope: async () => false,
  } as never,
  transcriptionQuota: () => ({ prepareFrame: async () => ({ ok: false, reason: "not-entitled" }), close: async () => {} }),
});
// 与生产 createApp 一致的错误映射：HttpError 必须按自身状态码回答，
// 否则路由内抛出的授权/冲突错误会全部塌缩成 500，测试观测失真。
inner.onError(handleError);
const app = inner;

const server = Bun.serve({
  port, hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    // 测试辅助端点（不属于产品路由面）：就绪探针与快照冲刷。
    if (url.pathname === "/aux/ready") {
      const ready = await (service as unknown as { whenReady: () => Promise<void> }).whenReady().then(() => true).catch(() => false);
      return new Response(null, { status: ready ? 200 : 503 });
    }
    if (url.pathname === "/aux/flush" && req.method === "POST") {
      await flushOriginal();
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/aux/fail-flush" && req.method === "POST") {
      flushFailing = url.searchParams.get("mode") !== "off";
      return new Response(null, { status: 200 });
    }
    return app.fetch(req);
  },
});

process.on("SIGTERM", () => {
  server.stop();
  process.exit(0);
});
