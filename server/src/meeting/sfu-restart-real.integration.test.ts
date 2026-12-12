/**
 * 真实跨进程重启回归：真实 Hono 路由层 + 真实 LiveKit 上游。
 * harness 进程（sfu-harness-v2）经 SIGTERM 重启、共用快照目录；
 * 客户端以 signal-only websocket 直连真实 LiveKit 在场（信令在场即被 listParticipants 视为连接）。
 * 矩阵：恢复后重新取票复权零 403 / 仍连着但已撤权终态 403 / 上游暂不可用 503 / 旧快照无证据不误放 / 录制同意证据链。
 * 负例：撤权写盘失败踢人请求必须失败（成员从未被撤权，恢复后一致复权）；
 * 重启前已撤权成员不得复权（信令终态 403、重新取票被拒）。
 * 快照只作索引：恢复成员租约归零，validate 对其 503 可重试，
 * 必须经 credentials 重新取票（实时核验链）复权后信令方 200。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

// 真实 LiveKit 二进制为外部依赖：本地可用 /tmp/livekit-server 或 LIVEKIT_BIN 指定；
// 缺失时整个文件跳过（CI 暂无此二进制，覆盖缺口已在 PR 中声明）。
// 获取：github.com/livekit/livekit release 单二进制，无需服务依赖。
const LIVEKIT_BIN = process.env.LIVEKIT_BIN ?? "/tmp/livekit-server";
const livekitAvailable = await Bun.file(LIVEKIT_BIN).exists()
  && Bun.spawnSync([LIVEKIT_BIN, "--version"]).stdout.toString().trim().length > 0;
const LK_PORT = 17890;
const LK_TCP = 17891;
const HARNESS_PORT = 17895;
const base = `http://127.0.0.1:${HARNESS_PORT}`;
const livekitHttp = `http://127.0.0.1:${LK_PORT}`;

const bearer = (subject: string, name: string) => ({ authorization: `Bearer test-${subject}-${encodeURIComponent(name)}` });

const api = async (subject: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...bearer(subject, subject), "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json().catch(() => null) as never };
};

const validate = async (token: string) => {
  const res = await fetch(`${base}/api/meeting/sfu/signal/rtc/validate?access_token=${encodeURIComponent(token)}`);
  return res.status;
};

/** 恢复窗口内重新取票：成员册未重建完成时 503 退避是预期语义——轮询至 200（或终态）。 */
const remintUntil = async (subject: string, roomId: string, body: Record<string, unknown> = {}) => {
  const deadline = Date.now() + 15000;
  for (;;) {
    const res = await api(subject, "POST", `/api/meeting/sfu/rooms/${roomId}/credentials`, body);
    if (res.status !== 503) return res;
    if (Date.now() > deadline) throw new Error("重新取票持续 503 超时");
    await Bun.sleep(300);
  }
};

const waitHarness = async (port = HARNESS_PORT) => {
  const deadline = Date.now() + 15000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/aux/ready`).then((r) => r.status === 200).catch(() => false);
    if (ok) return;
    if (Date.now() > deadline) throw new Error("harness 未就绪");
    await Bun.sleep(150);
  }
};

/** signal-only 加入真实 LiveKit：加入后参与者在 listParticipants 在场，直到 socket 关闭。 */
const joinUpstream = (token: string) => {
  const ws = new WebSocket(`ws://127.0.0.1:${LK_PORT}/rtc?access_token=${token}&auto_subscribe=1&sdk=js&version=2.15.2&protocol=15`);
  ws.binaryType = "arraybuffer";
  return ws;
};

const untilJoined = async (ws: WebSocket) => {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("上游加入超时")), 8000);
    ws.onmessage = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("上游 websocket 错误")); };
  });
};

const spawnHarness = (stateDir: string) =>
  Bun.spawn(["bun", "src/meeting/restart-fixture/sfu-harness-v2.ts"], {
    cwd: join(import.meta.dir, "../../..", "server"),
    env: { ...process.env, HARNESS_PORT: String(HARNESS_PORT), SFU_STATE_DIR: stateDir, LIVEKIT_URL: livekitHttp },
    stdout: "inherit", stderr: "inherit",
  });

