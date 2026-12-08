import { cpus } from "node:os";
import { ParticipantInfo, Room } from "@livekit/protocol";
import { DateTime, Surreal, type SurrealSession } from "surrealdb";
import { ensureSystemSchema } from "../src/db/system-schema";
import { createHostedTranscriptionQuotaFactory, type HostedTranscriptionQuota } from "../src/meeting/hosted-transcription-quota";
import { PrivateMeetingSfu, type SfuActor } from "../src/meeting/sfu";
import { STREAM_SAMPLE_RATE } from "../src/meeting/transcribe-providers";
import { ProviderHealth } from "../src/meeting/transcribe-stream";
import { createMeetingSfuRoutes } from "../src/routes/meeting-sfu";
import { websocket } from "../src/websocket";

const loopback = "127.0.0.1";
const namespace = "transcription_bench";
// SpeechGate 的默认音频块大小。单说话人持续发言时每秒 10 帧。
const frameMs = 100;
const frameSamples = STREAM_SAMPLE_RATE * frameMs / 1_000;
const warmupSeconds = 2;
const [binary = "surreal", secondsArg = "12", phaseArg = "staggered", roomsArg = "10,50,100", layout = "split"] = process.argv.slice(2);
const seconds = Number(secondsArg);
const groups = [...new Set(roomsArg.split(",").map(Number))];
if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60 || !["staggered", "aligned"].includes(phaseArg)
  || !["split", "shared"].includes(layout) || groups.some(rooms => !Number.isSafeInteger(rooms) || rooms < 1 || rooms > 100)) {
  throw new Error("用法：bench-transcription-quota.ts [公司 fork 路径] [采样秒数 1–60] [staggered|aligned] [房间数，默认 10,50,100] [split|shared]");
}

function workspaceNames(rooms: number): string[] {
  return Array.from({ length: rooms }, (_, index) => `ws_bench_${rooms}_${layout === "shared" ? 0 : index}`);
}

