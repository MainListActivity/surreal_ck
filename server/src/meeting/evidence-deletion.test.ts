import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { MeetingEvidenceArchive, workspaceHeld } from "./evidence-archive";
import { privateEvidenceDirectory } from "./evidence-filesystem";
import { MeetingEvidenceLedger } from "./evidence-ledger";
import { deriveEvidenceWorkspaceKey, EvidenceVault, evidenceHash } from "./evidence-vault";

test("正式存证：确认绑定管理员/会议/有效期；清理故障仍撤销旧票据，可恢复，审计不可覆盖", async () => {
  const data = new Map<string, Uint8Array>();
  let fail = true;
  const vault = new EvidenceVault({
    read: async (key) => data.get(key) ?? null,
    async create(key, bytes) { if (data.has(key)) return false; data.set(key, bytes); return true; },
    async remove(key) { if (fail) throw new Error("fixture interruption"); data.delete(key); },
    async list(prefix) { return [...data.keys()].filter((key) => key.startsWith(prefix + "/")).map((key) => key.slice(prefix.length + 1)); },
  }, deriveEvidenceWorkspaceKey(Buffer.alloc(32, 42)));
  let time = Date.parse("2026-12-09T00:00:00Z");
  const projections = new Map<string, unknown>();
  const archive = new MeetingEvidenceArchive(vault, "fixture", 30, async (workspace) => ({
    async query(sql, args) {
      const id = workspace + String(args?.id);
      if (sql.startsWith("CREATE")) projections.set(id, args?.projection);
      return [projections.has(id) ? [projections.get(id)] : []];
    },
  }), () => time, undefined, async () => false, async () => {});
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
  const { readdir, symlink, unlink } = await import("node:fs/promises");
  const { sealedSpoolCleanup } = await import("./evidence-spool");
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
    }), Date.now, sealedSpoolCleanup(spool), async () => false, async () => {});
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

/** 使用真实本地存证目录，可在指定对象上注入删除故障。 */
async function correctedArchive() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "correction-retention-")));
  const files = privateEvidenceDirectory(join(base, "vault"));
  const key = Buffer.alloc(32, 11);
  const removed: string[] = [];
  const control = { fail: "", held: false as boolean | Error, beforeCreate: async (_key: string) => {} };
  const vault = new EvidenceVault({ ...files,
    async create(name, bytes) { await control.beforeCreate(name); return files.create(name, bytes); },
    async remove(name) {
      if (control.fail && name.includes(control.fail)) throw new Error("fixture interruption");
      removed.push(name.split("/").slice(3).join("/"));
      return files.remove!(name);
    },
  }, deriveEvidenceWorkspaceKey(key));
  const projections = new Map<string, unknown>();
  const alerts: OpsAlert[] = [];
  const open = () => new MeetingEvidenceArchive(vault, "fixture", 30, async () => ({
    async query(sql, args) {
      const id = String(args?.id);
      if (sql.startsWith("CREATE")) projections.set(id, args?.projection);
      return [projections.has(id) ? [projections.get(id)] : []];
    },
  }), Date.now, undefined, async () => { if (control.held instanceof Error) throw control.held; return control.held; },
  async (alert) => { alerts.push(alert); });
  const archive = open();
  const workspace = "ws_fixture", meeting = "roster_meeting:a", neighbor = "roster_meeting:b";
  const scope = { workspace, meeting: evidenceHash(Buffer.from(meeting)).toString("hex") };
  const save = (version: number, target = meeting) => archive.recordCorrection(workspace, target, version, `digest-${version}`,
    { reason: "复核笔录", people: [{ name: "示例人员" }] });
  for (const id of [meeting, neighbor]) {
    await archive.seal(workspace, id, new Date().toISOString(), {}, new Map([["votes.json", Buffer.from("synthetic votes")]]));
    for (const version of [2, 3]) expect(await save(version, id)).toBe(true);
  }
  // 首发版本把记录写在审计目录。
  const legacy = await vault.read(scope, "files/correction-v3.json");
  await files.remove!(`v1/${workspace}/${scope.meeting}/files/correction-v3.json`);
  await vault.create(scope, "audit/correction-v3.json", legacy!);
  const erase = async () => archive.deleteSealed(workspace, meeting, "admin", (await archive.deletionConfirmation(workspace, meeting, "admin")).confirmation);
  return { base, vault, archive, open, workspace, meeting, neighbor, scope, save, erase, removed, control, alerts,
    records: async (target = meeting) => Promise.all([2, 3].map((version) => archive.readCorrection(workspace, target, version))),
    close: () => rm(base, { recursive: true, force: true }) };
}