describe.skipIf(!livekitAvailable)("真实 Hono + 真实 LiveKit 跨进程重启回归", () => {
  const work = mkdtempSync(join(tmpdir(), "sfu-real-restart-"));
  const stateDir = join(work, "state");
  let livekit: Subprocess;
  let harness: Subprocess;

  const restartHarness = async () => {
    harness.kill("SIGTERM");
    await harness.exited;
    harness = spawnHarness(stateDir);
    await waitHarness();
  };

  const spawnLivekit = async () => {
    livekit = Bun.spawn([LIVEKIT_BIN, "--config", join(work, "livekit.yaml")], { stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 10000;
    for (;;) {
      if (await fetch(livekitHttp).then((r) => r.ok).catch(() => false)) return;
      if (Date.now() > deadline) throw new Error("livekit 未就绪");
      await Bun.sleep(150);
    }
  };

  beforeAll(async () => {
    writeFileSync(join(work, "livekit.yaml"), [
      `port: ${LK_PORT}`,
      `bind_addresses: ["127.0.0.1"]`,
      "rtc:",
      `  tcp_port: ${LK_TCP}`,
      "  port_range_start: 50300",
      "  port_range_end: 50310",
      "  use_external_ip: false",
      "keys:",
      "  ck-tests: test-secret-test-secret-test-secret",
      "",
    ].join("\n"));
    await spawnLivekit();
    harness = spawnHarness(stateDir);
    await waitHarness();
  }, 30000);

  afterAll(async () => {
    try { harness?.kill("SIGTERM"); } catch { /* 已退出 */ }
    try { livekit?.kill(); } catch { /* 已退出 */ }
    rmSync(work, { recursive: true, force: true });
  });

  test("完整矩阵", async () => {
    // ── 建房与入场：owner/member 正常链，listener 待撤权 ──
    const created = await api("owner", "POST", "/api/meeting/sfu/rooms", { seats: 8 });
    expect(created.status).toBe(201);
    const room = created.body as { id: string };
    expect(room.id).toMatch(/^[0-9a-f-]{36}$/u);

    for (const subject of ["member", "listener"]) {
      const invited = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/participants`, { subject, role: "speaker" });
      expect(invited.status).toBe(201);
    }

    // 开启录制（startDaily 接缝为夹具，录制状态与同意链真实）
    const rec = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/recording`);
    expect(rec.status).toBeLessThan(300);

    const grants: Record<string, { token: string }> = {};
    for (const subject of ["owner", "member", "listener"]) {
      // 录制中入场必须携同意——证据链随快照落盘
      const grant = await api(subject, "POST", `/api/meeting/sfu/rooms/${room.id}/credentials`, { consent: true });
      expect(grant.status).toBe(200);
      grants[subject] = grant.body as { token: string };
    }

    // 三人真实上游在场（signal-only）
    const sockets: Record<string, WebSocket> = {};
    for (const subject of Object.keys(grants)) {
      sockets[subject] = joinUpstream(grants[subject].token);
      await untilJoined(sockets[subject]);
    }
    // 等 listParticipants 与快照 settle
    await Bun.sleep(1200);
    await fetch(`${base}/aux/flush`, { method: "POST" });

    // ── 撤权 listener：真实路由 kick（驱动出上游），随后持原票绕过上层重连上游──
    const participants = await api("owner", "GET", `/api/meeting/sfu/rooms/${room.id}/participants`);
    const listenerEntry = (participants.body as { id: string; name?: string; memberSubject?: string }[])
      .find((p) => p.memberSubject === "listener" || p.name === "listener");
    expect(listenerEntry).toBeTruthy();
    const kickRes = await api("owner", "DELETE", `/api/meeting/sfu/rooms/${room.id}/participants/${listenerEntry!.id}`);
    expect(kickRes.status).toBe(204);
    await Bun.sleep(800);
    // 被踢者持未过期票据直连上游重连（绕过应用层——真实攻击/滞后场景）
    sockets.listener = joinUpstream(grants.listener.token);
    await untilJoined(sockets.listener);
    await fetch(`${base}/aux/flush`, { method: "POST" });

    // ── 重启 harness（SIGTERM→同目录新进程），真实进程级 ──
    await restartHarness();

    // ① owner/member：快照只作索引——租约未重建前只允许 503（可重试），绝不允许 403/200
    for (const subject of ["owner", "member"]) {
      const statuses = new Set<number>();
      for (let i = 0; i < 4; i++) {
        const status = await validate(grants[subject].token);
        statuses.add(status);
        await Bun.sleep(300);
      }
      expect(statuses.has(403)).toBe(false);
      expect(statuses.has(200)).toBe(false);
      expect(statuses.has(503)).toBe(true);
    }
    // 经实时核验链重新取票（与生产客户端重连期补缴租约同路径）：租约重建后原票信令即恢复 200
    for (const subject of ["owner", "member"]) {
      const remint = await remintUntil(subject, room.id, { consent: true });
      expect(remint.status).toBe(200);
    }
    for (const subject of ["owner", "member"]) {
      const statuses = new Set<number>();
      const deadline = Date.now() + 15000;
      let ok = false;
      while (Date.now() < deadline) {
        const status = await validate(grants[subject].token);
        statuses.add(status);
        if (status === 200) { ok = true; break; }
        if (status === 403) break;
        await Bun.sleep(300);
      }
      expect(statuses.has(403)).toBe(false);
      expect(ok).toBe(true);
    }

    // ② 仍连着但已撤权的 listener：终态 403，绝不因在场而复权
    {
      const statuses = new Set<number>();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const status = await validate(grants.listener.token);
        statuses.add(status);
        if (status === 403) break;
        await Bun.sleep(300);
      }
      expect(statuses.has(403)).toBe(true);
      expect(statuses.has(200)).toBe(false);
      // 实时核验链同样终态拒绝：重新取票不得复权
      const remint = await remintUntil("listener", room.id, { consent: true });
      expect(remint.status).toBe(403);
    }

    // ③ 录制状态在恢复后仍可被成员读到（共识链不丢）
    const recState = await api("member", "GET", `/api/meeting/sfu/rooms/${room.id}/recording`);
    expect(recState.status).toBe(200);
    expect((recState.body as { recording?: unknown }).recording).toBeTruthy();

    for (const ws of Object.values(sockets)) ws.close();
  }, 60000);

  test("旧快照无参与者证据：在场不误放，重新取票可入", async () => {
    const created = await api("owner", "POST", "/api/meeting/sfu/rooms", { seats: 8 });
    const room = (created.body as { id: string });
    const invited = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/participants`, { subject: "legacy", role: "speaker" });
    expect(invited.status).toBe(201);
    const grant = await api("legacy", "POST", `/api/meeting/sfu/rooms/${room.id}/credentials`, {});
    expect(grant.status).toBe(200);
    const token = (grant.body as { token: string }).token;
    const ws = joinUpstream(token);
    await untilJoined(ws);
    await Bun.sleep(800);
    await fetch(`${base}/aux/flush`, { method: "POST" });

    // 改写成旧格式快照：剥掉 participants 证据（模拟升级前生成的快照）
    const files = readdirSync(stateDir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(join(stateDir, file), "utf8")) as { rooms?: { participants?: unknown }[] };
      for (const record of parsed.rooms ?? []) delete record.participants;
      writeFileSync(join(stateDir, file), JSON.stringify(parsed));
    }

    await restartHarness();

    // 恢复完成后：旧证据缺失→不误放，且恢复完毕必须落到终态 403（非永久 503）
    const statuses = new Set<number>();
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const status = await validate(token);
      statuses.add(status);
      if (status === 403) break;
      await Bun.sleep(300);
    }
    expect(statuses.has(200)).toBe(false);
    expect(statuses.has(403)).toBe(true);

    // 「要处理」：旧证据灭失的房，主持人重新邀请后客户端走重新取票链——新凭证新身份，重新加入畅通
    const direct = await remintUntil("legacy", room.id);
    expect(direct.status).toBe(403);
    const reinvite = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/participants`, { subject: "legacy", role: "speaker" });
    expect(reinvite.status).toBe(201);
    const fresh = await remintUntil("legacy", room.id);
    expect(fresh.status).toBe(200);
    const freshToken = (fresh.body as { token: string }).token;
    expect(freshToken).not.toBe(token);
    const ws2 = joinUpstream(freshToken);
    await untilJoined(ws2);
    const okDeadline = Date.now() + 10000;
    let ok = false;
    while (Date.now() < okDeadline) {
      if (await validate(freshToken) === 200) { ok = true; break; }
      await Bun.sleep(300);
    }
    expect(ok).toBe(true);
    ws.close();
    ws2.close();
  }, 60000);

  test("上游暂不可用：validate 一律 503 可重试，绝不误答 403", async () => {
    const created = await api("owner", "POST", "/api/meeting/sfu/rooms", { seats: 8 });
    const room = created.body as { id: string };
    const grant = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/credentials`, {});
    const token = (grant.body as { token: string }).token;
    const ws = joinUpstream(token);
    await untilJoined(ws);
    await Bun.sleep(600);
    await fetch(`${base}/aux/flush`, { method: "POST" });
    await restartHarness();

    // 索引恢复后先经实时核验链重新取票复权，再确认 200，再杀上游
    const remint = await remintUntil("owner", room.id);
    expect(remint.status).toBe(200);
    const warm = Date.now() + 15000;
    for (;;) {
      const status = await validate(token);
      expect(status).not.toBe(403);
      if (status === 200) break;
      if (Date.now() > warm) throw new Error("恢复超时");
      await Bun.sleep(300);
    }

    // SIGKILL 而非 SIGTERM：livekit 优雅停机会排干房内连接，测试只需上游进程死亡。
    livekit.kill(9);
    await livekit.exited;
    // 上游死亡：validate 必须 503（fetch 异常路径与 5xx 透传路径都覆盖）
    for (let i = 0; i < 3; i++) {
      const status = await validate(token);
      expect([503]).toContain(status);
      await Bun.sleep(200);
    }
    ws.close();
    // 上游是共享进程：复活供后续用例（负例）使用。
    await spawnLivekit();
  }, 60000);

  test("负例：撤权写盘失败——踢人请求必须失败，绝无静默成功后复活", async () => {
    const created = await api("owner", "POST", "/api/meeting/sfu/rooms", { seats: 8 });
    const room = created.body as { id: string };
    expect(created.status).toBe(201);
    const invited = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/participants`, { subject: "victim", role: "speaker" });
    expect(invited.status).toBe(201);
    const grant = await api("victim", "POST", `/api/meeting/sfu/rooms/${room.id}/credentials`, {});
    expect(grant.status).toBe(200);
    const token = (grant.body as { token: string }).token;
    const ws = joinUpstream(token);
    await untilJoined(ws);
    let victimEvicted = false;
    ws.addEventListener("close", () => { victimEvicted = true; });
    await Bun.sleep(600);

    // 注入落盘故障后走真实信令入口踢人：请求必须失败（非 204）
    await fetch(`${base}/aux/fail-flush`, { method: "POST" });
    const participants = await api("owner", "GET", `/api/meeting/sfu/rooms/${room.id}/participants`);
    const victim = (participants.body as { id: string; memberSubject?: string }[]).find((p) => p.memberSubject === "victim");
    expect(victim).toBeTruthy();
    const kickRes = await api("owner", "DELETE", `/api/meeting/sfu/rooms/${room.id}/participants/${victim!.id}`);
    expect(kickRes.status).not.toBe(204);
    expect(kickRes.status).toBeGreaterThanOrEqual(500);

    // 原子化回滚：内存不留撤权标记、租约原样、上游不驱逐——victim 从未被撤权
    await Bun.sleep(800);
    expect(victimEvicted).toBe(false);
    const after = await api("owner", "GET", `/api/meeting/sfu/rooms/${room.id}/participants`);
    const victimAfter = (after.body as { memberSubject?: string; revoked?: boolean }[]).find((p) => p.memberSubject === "victim");
    expect(victimAfter?.revoked).toBe(false);
    expect(await validate(token)).toBe(200);

    // 解除故障并重启：成员从未被撤权，恢复后经重新取票一致复权——语义自洽
    await fetch(`${base}/aux/fail-flush?mode=off`, { method: "POST" });
    await fetch(`${base}/aux/flush`, { method: "POST" });
    await restartHarness();
    const remint = await remintUntil("victim", room.id);
    expect(remint.status).toBe(200);
    const deadline = Date.now() + 12000;
    let ok = false;
    while (Date.now() < deadline) {
      const status = await validate(token);
      expect(status).not.toBe(403);
      if (status === 200) { ok = true; break; }
      await Bun.sleep(300);
    }
    expect(ok).toBe(true);
    ws.close();
  }, 60000);

  test("负例：重启前已撤权成员——信令终态 403、重新取票被拒，不得复权", async () => {
    const created = await api("owner", "POST", "/api/meeting/sfu/rooms", { seats: 8 });
    const room = created.body as { id: string };
    expect(created.status).toBe(201);
    const invited = await api("owner", "POST", `/api/meeting/sfu/rooms/${room.id}/participants`, { subject: "target", role: "speaker" });
    expect(invited.status).toBe(201);
    const grant = await api("target", "POST", `/api/meeting/sfu/rooms/${room.id}/credentials`, {});
    expect(grant.status).toBe(200);
    const token = (grant.body as { token: string }).token;
    const ws = joinUpstream(token);
    await untilJoined(ws);
    await Bun.sleep(600);

    // 撤权成功（落盘持久）后正常重启
    const participants = await api("owner", "GET", `/api/meeting/sfu/rooms/${room.id}/participants`);
    const target = (participants.body as { id: string; memberSubject?: string }[]).find((p) => p.memberSubject === "target");
    const kickRes = await api("owner", "DELETE", `/api/meeting/sfu/rooms/${room.id}/participants/${target!.id}`);
    expect(kickRes.status).toBe(204);
    await restartHarness();

    // 信令入口：终态 403（撤权缺席即终态，非 503 退避），绝不复权
    const statuses = new Set<number>();
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const status = await validate(token);
      statuses.add(status);
      if (status === 403) break;
      await Bun.sleep(300);
    }
    expect(statuses.has(403)).toBe(true);
    expect(statuses.has(200)).toBe(false);
    // 重新取票同样终态拒绝（跳过恢复窗 503，必须落终态 403）
    const remint = await remintUntil("target", room.id);
    expect(remint.status).toBe(403);
    ws.close();
  }, 60000);
});