function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = values.sort((a, b) => a - b);
  const at = (p: number) => Number(sorted[Math.ceil(p * sorted.length) - 1]!.toFixed(3));
  return { count: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

function cpuSeconds(pid: number): number | undefined {
  const ps = Bun.spawnSync(["ps", "-p", String(pid), "-o", "time="], { stderr: "ignore" });
  const time = ps.stdout.toString().trim();
  if (!ps.success || !/^\d+(?::\d+){1,2}(?:\.\d+)?$/u.test(time)) return;
  return time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

async function seedWorkspaces(db: Surreal, workspaces: string[]) {
  const now = Date.now();
  const day = 86_400_000;
  const start = new DateTime(new Date(now - day).toISOString());
  const end = new DateTime(new Date(now + 29 * day).toISOString());
  await db.query(`
    FOR $name IN $workspaces {
      LET $workspace = type::record("workspace", $name);
      LET $account = type::record("billing_account", $name);
      LET $subscription = type::record("quota_subscription", $name);
      CREATE $workspace CONTENT {
        db_name: $name, slug: $name, name: $name, owner_subject: "fixture", status: "active"
      };
      CREATE $account SET account_key = $name, name = $name, kind = "team", status = "active";
      CREATE $subscription SET billing_account = $account, source = "provider", status = "active",
        revision = 1, current_period_start = $start, current_period_end = $end, correlation_id = "fixture";
      CREATE quota_subscription_item SET workspace = $workspace, subscription = $subscription,
        plan_revision = quota_plan_revision:max_v4, product_plan_revision = product_plan_revision:hosted_team_v1,
        seat_quantity = 3, revision = 1, status = "active", effective_from = $start,
        effective_until = $end, correlation_id = "fixture";
    };
  `, { workspaces, start, end }).collect();
}

async function scenario(db: Surreal, forkPid: number, rooms: number, metered: boolean) {
  const workspaces = workspaceNames(rooms);
  const audioMs: number[] = [];
  const takeMs: number[] = [];
  const readMs: number[] = [];
  const frames = 10 * (seconds + warmupSeconds);
  const warmupFrames = 10 * warmupSeconds;
  const sentAt = workspaces.map(() => new Float64Array(frames));
  const done = Promise.withResolvers<void>();
  const sockets: WebSocket[] = [];
  const closedSockets: number[] = [];
  const quotas: HostedTranscriptionQuota[] = [];
  let received = 0;
  let denied = 0;
  let expired = 0;
  let measureAt = Infinity;
  let cpuAtStart: number | undefined;
  let reservationReads = 0;
  let releaseWrites = 0;
  let cacheLookups = 0;
  let cacheHits = 0;
  const session: Pick<SurrealSession, "query"> = {
    query: ((sql: string, bindings?: Record<string, unknown>) => {
      const query = db.query(sql, bindings);
      if (!sql.includes("quota_subscription_item")) {
        if (performance.now() >= measureAt) {
          if (sql.includes("LET $used")) reservationReads += 1;
          else releaseWrites += 1;
        }
        return query;
      }
      const collect = query.collect.bind(query);
      query.collect = async () => {
        const start = performance.now();
        const measured = start >= measureAt;
        try {
          return await collect();
        } finally {
          if (measured) readMs.push(performance.now() - start);
        }
      };
      return query;
    }) as SurrealSession["query"],
  };
  const quotaFor = createHostedTranscriptionQuotaFactory({
    system: async () => session,
    metrics: {
      recordLookup(hit) {
        if (performance.now() < measureAt) return;
        cacheLookups += 1;
        if (hit) cacheHits += 1;
      },
      recordCheck(durationMs) {
        if (performance.now() - durationMs >= measureAt) takeMs.push(durationMs);
      },
    },
  });
  const config = { privateUrl: `http://${loopback}:1`, signalUrl: `http://${loopback}:2`, key: "fixture",
    secret: crypto.randomUUID(), maxSeats: 2 * rooms };
  const service = new PrivateMeetingSfu(config, {
    createRoom: async ({ name }) => new Room({ name }),
    listRooms: async () => [],
    deleteRoom: async () => {},
    removeParticipant: async () => {},
    updateParticipant: async () => new ParticipantInfo(),
  });
  service.setTranscribeRouter({
    health: new ProviderHealth(),
    providers: [{ name: "fixture", open() {
      return {
        append(pcm) {
          const room = pcm[0]!;
          const index = pcm[1]!;
          const start = sentAt[room]?.[index];
          if (!start) throw new Error("收到未发送的测试帧");
          if (index >= warmupFrames) audioMs.push(performance.now() - start);
          received += 1;
          if (received === rooms * frames) done.resolve();
        },
        end() {},
        close() {},
      };
    } }],
  });
  const app = createMeetingSfuRoutes({
    config: { NODE_ENV: "test", MEETING_SFU_PRIVATE_URL: config.privateUrl, MEETING_SFU_SIGNAL_URL: config.signalUrl,
      MEETING_SFU_KEY: config.key, MEETING_SFU_SECRET: config.secret, MEETING_SFU_MAX_SEATS: config.maxSeats },
    service,
    workspaceScope: {
      async resolveCollaborationScope() { return { kind: "forbidden" }; },
      async hasCurrentAdminScope() { return false; },
    },
    transcriptionQuota: metered ? (workspace) => {
      const quota = quotaFor(workspace);
      quotas.push(quota);
      return {
        async prepareFrame(samples) {
          const permit = await quota.prepareFrame(samples);
          if (!permit) {
            denied += 1;
            return;
          }
          return () => {
            const allowed = permit();
            if (!allowed) expired += 1;
            return allowed;
          };
        },
        close: async () => {},
      };
    } : undefined,
  });
  const server = Bun.serve({ hostname: loopback, port: 0, fetch: app.fetch, websocket });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.all(workspaces.map(async (workspace, index) => {
      const host: SfuActor = { workspace, subject: "fixture", name: "fixture", expiresAt: Date.now() + 180_000 };
      const room = await service.create(host, 2);
      service.setTranscribing(host, room.id, true);
      const { ticket } = service.issueTranscriptTicket(host, room.id);
      const speaker = service.participants(host, room.id).find((participant) => participant.role === "host");
      if (!speaker) throw new Error("测试房间缺少主持人");
      const socket = new WebSocket(`ws://${server.url.host}/api/meeting/sfu/transcription/stream?ticket=${ticket}`);
      sockets[index] = socket;
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("测试音频流未连接")), { once: true });
      });
      socket.addEventListener("close", (event) => { closedSockets[index] = event.code; });
      socket.send(JSON.stringify({ t: "speaker", i: 0, id: speaker.id }));
    }));
    const start = performance.now() + 100;
    measureAt = start + warmupSeconds * 1_000;
    const sender = async () => {
      for (let index = 0; index < frames; index++) {
        if (index === warmupFrames) cpuAtStart = cpuSeconds(forkPid);
        for (let room = 0; room < rooms; room++) {
          const phase = phaseArg === "aligned" ? 0 : frameMs * room / rooms;
          const wait = start + index * frameMs + phase - performance.now();
          if (wait > 0) await Bun.sleep(wait);
          if (sockets[room]!.readyState !== WebSocket.OPEN) {
            throw new Error(`测试音频流提前关闭，关闭码 ${closedSockets[room] ?? "待确认"}，已收 ${received} 帧`);
          }
          const frame = new Uint8Array(1 + frameSamples * 2);
          const pcm = new DataView(frame.buffer, 1);
          pcm.setInt16(0, room, true);
          pcm.setInt16(2, index, true);
          sentAt[room]![index] = performance.now();
          sockets[room]!.send(frame);
        }
      }
    };
    await Promise.race([
      Promise.all([sender(), done.promise]),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(`测试帧未全部送达：${received}/${rooms * frames}`)), (seconds + warmupSeconds + 10) * 1_000);
      }),
    ]);
    const cpuAtEnd = cpuSeconds(forkPid);
    const expected = rooms * 10 * seconds;
    if (audioMs.length !== expected || (metered && takeMs.length < expected - rooms)) {
      throw new Error(`测量样本不足：${audioMs.length}/${expected}，额度检查 ${takeMs.length}`);
    }
    console.log(JSON.stringify({
      phase: phaseArg, layout, mode: metered ? "quota" : "control", rooms, seconds,
      frameMs, frames: audioMs.length, deliveredFrames: received, audioMs: distribution(audioMs),
      quotaCheckMs: distribution(takeMs), systemReadMs: distribution(readMs),
      systemReadCallsPerSecond: readMs.length / seconds, reservations: reservationReads, releases: releaseWrites, expired,
      cacheLookups, cacheHits, cacheHitRate: cacheLookups ? cacheHits / cacheLookups : null,
      forkCpuSeconds: cpuAtStart !== undefined && cpuAtEnd !== undefined ? Number((cpuAtEnd - cpuAtStart).toFixed(2)) : null,
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "压测失败", {
      denied, expired, cacheLookups, cacheHits, queries: readMs.length,
    });
    throw error;
  } finally {
    clearTimeout(deadline);
    for (const socket of sockets) socket.close();
    void server.stop(true);
    service.close();
    await Promise.all(quotas.map(quota => quota.close()));
  }
}