test("更正记录跟随存证包删除：先删记录再删包，新旧位置都删，其他会议不受影响，完成后不再写入", async () => {
  const f = await correctedArchive();
  try {
    expect((await f.records()).map((record) => record?.version)).toEqual([2, 3]);
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBeUndefined();
    await f.erase();
    expect(f.removed.slice(0, 2)).toEqual(["files/correction-v2.json", "audit/correction-v3.json"]);
    expect(f.removed).toContain("files/votes.json");
    expect(await f.records()).toEqual([null, null]);
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBe("complete");
    await expect(f.archive.correction(f.workspace, f.meeting, 2)).rejects.toMatchObject({ status: 410, code: "meeting-evidence-deleted" });
    // 迟到的排队任务不会让记录重新出现，也不会一直重试。
    for (const version of [2, 3, 4]) expect(await f.save(version)).toBe(true);
    expect(await f.records()).toEqual([null, null]);
    expect(await f.archive.readCorrection(f.workspace, f.meeting, 4)).toBeNull();
    expect((await f.records(f.neighbor)).map((record) => record?.version)).toEqual([2, 3]);
    expect(await f.archive.status(f.workspace, f.neighbor)).toMatchObject({ root: expect.any(String) });
    expect(f.alerts).toEqual([]);
  } finally { await f.close(); }
});

test("删除中途失败：下载停用、状态为未完成并告警，不写完成回执；再次执行可补完", async () => {
  // 分别在第二份更正记录和包内容处中断。
  for (const [fail, left] of [["audit/correction-v3", [null, 3]], ["files/votes.json", [null, null]]] as const) {
    const f = await correctedArchive();
    try {
      f.control.fail = fail;
      await expect(f.erase()).rejects.toThrow("fixture interruption");
      expect((await f.records()).map((record) => record?.version ?? null)).toEqual([...left]);
      expect(await f.vault.read(f.scope, "audit/delete-intent.json")).not.toBeNull();
      expect(await f.vault.read(f.scope, "audit/delete-managed-complete.json")).toBeNull();
      // 状态保存在存证域，换一个进程仍能看到。
      expect(await f.open().deletionState(f.workspace, f.meeting)).toBe("incomplete");
      for (const attempt of [() => f.archive.status(f.workspace, f.meeting), () => f.archive.correction(f.workspace, f.meeting, 3)]) {
        await expect(attempt()).rejects.toMatchObject({ status: 410, code: "meeting-evidence-deletion-incomplete" });
      }
      expect(f.alerts).toMatchObject([{ severity: "critical", key: expect.stringContaining(f.scope.meeting) }]);
      expect(JSON.stringify(f.alerts)).not.toContain("示例人员");
      f.control.fail = "";
      await f.erase();
      expect(await f.archive.deletionState(f.workspace, f.meeting)).toBe("complete");
      expect(await f.records()).toEqual([null, null]);
      await expect(f.erase()).rejects.toMatchObject({ code: "meeting-evidence-deleted" });
    } finally { await f.close(); }
  }
});

test("旧流程删过包但更正记录残留：显示未完成，正式删除可以补删", async () => {
  const f = await correctedArchive();
  try {
    for (const name of ["intent", "complete", "managed-complete"]) await f.vault.create(f.scope, `audit/delete-${name}.json`, Buffer.from("{}"));
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBe("incomplete");
    expect((await f.records()).every(Boolean)).toBe(true);
    await f.erase();
    expect(await f.records()).toEqual([null, null]);
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBe("complete");
  } finally { await f.close(); }
});

