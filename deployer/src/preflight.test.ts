import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePreflight, preflightScript } from "./preflight";

test.each([
  { id: "rhel", version: "9.6", machine: "x86_64", arch: "amd64", kernel: "5.14.0-570.el9.x86_64" },
  { id: "rocky", version: "9.7", machine: "aarch64", arch: "arm64", kernel: "5.14.0-611.el9.aarch64" },
  { id: "almalinux", version: "9", machine: "x86_64", arch: "amd64", kernel: "5.14.0-611.el9.x86_64" },
  { id: "rocky", version: "8.10", machine: "x86_64", kernel: "5.14.0-570.el9.x86_64", refused: "操作系统" },
  { id: "almalinux", version: "10.1", machine: "aarch64", kernel: "6.12.0-124.el10.aarch64", refused: "操作系统" },
  { id: "ubuntu", version: "24.04", machine: "x86_64", kernel: "5.14.0-test", refused: "内核" },
  { id: "rhel", version: "9.6", machine: "s390x", kernel: "5.14.0-test", refused: "CPU 架构" },
])("按发行版、版本和架构检查自带服务器 $id $version $machine", async scenario => {
  const root = await mkdtemp("/tmp/sck-preflight-");
  try {
    const release = join(root, "os-release");
    await writeFile(release, "ID=" + scenario.id + "\nVERSION_ID=\"" + scenario.version + "\"\n");
    const script = [
      "uname() { if [[ $1 == -m ]]; then printf '%s\\n' " + scenario.machine + "; else printf '%s\\n' " + scenario.kernel + "; fi; }",
      "nproc() { printf '4\\n'; }",
      "awk() { case \"$*\" in *MemTotal*) printf '8000000\\n';; *) printf '90000000\\n';; esac; }",
      "df() { :; }", "timedatectl() { printf 'yes\\n'; }", "sudo() { :; }",
      (await preflightScript()).replaceAll("/etc/os-release", release),
    ].join("\n");
    const process = Bun.spawnSync(["bash", "--noprofile", "--norc", "-s"], {
      stdin: Buffer.from(script), stderr: "pipe",
    });
    expect(process.exitCode, process.stderr.toString()).toBe(0);
    const report = parsePreflight(process.stdout.toString());
    if (scenario.refused) expect(report).toMatchObject({ status: "rejected", reason: expect.stringContaining(scenario.refused) });
    else expect(report).toEqual({ status: "ready", os: scenario.id, version: scenario.version, arch: scenario.arch });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
