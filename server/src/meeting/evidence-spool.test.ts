import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealedSpoolCleanup } from "./evidence-spool";
import type { EvidenceEvent, EvidenceManifest } from "./evidence-ledger";
import { evidenceHash } from "./evidence-vault";

test("Track Egress 1.15：仅清理绑定同一可信结束房间、同一存证轨道及本地输出的清单", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "egress-sidecar-")));
  try {
    const ws = "synthetic", room = crypto.randomUUID(), name = "ck-meeting-" + room, meeting = "daily:" + room;
    const dir = join(root, name), neighbor = join(root, "ck-meeting-" + crypto.randomUUID());
    await mkdir(dir); await mkdir(neighbor);
    const owner = "TR_Synth1", track = owner + "-1234-audio.ogg", sidecar = "EG_Synth1.json";
    const audio = join(dir, track), adjacent = join(neighbor, track), meta = join(dir, sidecar);
    await Bun.write(adjacent, "other-room");
    const manifest: EvidenceManifest = { version: 1, workspace: ws, meeting: evidenceHash(Buffer.from(meeting)).toString("hex"),
      ledger: { sequence: 3, sha256: "a".repeat(64) }, metadata: {}, files: [track, "archive.mp4"].map(path => ({
        path, bytes: 10, sha256: "b".repeat(64),
      })) };
    const at = "2026-12-09T12:00:00Z";
    const events: EvidenceEvent[] = [{ id: room, at, kind: "recording-started", payload: { room } },
      { id: room + ":end", at, kind: "recording-ended", payload: { room } }];
    const cleanup = () => sealedSpoolCleanup(root)(ws, meeting, manifest, events);
    // Synthetic shape of v1.15.0's config.Manifest, no real IDs or content.
    const m = { egress_id: "EG_Synth1", room_id: "RM_Synth", room_name: name, track_id: owner,
      started_at: 1_000_000_000, ended_at: 2_000_000_000, files: [{ filename: audio, location: audio }] };
    await Bun.write(audio, "owned");
    await Bun.write(meta, JSON.stringify(m));
    await expect(sealedSpoolCleanup(root)(ws, meeting, manifest, events.slice(0, 1))).rejects.toThrow("结束房间");
    expect(await Bun.file(audio).text()).toBe("owned");
    for (const change of [{ room_name: "other" }, { track_id: "TR_other" }, { egress_id: "EG_other" },
      { ended_at: 0 }, { files: [] }, { files: [m.files[0], m.files[0]] }, { files: [{ filename: audio, location: adjacent }] },
      { files: [{ filename: adjacent, location: adjacent }] }]) {
      await Bun.write(meta, JSON.stringify({ ...m, ...change }));
      await expect(cleanup()).rejects.toThrow();
      expect(await Bun.file(audio).text()).toBe("owned");
    }
    await unlink(meta); await symlink(adjacent, meta);
    await expect(cleanup()).rejects.toThrow();
    expect(await Bun.file(adjacent).text()).toBe("other-room"); await unlink(meta);
    await Bun.write(meta, JSON.stringify(m)); await Bun.write(join(dir, "EG_unknown.json"), "{}");
    await expect(cleanup()).rejects.toThrow();
    expect(await Bun.file(meta).exists()).toBe(true);
    await unlink(join(dir, "EG_unknown.json")); await cleanup();
    expect(await readdir(dir)).toEqual([]); expect(await Bun.file(adjacent).text()).toBe("other-room");
    // Historical/partial cleanup: the signed path still proves ownership after deletion of the raw track.
    await Bun.write(meta, JSON.stringify(m)); await cleanup(); expect(await readdir(dir)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
