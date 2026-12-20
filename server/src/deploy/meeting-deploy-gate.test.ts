import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * meeting-deploy-gate.sh 单元测试：桩 HTTP 服务分别扮演 LiveKit RoomService 与 SurrealDB /sql，
 * 覆盖 SFU 与直连（P2P Mesh）会议统计的正常、脱敏与各类异常反例。
 * 契约：任何一个条目或查询失败都必须输出 *_state=unknown 与 gate_state=unknown，
 * 且绝不输出对应的 0 计数（「数不到」不等于「没有会议」），绝不泄漏工作区/房间/成员名称。
 */

const SCRIPT = join(import.meta.dir, "../../../scripts/deploy/meeting-deploy-gate.sh");

type Stub = { url: string; close(): void; readonly requests: string[] };

function serve(
  handler: (req: Request) => { status?: number; json?: unknown; raw?: string },
): Stub {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      const reply = handler(request);
      if (reply.raw !== undefined) {
        return new Response(reply.raw, { status: reply.status ?? 200 });
      }
      return new Response(JSON.stringify(reply.json ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    close() { server.stop(true); },
  };
}

function serveSurreal(
  catalog: string[],
  physical: string[],
  perDb: Record<string, { v2: unknown; v1: unknown } | { status?: number; raw?: string; json?: unknown }>,
): Stub {
  return serve((req) => {
    const db = req.headers.get("surreal-db");
    if (db === "_system") {
      return {
        json: [
          { status: "OK", result: catalog },
          { status: "OK", result: physical },
        ],
      };
    }
    const entry = db ? perDb[db] : undefined;
    if (!entry) {
      return { json: [{ status: "OK", result: { v2: 0, v1: 0 } }] };
    }
    if ("raw" in entry || "json" in entry || "status" in entry) {
      return entry as { status?: number; raw?: string; json?: unknown };
    }
    return {
      json: [
        { status: "OK", result: null },
        { status: "OK", result: null },
        { status: "OK", result: entry },
      ],
    };
  });
}

const dirs: string[] = [];
const stubs: Stub[] = [];

afterEach(() => {
  while (stubs.length) stubs.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function envFile(sfuStub: Stub | undefined, surrealStub?: Stub | null): string {
  const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
  dirs.push(dir);
  const path = join(dir, "server.env");
  const lines: string[] = [];
  if (sfuStub !== undefined) {
    lines.push(`MEETING_SFU_PRIVATE_URL=${sfuStub.url}`);
    lines.push("MEETING_SFU_KEY=testkey");
    lines.push("MEETING_SFU_SECRET=testsecret-testsecret-testsecret1234");
  }
  if (surrealStub !== null) {
    const dbStub = surrealStub ?? (() => {
      const s = serveSurreal([], [], {});
      stubs.push(s);
      return s;
    })();
    lines.push(`SURREAL_URL=${dbStub.url.replace("http://", "ws://")}/rpc`);
    lines.push("SURREAL_NS=main");
    lines.push("SURREAL_ROOT_USER=root");
    lines.push("SURREAL_ROOT_PASS=secret");
  }
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

async function run(envPath: string | undefined): Promise<string> {
  // 必须异步 spawn：桩服务与脚本同进程，阻塞式 spawn 会冻结事件循环使桩无法应答。
  const proc = Bun.spawn(["bash", SCRIPT], {
    env: { ...process.env, ORIGIN_ENV_FILE: envPath ?? "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill(), 15_000);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([out, err]) => { clearTimeout(timeout); return [out, err]; });
  return stdout + stderr;
}

async function gate(body: () => { status?: number; json?: unknown; raw?: string }): Promise<string> {
  const stub = serve(() => body());
  stubs.push(stub);
  return run(envFile(stub));
}

describe("meeting-deploy-gate SFU 输入校验", () => {
  test("有参与者的 ck-meeting 房计入活动数", async () => {
    const out = await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 2 }] } }));
    expect(out).toContain("active_rooms=1");
    expect(out).toContain("active_p2p_rooms=0");
    expect(out).toContain("gate_state=ok");
  });

  test("protojson 合法省略人数键按 0（空房不拦发布）", async () => {
    const out = await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc" }] } }));
    expect(out).toContain("active_rooms=0");
    expect(out).toContain("gate_state=ok");
  });

  test("snake_case 人数键同样识别", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", num_participants: 3 }] } }))).toContain("active_rooms=1");
  });

  test("非 ck-meeting 房不计入", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "other-room", numParticipants: 5 }] } }))).toContain("active_rooms=0");
  });

  test("空房名 → unknown 且绝不输出 active_rooms=0", async () => {
    const out = await gate(() => ({ json: { rooms: [{ name: "", numParticipants: 0 }] } }));
    expect(out).toContain("sfu_state=unknown");
    expect(out).toContain("gate_state=unknown");
    expect(out).not.toContain("active_rooms=0");
  });

  test("缺房名键 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ numParticipants: 1 }] } }))).toContain("gate_state=unknown");
  });

  test("负数人数 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: -1 }] } }))).toContain("gate_state=unknown");
  });

  test("非整数人数（1.5）→ unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 1.5 }] } }))).toContain("gate_state=unknown");
  });

  test("字符串人数 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: "2" }] } }))).toContain("gate_state=unknown");
  });

  test("布尔人数 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: true }] } }))).toContain("gate_state=unknown");
  });

  test("两种人数键矛盾 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 1, num_participants: 2 }] } }))).toContain("gate_state=unknown");
  });

  test("两种人数键一致 → 正常计入", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 2, num_participants: 2 }] } }))).toContain("active_rooms=1");
  });

  test("整数值浮点（2.0）合法", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 2.0 }] } }))).toContain("active_rooms=1");
  });

  test("非对象条目 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: ["ck-meeting-abc"] } }))).toContain("gate_state=unknown");
  });

  test("rooms 非数组 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: {} } }))).toContain("gate_state=unknown");
  });

  test("非 200 → unknown", async () => {
    expect(await gate(() => ({ status: 500, json: {} }))).toContain("gate_state=unknown");
  });

  test("响应非 JSON → unknown", async () => {
    expect(await gate(() => ({ raw: "not json" }))).toContain("gate_state=unknown");
  });

  test("LiveKit 不可达 → sfu_state=unknown 且不输出 active_rooms=0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
    dirs.push(dir);
    const path = join(dir, "server.env");
    writeFileSync(path, "MEETING_SFU_PRIVATE_URL=http://127.0.0.1:1\nMEETING_SFU_KEY=k\nMEETING_SFU_SECRET=s\n");
    const out = await run(path);
    expect(out).toContain("sfu_state=unknown");
    expect(out).toContain("gate_state=unknown");
    expect(out).not.toContain("active_rooms=0");
  });

  test("环境未配置 → sfu 与 p2p 均为 unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
    dirs.push(dir);
    const path = join(dir, "server.env");
    writeFileSync(path, "UNRELATED=1\n");
    const out = await run(path);
    expect(out).toContain("sfu_state=unknown");
    expect(out).toContain("p2p_state=unknown");
    expect(out).toContain("gate_state=unknown");
    expect(out).not.toContain("active_rooms=0");
    expect(out).not.toContain("active_p2p_rooms=0");
  });

  test("请求打到 twirp ListRooms 路径", async () => {
    const stub = serve(() => ({ json: { rooms: [] } }));
    stubs.push(stub);
    await run(envFile(stub));
    expect(stub.requests).toContain("/twirp/livekit.RoomService/ListRooms");
  });
});

