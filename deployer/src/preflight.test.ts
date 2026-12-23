import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePreflight, preflightScript } from "./preflight";
import { hostScript } from "./host-ssh";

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

test("私有申报凭证预检不用网络、不输出文件内容；无效时不触碰安装标记", async () => {
  const root = await mkdtemp("/tmp/sck-turnstile-preflight-");
  const dir = join(root, "turnstile");
  const marker = join(root, "bind-order-called");
  const secret = "synthetic-marker".repeat(2);
  const secretFile = join(dir, "secret");
  try {
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "sitekey"), "fixture-site-fixture-site\n", { mode: 0o600 });
    const shell = await hostScript("prepare-host.sh");
    const run = (on: boolean) => {
      const setup = [
        "set -eu",
        `state='${root}'; order_id=test; binding=test; generate_hook_secret=0`,
        "detect_host_platform() { host_runtime=docker; }",
        "host_architecture() { printf amd64; }",
        "expected_runtime=docker; expected_arch=amd64",
        // The test runs unprivileged. Substitute only stat's owner field, keeping the real file's mode/size/nlink.
        "stat() { command stat \"$@\" | sed -E 's/^[0-9]+([ :])/0\\1/'; }",
        `bind_order() { touch '${marker}'; exit 42; }`,
        on ? `claims_turnstile_dir='${dir}'` : "",
      ].join("\n");
      const child = Bun.spawnSync(["bash", "--noprofile", "--norc", "-s"], { stdin: Buffer.from(setup + "\n" + shell) });
      expect(child.stdout.toString().includes(secret)).toBe(false);
      expect(child.stderr.toString().includes(secret)).toBe(false);
      return child;
    };
    const reject = async () => {
      const child = run(true);
      expect(child.exitCode).toBe(0);
      expect(child.stdout.toString()).toBe("SCK_HOST_V1 reject claims-turnstile\n");
      expect(await Bun.file(marker).exists()).toBe(false);
    };
    await reject();
    // Cloudflare 官方公开 dummy 只用于此预检单测，不来自浏览器可导入模块。
    const dummySecrets = [
      "1x0000000000000000000000000000000AA",
      "2x0000000000000000000000000000000AA",
      "3x0000000000000000000000000000000AA",
    ];
    for (const value of [...dummySecrets, secret + "\n\n", "a".repeat(258), "not a key"]) {
      await writeFile(secretFile, value, { mode: 0o600 });
      await reject();
    }
    await writeFile(secretFile, "fixture-site-fixture-site");
    await reject();
    await writeFile(secretFile, secret + "\n");
    await chmod(secretFile, 0o644);
    await reject();
    await chmod(secretFile, 0o600);
    expect(run(true).exitCode).toBe(42);
    expect(await Bun.file(marker).exists()).toBe(true);
    await rm(marker);
    await rm(secretFile);
    await symlink(join(dir, "sitekey"), secretFile);
    await reject();
    expect(run(false).exitCode).toBe(42);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