const binaryEnv = { PATH: process.env.PATH, LC_ALL: "C" };
const version = Bun.spawnSync([binary, "version"], { env: binaryEnv, stderr: "ignore" });
const forkVersion = version.stdout.toString().trim();
if (!version.success || !forkVersion.includes("-native-quota.")) throw new Error("需要预编译的公司 SurrealDB fork");
const reservation = Bun.serve({ hostname: loopback, port: 0, fetch: () => new Response(null, { status: 404 }) });
const bind = reservation.url.host;
await reservation.stop(true);
const username = "transcription-fixture";
const password = crypto.randomUUID();
const fork = Bun.spawn([binary, "start", "--bind", bind, "--log", "none", "--no-banner", "memory"], {
  env: { ...binaryEnv, SURREAL_USER: username, SURREAL_PASS: password },
  stdin: "ignore", stdout: "ignore", stderr: "ignore",
});
const db = new Surreal();
try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && fork.exitCode === null; attempt++) {
    ready = await fetch(`http://${bind}/health`, { signal: AbortSignal.timeout(300) }).then(res => res.ok, () => false);
    if (ready) break;
    await Bun.sleep(50);
  }
  if (!ready) throw new Error("公司 fork 内存实例未就绪");
  await db.connect(`ws://${bind}/rpc`, { authentication: { username, password } });
  await db.query("DEFINE NAMESPACE transcription_bench;").collect();
  await db.use({ namespace });
  const schema = await ensureSystemSchema(db, { namespace });
  await seedWorkspaces(db, [...new Set(groups.flatMap(workspaceNames))]);
  console.log(JSON.stringify({ forkVersion, systemSchema: schema.toVersion, bun: Bun.version, cpu: cpus()[0]?.model }));
  for (const rooms of groups) {
    await scenario(db, fork.pid, rooms, false);
    await scenario(db, fork.pid, rooms, true);
  }
} finally {
  await db.close();
  fork.kill();
  await fork.exited;
}
