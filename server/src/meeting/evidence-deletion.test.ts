import { expect, test } from "bun:test";
import { MeetingEvidenceArchive } from "./evidence-archive";
import { deriveEvidenceWorkspaceKey, EvidenceVault, evidenceHash } from "./evidence-vault";

test("正式存证：确认绑定管理员/会议/有效期；清理故障仍撤销旧票据，可恢复，审计不可覆盖", async () => {
  const data = new Map<string, Uint8Array>();
  let fail = true;
  const vault = new EvidenceVault({
    read: async (key) => data.get(key) ?? null,
    async create(key, bytes) { if (data.has(key)) return false; data.set(key, bytes); return true; },
    async remove(key) { if (fail) throw new Error("fixture interruption"); data.delete(key); },
  }, deriveEvidenceWorkspaceKey(Buffer.alloc(32, 42)));
  let time = Date.parse("2026-12-09T00:00:00Z");
  const projections = new Map<string, unknown>();
  const archive = new MeetingEvidenceArchive(vault, "fixture", 30, async (workspace) => ({
    async query(sql, args) {
      const id = workspace + String(args?.id);
      if (sql.startsWith("CREATE")) projections.set(id, args?.projection);
      return [projections.has(id) ? [projections.get(id)] : []];
    },
  }), () => time);
  const workspace = "ws_fixture", meeting = "roster_meeting:a", daily = "daily:r";
  for (const [ws, id] of [[workspace, meeting], [workspace, "roster_meeting:b"], ["ws_other", meeting], [workspace, daily]] as const) {
    await archive.seal(ws, id, new Date(time).toISOString(), {}, new Map([["media.bin", Buffer.alloc(4 * 1024 * 1024 + 1)]]));
  }
  const confirm = () => archive.deletionConfirmation(workspace, meeting, "admin");
  const erase = (ticket?: string) => archive.deleteSealed(workspace, meeting, "admin", ticket);
  const expired = await confirm(); time += 60_001;
  await expect(erase(expired.confirmation)).rejects.toMatchObject({ status: 403 });
  const { confirmation } = await confirm();
  for (const attempt of [() => erase(), () => archive.deleteSealed(workspace, meeting, "other", confirmation),
    () => archive.deleteSealed(workspace, "roster_meeting:b", "admin", confirmation), () => archive.deleteSealed("ws_other", meeting, "admin", confirmation)]) {
    await expect(attempt()).rejects.toMatchObject({ status: 403 });
  }
  const { token, root } = await archive.grant(workspace, meeting, "admin");
  await expect(erase(confirmation)).rejects.toThrow("fixture interruption");
  const scope = { workspace, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
  const intent = await vault.read(scope, "audit/delete-intent.json");
  expect(JSON.parse(intent!.toString())).toEqual({ workspace, meeting, subject: "admin", root, operation: "delete-intent", at: new Date(time).toISOString() });
  expect(await vault.read(scope, "audit/delete-complete.json")).toBeNull();
  await expect(archive.grant(workspace, meeting, "admin")).rejects.toMatchObject({ status: 410 });
  await expect(archive.download(workspace, meeting, "admin", token)).rejects.toMatchObject({ status: 410 });
  fail = false;
  await erase((await confirm()).confirmation);
  await expect(erase(confirmation)).rejects.toMatchObject({ status: 410 });
  await archive.publish(workspace, meeting);
  await expect(archive.seal(workspace, meeting, new Date(time).toISOString(), {}, new Map())).rejects.toMatchObject({ status: 410 });
  expect(await vault.read(scope, "chunks/media.bin/0")).toBeNull();
  expect(await vault.read(scope, "chunks/media.bin/1")).toBeNull();
  expect(await vault.read(scope, "files/ledger.json")).toBeNull();
  expect(await vault.read(scope, "audit/delete-intent.json")).toEqual(intent);
  expect(await vault.read(scope, "audit/delete-complete.json")).not.toBeNull();
  expect(await archive.hasRoot(workspace, meeting)).toBe(true);
  const [purge, staleSeal] = await Promise.allSettled([
    archive.deleteSealed(workspace, daily, "admin"),
    archive.seal(workspace, daily, new Date(time).toISOString(), {}, new Map([["media.bin", Buffer.from("stale")]])),
  ]);
  expect(purge.status).toBe("fulfilled");
  expect(staleSeal.status).toBe("rejected");
  expect(await vault.read({ workspace, meeting: evidenceHash(Buffer.from(daily)).toString("hex") }, "files/media.bin")).toBeNull();
  expect((await archive.status("ws_other", meeting)).root).toHaveLength(64);
  await expect(vault.removePayload(scope, "audit/delete-intent.json")).rejects.toThrow();
});

test("真实私有目录只清除已封存的包产物，审计和相邻会议保留", async () => {
  const { mkdtemp, rm, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { privateEvidenceDirectory } = await import("./evidence-filesystem");
  const dir = await mkdtemp(join(tmpdir(), "d47-package-"));
  try {
    const vault = new EvidenceVault(privateEvidenceDirectory(dir), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 7)));
    const a = { workspace: "ws", meeting: "a" }, b = { workspace: "ws", meeting: "b" };
    for (const scope of [a, b]) {
      await vault.create(scope, "files/movie.mp4", Buffer.from("synthetic"));
      await vault.create(scope, "audit/delete-intent.json", Buffer.from("{}"));
    }
    await vault.removePayload(a, "files/movie.mp4");
    await vault.removePayload(a, "files/movie.mp4");
    expect(await vault.create(a, "files/movie.mp4", Buffer.from("stale writer"))).toBe(false);
    expect(await vault.read(a, "files/movie.mp4")).toBeNull();
    expect((await vault.read(b, "files/movie.mp4"))!.toString()).toBe("synthetic");
    expect((await vault.read(a, "audit/delete-intent.json"))!.toString()).toBe("{}");
    await symlink(join(dir, "v1/ws/b"), join(dir, "v1/ws/c"));
    await expect(vault.removePayload({ workspace: "ws", meeting: "c" }, "files/movie.mp4")).rejects.toThrow();
    expect((await vault.read(b, "files/movie.mp4"))!.toString()).toBe("synthetic");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("D47：封存核验后回收全部段的暂存；旧产物再次删除，仅清本会议；未知文件不误删且可重试", async () => {
  const { mkdtemp, mkdir, rm, readdir, realpath, symlink, unlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sealedSpoolCleanup } = await import("./evidence-spool");
  const { privateEvidenceDirectory } = await import("./evidence-filesystem");
  const tmp = await realpath(await mkdtemp(join(tmpdir(), "d47-managed-")));
  const spool = join(tmp, "spool"); await mkdir(spool);
  const a = crypto.randomUUID(), b = crypto.randomUUID(), neighbor = crypto.randomUUID();
  const room = (id: string) => join(spool, "ck-meeting-" + id);
  const track = "TR_abc-12345-audio.ogg", composite = "archive.ready.mp4", scratch = "archive-" + crypto.randomUUID() + ".partial.mp4";
  try {
    for (const id of [a,b,neighbor]) {
      await mkdir(room(id));
      for (const f of [track, composite, scratch]) await Bun.write(join(room(id), f), "synthetic media");
    }
    const vault = new EvidenceVault(privateEvidenceDirectory(join(tmp, "vault")), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 7)));
    let projection: unknown;
    const ws = "ws_01", meeting = "roster_meeting:demo", at = "2026-12-09T12:00:00.000Z";
    const scope = { workspace: ws, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
    const archive = new MeetingEvidenceArchive(vault, "fixture", 30, async () => ({
      async query(sql, args) {
        if (sql.startsWith("CREATE")) projection = args?.projection;
        return [projection ? [projection] : []];
      },
    }), Date.now, sealedSpoolCleanup(spool));
    await archive.append(ws, meeting, { id: a, kind: "recording-started", at, payload: { room: a, previousRoom: null } });
    await archive.append(ws, meeting, { id: b, kind: "recording-started", at, payload: { room: b, previousRoom: a } });
    await archive.append(ws, meeting, { id: b + ":end", kind: "recording-ended", at, payload: { room: b } });
    const paths = [track, "archive.mp4", "room-" + a + "-" + track, "room-" + a + "-archive.mp4",
      "subtitle.vtt", "poster.webp", "audio-preview.ogg", "notes-export.txt"];
    const archiveFiles = new Map(paths.map(f => [f, Buffer.from("synthetic media")]));
    await Bun.write(join(room(a), "unregistered"), "do not touch");
    await expect(archive.seal(ws, meeting, at, {}, archiveFiles)).rejects.toThrow("暂存目录");
    expect(await archive.hasRoot(ws, meeting)).toBe(true);
    expect(await Bun.file(join(room(a), track)).exists()).toBe(true);
    await unlink(join(room(a), "unregistered"));
    await archive.publish(ws, meeting);
    expect(await readdir(room(a))).toEqual([]); expect(await readdir(room(b))).toEqual([]);
    expect(await readdir(room(neighbor))).toHaveLength(3);
    const grant = await archive.grant(ws, meeting, "admin");
    // Old deployments may still have local cleartext from previous seals.
    await Bun.write(join(room(a), composite), "synthetic media");
    await symlink(join(room(neighbor), track), join(room(b), track));
    const confirm = async () => (await archive.deletionConfirmation(ws, meeting, "admin")).confirmation;
    await expect(archive.deleteSealed(ws, meeting, "admin", await confirm())).rejects.toThrow("暂存目录");
    await expect(archive.download(ws, meeting, "admin", grant.token)).rejects.toMatchObject({ status: 410 });
    expect(await vault.read(scope, "audit/delete-managed-complete.json")).toBeNull();
    await unlink(join(room(b), track));
    await archive.deleteSealed(ws, meeting, "admin", await confirm());
    for (const f of paths) expect(await vault.read(scope, "files/" + f)).toBeNull();
    expect(await readdir(room(a))).toEqual([]); expect(await readdir(room(b))).toEqual([]);
    expect(await readdir(room(neighbor))).toHaveLength(3);
    expect(JSON.parse((await vault.read(scope, "audit/delete-managed-complete.json"))!.toString()))
      .toMatchObject({ subject: "admin", workspace: ws, meeting, root: grant.root });
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test("对象适配器报告成功但内容仍可读：不接受完成状态", async () => {
  const retained = new Map<string, Uint8Array>();
  const vault = new EvidenceVault({
    async create(key, value) { retained.set(key, value); return true; },
    async read(key) { return retained.get(key) ?? null; },
    async remove() {},
  }, deriveEvidenceWorkspaceKey(Buffer.alloc(32, 9)));
  const scope = { workspace: "ws", meeting: "m" };
  await vault.create(scope, "files/thumbnail.webp", Buffer.from("fixture"));
  await expect(vault.removePayload(scope, "files/thumbnail.webp")).rejects.toThrow("仍可读");
});
