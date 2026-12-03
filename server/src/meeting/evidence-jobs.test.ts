import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("封存可信根写入后杀死进程，重启自动补写投影且不重复封存", async () => {
  const directory = await mkdtemp(join(tmpdir(), "会议封存-"));
  const worker = (mode: string) => Bun.spawn([process.execPath, "--preload", "./test/setup-env.ts", "-e", `
    import { DateTime } from "surrealdb";
    import { MeetingEvidenceArchive } from "./src/meeting/evidence-archive";
    import { privateEvidenceDirectory } from "./src/meeting/evidence-filesystem";
    import { deriveEvidenceWorkspaceKey, EvidenceVault } from "./src/meeting/evidence-vault";
    const { directory, mode } = JSON.parse(process.env.FIXTURE);
    const workspace = "ws_fixture";
    const meeting = "daily:fixture";
    const at = "2026-11-26T08:00:00.000Z";
    const vault = new EvidenceVault(privateEvidenceDirectory(directory), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 4)));
    const archive = new MeetingEvidenceArchive(vault, "fixture", 60, async () => ({
      async query(sql, args) {
        if (sql.startsWith("CREATE")) {
          if (mode === "first") {
            console.log("可信根已写入");
            await Bun.sleep(60_000);
          }
          await Bun.write(directory + "/projection.json", JSON.stringify(Buffer.from(args.projection.root_sha256).toString("hex")));
        }
        const projection = Bun.file(directory + "/projection.json");
        return (await projection.exists())
          ? [[{ meeting, root_sha256: Buffer.from(await projection.json(), "hex"),
            sealed_at: new DateTime(new Date(at)), retain_until: new DateTime(new Date(Date.parse(at) + 60 * 86400000)) }]]
          : [[]];
      },
    }));
    const jobs = archive.finalization(async (job) => {
      if (await archive.hasRoot(job.workspace, job.meeting)) {
        await archive.publish(job.workspace, job.meeting);
        return;
      }
      if (mode !== "first") throw new Error("不应重新封存");
      await archive.seal(job.workspace, job.meeting, job.at, {}, new Map([["media.bin", Buffer.from("fixture")]]));
    });
    if (mode === "first") await jobs.enqueue({ workspace, meeting, room: "fixture", kind: "daily", actor: "host", at });
    jobs.start();
    await jobs.resume();
    console.log((await archive.status(workspace, meeting)).root);
    process.exit(0);
  `], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, FIXTURE: JSON.stringify({ directory, mode }) },
    stdout: "pipe", stderr: "pipe" });
  const first = worker("first");
  let second: ReturnType<typeof worker> | undefined;
  try {
    const reader = first.stdout.getReader();
    const signaled = await Promise.race([reader.read(), Bun.sleep(4000).then(() => { throw new Error("子进程未进入投影写入"); })]);
    expect(new TextDecoder().decode(signaled.value)).toContain("可信根已写入");
    first.kill("SIGKILL");
    expect(await first.exited).not.toBe(0);
    second = worker("restart");
    const [result, stdout, stderr] = await Promise.all([second.exited, new Response(second.stdout).text(), new Response(second.stderr).text()]);
    expect(stderr).toBe("");
    expect(result).toBe(0);
    expect(stdout.trim()).toMatch(/^[a-f0-9]{64}$/u);
  } finally {
    first.kill();
    second?.kill();
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);

test("封存失败时日志带上任务类型、工作区与错误摘要，任务保留待重试", async () => {
  const { EvidenceJobs } = await import("./evidence-jobs");
  const { privateEvidenceDirectory } = await import("./evidence-filesystem");
  const { deriveEvidenceWorkspaceKey, EvidenceVault } = await import("./evidence-vault");
  const directory = await mkdtemp(join(tmpdir(), "会议封存失败-"));
  try {
    const vault = new EvidenceVault(privateEvidenceDirectory(directory), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 5)));
    let attempts = 0;
    const jobs = new EvidenceJobs(vault, async () => {
      attempts += 1;
      throw Object.assign(new Error("workspace database ws_gone does not exist"), { code: "db-missing" });
    });
    await jobs.enqueue({ kind: "daily", workspace: "ws_gone", meeting: "daily:x", room: "r", actor: "a", at: "2026-11-26T08:00:00.000Z" });
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { logged.push(args); };
    try {
      await jobs.resume();
      await jobs.resume();
    } finally {
      console.error = original;
    }
    expect(attempts).toBe(2);
    expect(logged).toHaveLength(2);
    expect(logged[0]?.[1]).toMatchObject({
      kind: "daily",
      workspace: "ws_gone",
      errorName: "Error",
      errorCode: "db-missing",
      errorMessage: "workspace database ws_gone does not exist",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("永久失败的任务记为放弃、不再重试；判定出错时继续重试", async () => {
  const { EvidenceJobs } = await import("./evidence-jobs");
  const { privateEvidenceDirectory } = await import("./evidence-filesystem");
  const { deriveEvidenceWorkspaceKey, EvidenceVault } = await import("./evidence-vault");
  const directory = await mkdtemp(join(tmpdir(), "会议封存放弃-"));
  const original = { error: console.error, warn: console.warn };
  console.error = () => undefined;
  console.warn = () => undefined;
  try {
    const vault = new EvidenceVault(privateEvidenceDirectory(directory), deriveEvidenceWorkspaceKey(Buffer.alloc(32, 6)));
    let attempts = 0;
    let checkFails = true;
    const jobs = new EvidenceJobs(
      vault,
      async () => { attempts += 1; throw new Error("gone"); },
      async () => { if (checkFails) throw new Error("system db timeout"); return "workspace-deleted"; },
    );
    await jobs.enqueue({ kind: "roster", workspace: "ws_gone", meeting: "m", room: "r", actor: "a", at: "2026-11-26T08:00:00.000Z" });
    await jobs.resume();
    expect(attempts).toBe(1);
    checkFails = false;
    await jobs.resume();
    expect(attempts).toBe(2);
    await jobs.resume();
    await jobs.resume();
    expect(attempts).toBe(2);
    expect(await vault.list({ workspace: "evidence-jobs", meeting: "finalization" }, "abandoned")).toHaveLength(1);
  } finally {
    console.error = original.error;
    console.warn = original.warn;
    await rm(directory, { recursive: true, force: true });
  }
});
