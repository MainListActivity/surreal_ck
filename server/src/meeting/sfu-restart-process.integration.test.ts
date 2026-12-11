/**
 * 真实进程起停验收：sfu-harness 以独立进程运行，SIGTERM 后同目录重启新进程——
 * 同一客户端凭证（重启前签发的 LiveKit token）在新进程必须继续可用：
 * 权威未明窗口一律 503 可重试、绝不 403；成员册按上游 LiveKit 在场链重建，
 * 主持人身份随 metadata 恢复；被踢（不在上游）的成员不误放。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

const LIVEKIT_PORT = 18790;
const HARNESS_PORT = 18792;
const upstream = `http://127.0.0.1:${LIVEKIT_PORT}`;
const harness = `http://127.0.0.1:${HARNESS_PORT}`;
const fixture = new URL("./restart-fixture/", import.meta.url).pathname;

const children: Subprocess[] = [];
function spawn(cmd: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" });
  children.push(child);
  return child;
}

afterAll(async () => {
  for (const child of children.splice(0)) {
    try { child.kill(); } catch { /* 已退出 */ }
    await child.exited.catch(() => undefined);
  }
});

const post = async (base: string, path: string, body: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as never };
};
const getJson = async (path: string) => {
  const res = await fetch(`${harness}${path}`);
  return { status: res.status, body: await res.json().catch(() => ({})) as never };
};

async function waitReady(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${harness}/ready`).catch(() => undefined);
    if (res?.status === 200) return;
    if (Date.now() > deadline) throw new Error("harness 就绪超时");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function payloadOf(token: string): { sub: string } {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string };
}

const joinUpstream = (roomId: string, identity: string, metadata: string, name: string) =>
  post(upstream, `/rooms/ck-meeting-${roomId}/participants`, { identity, metadata, name });

test("真实起停进程：重启后同一客户端凭证继续可用、成员册按上游权威重建", async () => {
  spawn(["bun", `${fixture}fake-livekit.mjs`], { FAKE_LIVEKIT_PORT: String(LIVEKIT_PORT) });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const dir = await mkdtemp(join(tmpdir(), "sfu-restart-e2e-"));

  const startHarness = () => spawn(["bun", `${fixture}sfu-harness.ts`], {
    HARNESS_PORT: String(HARNESS_PORT), SFU_STATE_DIR: dir, FAKE_LIVEKIT_URL: upstream,
  });

  // —— 进程 A：建房、邀请、取票、上游在场 ——
  let proc = startHarness();
  await waitReady();
  const created = await post(harness, "/create", { subject: "hostsub", name: "主持人" });
  expect(created.status).toBe(200);
  const roomId = (created.body as { id: string }).id;
  await post(harness, "/invite", { roomId, subject: "hostsub", name: "主持人", invitee: "membersub", role: "speaker" });
  const hostGrant = await post(harness, "/credentials", { roomId, subject: "hostsub", name: "主持人" });
  const memberGrant = await post(harness, "/credentials", { roomId, subject: "membersub", name: "成员" });
  expect(hostGrant.status).toBe(200);
  expect(memberGrant.status).toBe(200);
  const hostToken = (hostGrant.body as { token: string }).token;
  const memberToken = (memberGrant.body as { token: string }).token;
  // 被踢成员：重启前取过票，但上游已不在场（踢人即驱出 LiveKit 房）。
  await post(harness, "/invite", { roomId, subject: "hostsub", name: "主持人", invitee: "kickedsub", role: "speaker" });
  const kickedGrant = await post(harness, "/credentials", { roomId, subject: "kickedsub", name: "被踢者" });
  const kickedToken = (kickedGrant.body as { token: string }).token;
  await joinUpstream(roomId, payloadOf(hostToken).sub, "host", "主持人");
  await joinUpstream(roomId, payloadOf(memberToken).sub, "", "成员");
  await post(harness, "/flush", {});

  const firstValidate = await getJson(`/validate?token=${hostToken}`);
  expect(firstValidate.status).toBe(200);

  // —— 真实 SIGTERM 停进程，同目录起新进程 ——
  proc.kill();
  await proc.exited;
  children.splice(children.indexOf(proc), 1);
  proc = startHarness();
  await waitReady();

  // —— 同一 token 在新进程：允许先 503 退避，绝不可 403，终须 200 ——
  const outcome = async (token: string, budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    const statuses: number[] = [];
    for (;;) {
      const res = await getJson(`/validate?token=${token}`);
      statuses.push(res.status);
      if (res.status === 200) return { ok: true as const, statuses };
      if (Date.now() > deadline) return { ok: false as const, statuses };
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  };
  const hostOut = await outcome(hostToken, 12_000);
  expect(hostOut.ok).toBe(true);
  expect(hostOut.statuses).not.toContain(403);
  expect(hostOut.statuses[0]).toBe(503);
  const memberOut = await outcome(memberToken, 12_000);
  expect(memberOut.ok).toBe(true);
  expect(memberOut.statuses).not.toContain(403);

  // 成员册重建完成后：媒体 API（recording 读）不再误拒。
  const recording = await getJson(`/recording?roomId=${roomId}&subject=membersub`);
  expect(recording.status).toBe(200);
  // 主持人身份按上游 metadata 恢复：控制面（邀请）可用。
  const reinvite = await post(harness, "/invite", { roomId, subject: "hostsub", name: "主持人", invitee: "latejoiner", role: "listener" });
  expect(reinvite.status).toBe(200);
  // 被踢成员不得因恢复误放：终态 403。
  const kicked = await getJson(`/validate?token=${kickedToken}`);
  expect(kicked.status).toBe(403);

  await rm(dir, { recursive: true, force: true });
}, 60_000);