describe("meeting-deploy-gate 直连（P2P）会议统计", () => {
  test("汇总多工作区 V2 与 V1 直连会议数量，跳过已删除库且不泄漏任何标识", async () => {
    const sfu = serve(() => ({ json: { rooms: [] } }));
    const db = serveSurreal(
      ["ws_secret_alpha", "ws_secret_beta", "ws_deleted_ghost"],
      ["ws_secret_alpha", "ws_secret_beta"],
      {
        ws_secret_alpha: { v2: 2, v1: 1 },
        ws_secret_beta: { v2: 0, v1: 1 },
      },
    );
    stubs.push(sfu, db);
    const out = await run(envFile(sfu, db));
    expect(out).toContain("active_rooms=0");
    expect(out).toContain("active_p2p_rooms=4");
    expect(out).toContain("gate_state=ok");
    // 隐私约束：绝不输出工作区名、会议名或成员信息
    expect(out).not.toContain("ws_secret_alpha");
    expect(out).not.toContain("ws_secret_beta");
    expect(out).not.toContain("ws_deleted_ghost");
  });

  test("SurrealDB 缺配置或不可达 → p2p_state=unknown，绝不当成 0", async () => {
    const sfu = serve(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 1 }] } }));
    stubs.push(sfu);
    const outMissing = await run(envFile(sfu, null));
    expect(outMissing).toContain("active_rooms=1");
    expect(outMissing).toContain("p2p_state=unknown");
    expect(outMissing).toContain("gate_state=unknown");
    expect(outMissing).not.toContain("active_p2p_rooms=0");
  });

  test("SurrealDB 查询异常/畸形/负值/布尔 → p2p_state=unknown，绝不当成 0", async () => {
    const cases: Array<Record<string, unknown>> = [
      { status: 500, json: {} },
      { raw: "not-json" },
      { json: [{ status: "ERR", result: "query error" }] },
      { v2: -1, v1: 0 },
      { v2: true, v1: 0 },
      { v2: "1", v1: 0 },
    ];
    for (const bad of cases) {
      const sfu = serve(() => ({ json: { rooms: [] } }));
      const db = serveSurreal(["ws_a"], ["ws_a"], { ws_a: bad as never });
      stubs.push(sfu, db);
      const out = await run(envFile(sfu, db));
      expect(out).toContain("active_rooms=0");
      expect(out).toContain("p2p_state=unknown");
      expect(out).toContain("gate_state=unknown");
      expect(out).not.toContain("active_p2p_rooms=0");
    }
  });

  test("SFU 失败但 P2P 正常 → 各自如实报告且 gate_state=unknown", async () => {
    const sfu = serve(() => ({ status: 503, json: {} }));
    const db = serveSurreal(["ws_a"], ["ws_a"], { ws_a: { v2: 1, v1: 1 } });
    stubs.push(sfu, db);
    const out = await run(envFile(sfu, db));
    expect(out).toContain("sfu_state=unknown");
    expect(out).toContain("active_p2p_rooms=2");
    expect(out).toContain("gate_state=unknown");
    expect(out).not.toContain("active_rooms=0");
  });
});
