import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * meeting-deploy-gate.sh 单元测试：桩 HTTP 服务扮演 LiveKit RoomService，
 * 用精制响应覆盖输入校验的全部反例。契约：任何一个房间条目结构无效
 * （空房名/负人数/非整数/双键矛盾/类型错误）都必须 gate_state=unknown——
 * 「数不到」不等于「没有会议」；只有 protojson 合法省略零值字段才按 0。
 */

const SCRIPT = join(import.meta.dir, "../../../scripts/deploy/meeting-deploy-gate.sh");

type Stub = { url: string; close(): void; readonly requests: string[] };

function serve(body: () => { status?: number; json?: unknown; raw?: string }): Stub {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      const reply = body();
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

const dirs: string[] = [];
const stubs: Stub[] = [];

afterEach(() => {
  while (stubs.length) stubs.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function envFile(stub: Stub | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
  dirs.push(dir);
  const path = join(dir, "server.env");
  const url = stub?.url ?? "http://127.0.0.1:1";
  writeFileSync(path, `MEETING_SFU_PRIVATE_URL=${url}\nMEETING_SFU_KEY=testkey\nMEETING_SFU_SECRET=testsecret-testsecret-testsecret1234\n`);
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
  const stub = serve(body);
  stubs.push(stub);
  return run(envFile(stub));
}

describe("meeting-deploy-gate 输入校验", () => {
  test("有参与者的 ck-meeting 房计入活动数", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", numParticipants: 2 }] } }))).toContain("active_rooms=1");
  });

  test("protojson 合法省略人数键按 0（空房不拦发布）", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc" }] } }))).toContain("active_rooms=0");
  });

  test("snake_case 人数键同样识别", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "ck-meeting-abc", num_participants: 3 }] } }))).toContain("active_rooms=1");
  });

  test("非 ck-meeting 房不计入", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "other-room", numParticipants: 5 }] } }))).toContain("active_rooms=0");
  });

  test("空房名 → unknown", async () => {
    expect(await gate(() => ({ json: { rooms: [{ name: "", numParticipants: 0 }] } }))).toContain("gate_state=unknown");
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

  test("LiveKit 不可达 → unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
    dirs.push(dir);
    const path = join(dir, "server.env");
    writeFileSync(path, "MEETING_SFU_PRIVATE_URL=http://127.0.0.1:1\nMEETING_SFU_KEY=k\nMEETING_SFU_SECRET=s\n");
    expect(await run(path)).toContain("gate_state=unknown");
  });

  test("环境未配置 → unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meeting-gate-"));
    dirs.push(dir);
    const path = join(dir, "server.env");
    writeFileSync(path, "UNRELATED=1\n");
    expect(await run(path)).toContain("gate_state=unknown");
  });

  test("请求打到 twirp ListRooms 路径", async () => {
    const stub = serve(() => ({ json: { rooms: [] } }));
    stubs.push(stub);
    await run(envFile(stub));
    expect(stub.requests).toContain("/twirp/livekit.RoomService/ListRooms");
  });
});
