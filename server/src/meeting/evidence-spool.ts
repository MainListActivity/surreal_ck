import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { EvidenceEvent, EvidenceManifest } from "./evidence-ledger";
import { evidenceHash } from "./evidence-vault";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const partial = /^archive-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.partial\.mp4$/u;
const track = /^TR_[a-z0-9]+-[0-9]+-(?:audio|video)\.(?:ogg|mp4|webm|m4a)$/iu;
const missing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT";
type Payload = { room?: string; previousRoom?: string | null };
export type SpoolPurge = (workspace: string, meeting: string, manifest: EvidenceManifest, events: readonly EvidenceEvent[]) => Promise<void>;

// Darwin lacks Linux's /proc/self/fd/N directory traversal. A short-lived child
// pins its cwd in the kernel; validated inode + device bind it to the opened directory.
// Never interpolate names into source code and never run a shell.
const cleanupChild = `
  const { readdir, unlink, open, stat } = await import("node:fs/promises");
  const plan = await new Response(Bun.stdin.stream()).json();
  const here = await stat(".", { bigint: true });
  const parent = await stat("..", { bigint: true });
  if (String(here.dev)!==plan.dev || String(here.ino)!==plan.ino ||
      String(parent.dev)!==plan.parentDev || String(parent.ino)!==plan.parentIno) throw Error("spool identity changed");
  const names = new Set(plan.names);
  const partial = ${partial.toString()};
  const entries = await readdir(".", { withFileTypes: true });
  for (const e of entries) if (!e.isFile() || (!names.has(e.name) && !partial.test(e.name))) throw Error("unregistered spool object");
  for (const e of entries) try { await unlink(e.name); } catch (err) { if (err.code!=="ENOENT") throw err; }
  const d=await open("."); try { await d.sync(); } finally { await d.close(); }
  if ((await readdir(".")).length) throw Error("spool not empty");
`;

// Slugs, room names and filenames from HTTP requests must never reach filesystem operations.
// Both ownership and filenames come from the hash-verified, sealed archive.
export function sealedSpoolCleanup(directory?: string): SpoolPurge {
  return async (workspace, meeting, manifest, events) => {
    if (manifest.workspace !== workspace || manifest.meeting !== evidenceHash(Buffer.from(meeting)).toString("hex"))
      throw new Error("暂存清单与会议范围不一致");
    const starts = new Map(events.filter(e => e.kind === "recording-started").map(e => [e.id, e]));
    if (!starts.size) {
      if (manifest.files.some(f => f.path.endsWith("archive.mp4"))) throw new Error("缺少媒体暂存所有权记录");
      return;
    }
    let last: string | undefined = meeting.startsWith("daily:") ? meeting.slice(6)
      : (events.find(e => e.kind === "recording-ended")?.payload as Payload | undefined)?.room;
    if (!last || !uuid.test(last)) throw new Error("缺少可信结束房间");
    if (!directory || !isAbsolute(directory) || resolve(directory) === "/") throw new Error("未配置会议录制暂存卷");
    const root = resolve(directory);
    if (await realpath(root) !== root) throw new Error("暂存根路径无效");
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const base = await open(root, flags);
    try {
      const parent = await base.stat({ bigint: true });
      const rooms = new Set<string>();
      while (last) {
        const event = starts.get(last);
        const payload = event?.payload as Payload | null;
        if (!uuid.test(last) || !event || payload?.room !== last || rooms.has(last)) throw new Error("录制段所有权不一致");
        rooms.add(last);
        last = payload.previousRoom ?? undefined;
      }
      let index = 0;
      for (const room of rooms) {
        const prefix = index++ === 0 ? "" : `room-${room}-`;
        const names = new Set<string>();
        for (const { path } of manifest.files) {
          if (!path.startsWith(prefix)) continue;
          const file = path.slice(prefix.length);
          if (file === "archive.mp4") names.add("archive.ready.mp4");
          else if (track.test(file)) names.add(file);
        }
        if (!names.has("archive.ready.mp4")) throw new Error("暂存段未在封存媒体中登记");
        const child = join(root, "ck-meeting-" + room);
        let dir;
        try { dir = await open(child, flags); } catch (e) { if (missing(e)) continue; throw e; }
        try {
          const identity = await dir.stat({ bigint: true });
          // cwd pins the child directory. Validate both it and its parent again inside the child
          // before unlinking. Symlink entries and unregistered files block the entire directory.
          const childProcess = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "-e", cleanupChild], {
            cwd: child, env: {}, stdin: new Blob([JSON.stringify({ names: [...names], dev: String(identity.dev),
              ino: String(identity.ino), parentDev: String(parent.dev), parentIno: String(parent.ino) })]), stdout: "ignore", stderr: "ignore",
          });
          if (await childProcess.exited !== 0) throw new Error("暂存目录含未登记对象或不可清理，需核对后重试");
        } finally { await dir.close(); }
      }
    } finally { await base.close(); }
  };
}