test("法律保留：包和更正记录都不删，未完成的删除也不继续；读不到保留状态时拒绝删除", async () => {
  const f = await correctedArchive();
  try {
    const { confirmation } = await f.archive.deletionConfirmation(f.workspace, f.meeting, "admin");
    f.control.held = true;
    await expect(f.archive.deletionConfirmation(f.workspace, f.meeting, "admin")).rejects.toMatchObject({ status: 409, code: "meeting-evidence-held" });
    // 保留前拿到的确认也不能用。
    await expect(f.archive.deleteSealed(f.workspace, f.meeting, "admin", confirmation)).rejects.toMatchObject({ code: "meeting-evidence-held" });
    f.control.held = new Error("读取失败");
    await expect(f.archive.deleteSealed(f.workspace, f.meeting, "admin", confirmation)).rejects.toThrow("读取失败");
    expect(f.removed).toEqual([]);
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBeUndefined();
    expect(await f.archive.status(f.workspace, f.meeting)).toMatchObject({ root: expect.any(String) });
    expect(await f.save(4)).toBe(true);
    f.control.held = false; f.control.fail = "audit/correction-v3";
    await expect(f.erase()).rejects.toThrow("fixture interruption");
    f.control.fail = ""; f.control.held = true;
    const count = f.removed.length;
    await expect(f.erase()).rejects.toMatchObject({ code: "meeting-evidence-held" });
    expect(f.removed).toHaveLength(count);
    expect((await f.records())[1]?.version).toBe(3);
    // 登记不存在或无法读取时不当作未保留。
    await expect(workspaceHeld(f.workspace, { query: async () => [[]] })).rejects.toThrow("无法确认");
    expect(await workspaceHeld(f.workspace, { query: async () => [[{ hold: true }]] })).toBe(true);
  } finally { await f.close(); }
});

test("另一进程在保存更正记录期间开始删除：记录不会留下", async () => {
  const f = await correctedArchive();
  try {
    const other = f.open();
    f.control.beforeCreate = async (name) => {
      if (!name.endsWith("correction-v4.json")) return;
      const { confirmation } = await other.deletionConfirmation(f.workspace, f.meeting, "admin");
      await other.deleteSealed(f.workspace, f.meeting, "admin", confirmation);
    };
    expect(await f.save(4)).toBe(true);
    expect(await f.archive.readCorrection(f.workspace, f.meeting, 4)).toBeNull();
    expect(await f.archive.deletionState(f.workspace, f.meeting)).toBe("complete");
  } finally { await f.close(); }
});

test("离站备份恢复后，更正记录仍对应同一份原包", async () => {
  const f = await correctedArchive();
  try {
    const dirs = Object.fromEntries(["custody", "scratch", "stage", "bin", "store"].map((name) => [name, join(f.base, name)])) as Record<string, string>;
    for (const dir of Object.values(dirs)) await mkdir(dir, { mode: 0o700 });
    const config = join(f.base, "rclone.conf");
    await writeFile(config, "", { mode: 0o600 });
    await writeFile(join(dirs.bin!, "rclone"), `#!/bin/sh
[ "$1" = version ] && { echo "rclone v1.60.0"; exit 0; }
file="${dirs.store}/$(basename "$4")"
[ "$3" = rcat ] && exec cat > "$file"
exec cat "$file"
`, { mode: 0o700 });
    const run = (...args: string[]) => {
      const result = Bun.spawnSync(["python3", "-B", join(import.meta.dir, "../../../scripts/deploy/meeting-evidence-backup.py"), ...args,
        "--scratch", dirs.scratch!, "--remote", "fixture:bucket/meeting-evidence", "--rclone-config", config],
      { env: { ...process.env, PATH: `${dirs.bin}:${process.env.PATH}` } });
      expect(result.stderr.toString()).toBe("");
      return JSON.parse(result.stdout.toString()) as { receipt: string; complete: boolean; stage: string };
    };
    const vaultPath = join(f.base, "vault");
    const { receipt, complete } = run("backup", "--evidence-dir", vaultPath, "--custody-dir", dirs.custody!);
    expect(complete).toBe(true);
    const { stage } = run("restore", "--current-evidence-dir", vaultPath, "--receipt", receipt, "--staging-parent", dirs.stage!);
    const restored = new EvidenceVault(privateEvidenceDirectory(join(stage, "quarantine")), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 11)));
    const root = (await restored.read(f.scope, "root.sha256"))!.toString("hex");
    await new MeetingEvidenceLedger(restored).verifiedManifest(f.scope, root);
    for (const [index, path] of ["files/correction-v2.json", "audit/correction-v3.json"].entries()) {
      const record = JSON.parse((await restored.read(f.scope, path))!.toString());
      expect(record).toEqual((await f.records())[index]);
      expect(record).toMatchObject({ version: index + 2, meeting: f.meeting, originalPackage: { root } });
    }
  } finally { await f.close(); }
});
