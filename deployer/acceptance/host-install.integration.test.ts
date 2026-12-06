import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBundle, sha256 } from "../src/bundle";
import { orderId } from "../src/cloud/fixtures";
import { hostScript } from "../src/host-ssh";
import type { IdentityHandoff } from "../src/identity";
import { generateLicenseKey, LicenseIssuer } from "../src/license";
import { parsePreflight, preflightScript, runtimeFor } from "../src/preflight";
import { hostPrelude, installPrelude, shellVars } from "../src/render";
import { writeHostInputs } from "./delivery-dry-run-host";

const engineFixture = String.raw`#!/usr/bin/env bash
set -euo pipefail
if [[ "@{0##*/}" == podman ]]; then
  [[ "$1/$2" == "--url/unix:///run/podman/podman.sock" ]]
  shift 2
fi
if [[ "@{0##*/}" == docker-compose ]]; then
  [[ "@{DOCKER_HOST:-}" == unix:///run/podman/podman.sock ]]
  [[ "$DOCKER_API_VERSION" == 1.40 ]]
  set -- compose "$@"
fi
case "$1" in
  info) printf 'fixture engine\n' ;;
  image)
    [[ "$2" == inspect ]]
    os_arch="$fixture_arch"
    id="$fixture_image"
    if [[ "@{0##*/}" == podman ]]; then
      [[ "$4/$5" == '--format/{{.ID}}/{{.Os}}/{{.Architecture}}' ]]
      id="@{id#sha256:}"
    fi
    if [[ "$3" == *@sha256:* && ! -f "$fixture_pulled" ]]; then exit 1; fi
    printf '%s/linux/%s\n' "$id" "$os_arch"
    ;;
  pull) touch "$fixture_pulled"; printf 'pull\n' >> "$fixture_trace" ;;
  tag) printf 'tag\n' >> "$fixture_trace" ;;
  inspect) printf '%s\n' "$fixture_image" ;;
  exec) printf 'bootstrap\n' >> "$fixture_trace" ;;
  compose)
    if [[ "$2" == version ]]; then exit 0; fi
    shift 7
    case "$1" in
      config) : ;;
      up) printf 'up\n' >> "$fixture_trace" ;;
      ps) printf 'fixture-%s\n' "$3" ;;
      run) printf 'bootstrap\n' >> "$fixture_trace" ;;
      *) exit 31 ;;
    esac
    ;;
  *) exit 31 ;;
esac
`.replaceAll("@{", "${");

test.skipIf(process.env.RUN_DELIVERY_HOST_INSTALL !== "1")("同一套签名发布包在隔离主机上安装，重复执行只回读健康状态", async () => {
  const root = await mkdtemp("/tmp/sck-isolated-install-");
  try {
    const state = join(root, "state");
    const bin = join(root, "bin");
    const units = join(root, "units");
    const trace = join(root, "trace");
    const packageLog = join(root, "packages.log");
    await Promise.all([state, bin, units].map(path => mkdir(path, { mode: 0o700 })));
    await writeFile(join(root, "index.html"), "<h1>isolated delivery</h1>\n");
    const webPath = join(root, "web.tar.gz");
    expect(Bun.spawnSync(["tar", "-C", root, "-czf", webPath, "index.html"]).success).toBeTrue();
    const releaseKey = await generateLicenseKey(root);
    const paidAt = new Date().toISOString();
    const licenseIssuer = new LicenseIssuer(root, { licensePayment: async () => ({
      orderId, environment: "sandbox", licensee: "ctm_" + "a".repeat(26), paidAt,
    }) });
    const mockHardware = "nproc() { printf '4\\n'; }\ndf() { :; }\nawk() { case \"$*\" in *MemTotal*) printf '8000000\\n';; *'NR == 2'*) printf '90000000\\n';; *) command awk \"$@\";; esac; }\ntimedatectl() { printf 'yes\\n'; }";
    const checkProcess = Bun.spawnSync(["bash", "--noprofile", "--norc", "-s"], {
      stdin: Buffer.from(mockHardware + "\n" + await preflightScript()), stderr: "pipe",
    });
    const preflight = parsePreflight(checkProcess.stdout.toString());
    if (preflight?.status !== "ready") throw new Error("容器预检未通过 " + checkProcess.stdout.toString() + checkProcess.stderr.toString());
    const runtime = runtimeFor(preflight.os);
    await writeHostInputs(join(root, "inputs"), orderId, releaseKey,
      new Uint8Array(await Bun.file(webPath).arrayBuffer()), preflight.arch);
    const input = join(root, "inputs", orderId);
    const planPath = join(input, "plan.json");
    const plan = await Bun.file(planPath).json();
    await Bun.write(planPath, JSON.stringify({ ...plan, publicIPv4: "203.0.113.11" }));
    const bundle = await readBundle(planPath, join(input, "release-key.pem"), orderId, { licenseIssuer });
    const identity: IdentityHandoff = {
      clientSecret: "fixture-client", activationUrl: "https://idp.example.test/activate-account",
      administrator: { subject: "fixture-admin", email: "admin@example.test", name: "Fixture", slug: "fixture" },
    };
    const deployment = { orderId, ...bundle, identity };
    const [host, platform, containerRuntime, prepare, common, install] = await Promise.all(
      (["host-common.sh", "platform.sh", "container-runtime.sh", "prepare-host.sh", "stack-common.sh", "install-stack.sh"] as const)
        .map(hostScript));
    const engine = engineFixture;
    const fakeCommands = {
      docker: engine, podman: engine, "docker-compose": engine,
      systemctl: "#!/bin/bash\nprintf 'systemd %s\\n' \"$*\" >> \"$fixture_trace\"\n",
      "firewall-cmd": "#!/bin/bash\ncase \"$*\" in --state) printf 'running\\n';; --get-default-zone) printf 'public\\n';; *--query-port=*) exit 1;; *) printf 'firewalld %s\\n' \"$*\" >> \"$fixture_trace\";; esac\n",
      // 生产脚本会隐藏软件源输出。隔离环境保留真实 DNF 调用的诊断并限制等待。
      dnf: String.raw`#!/bin/bash
printf '\n== dnf %s ==\n' "$*" >> "$fixture_package_log"
result=0
/usr/bin/timeout --foreground --kill-after=5s 120s /usr/bin/dnf --setopt=timeout=15 --setopt=retries=2 "$@" >> "$fixture_package_log" 2>&1 || result=$?
printf 'dnf exit=%s\n' "$result" >> "$fixture_package_log"
exit "$result"
`,
      curl: String.raw`#!/bin/bash
case "$*" in
  *--resolve*default-scope*) cat >/dev/null; printf '{"ac":"admin","db":"ws_fixture","can_create_workspace":false}' ;;
  *--resolve*/health) printf '{"status":"ok","surrealdb":"up"}' ;;
  *--resolve*) cat "$fixture_state/web/index.html" ;;
  *)
    printf '\n== 下载公开安装依赖 ==\n' >> "$fixture_package_log"
    result=0
    /usr/bin/timeout --foreground --kill-after=5s 60s /usr/bin/curl --connect-timeout 15 --max-time 40 "$@" 2>> "$fixture_package_log" || result=$?
    printf 'curl exit=%s\n' "$result" >> "$fixture_package_log"
    exit "$result"
    ;;
esac
`,
    };
    await Promise.all(Object.entries(fakeCommands).map(([name, contents]) => writeFile(join(bin, name), contents, { mode: 0o700 })));
    const environment = {
      PATH: bin + ":/usr/local/bin:/usr/bin:/bin:/usr/sbin", fixture_trace: trace, fixture_state: state,
      fixture_arch: preflight.arch, fixture_image: bundle.release.images.server.configDigest, fixture_pulled: join(root, "pulled"),
      fixture_package_log: packageLog,
    };
    const base = host!.replace("state=/var/lib/surreal-ck-byoc", shellVars({ state }));
    const run = async (stage: string, budget: string, program: string) => {
      const child = Bun.spawn(["timeout", "--kill-after=5s", budget, "bash", "--noprofile", "--norc", "-s"], {
        stdin: Buffer.from(program), env: environment, stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const rejected = /^SCK_HOST_V1 reject [a-z-]+\n$/u.exec(stdout)?.[0];
      if (code !== 0 || rejected) {
        const packages = await readFile(packageLog, "utf8").catch(() => "");
        throw new Error(`${stage} 失败（退出码 ${code}）\n${rejected ?? ""}${stderr.slice(-1500)}\n${packages.slice(-3000)}`);
      }
      return stdout;
    };
    const prepareHost = (budget: string) => run("准备主机", budget, [hostPrelude(deployment, runtime), base, platform, prepare].join("\n"));
    const installHost = () => run("安装与验收", "45s", [base, platform, installPrelude(deployment, runtime, containerRuntime!),
      containerRuntime!.replace("/usr/libexec/docker/cli-plugins/docker-compose", join(bin, "docker-compose")),
      common, install!.replace("/etc/systemd/system/", units + "/")].join("\n"));
    expect(await prepareHost("390s")).toBe("SCK_HOST_V1 prepared\n");
    await Bun.write(join(state, "artifacts", "web.tar.gz"), Bun.file(webPath));
    expect(await installHost()).toBe("SCK_INSTALL_V1 healthy\n");
    const receipt = await readFile(trace, "utf8");
    expect(receipt.match(/^bootstrap$/gmu)).toHaveLength(1);
    expect(receipt.match(/^up$/gmu)).toHaveLength(1);
    if (runtime === "podman") {
      expect(receipt).toContain("systemd enable --now firewalld.service podman.socket");
      expect(receipt).toContain("firewalld --zone=public --permanent --add-port=443/tcp");
      expect(receipt).not.toContain("--add-port=22/");
      expect((await readFile(join(units, "sck-byoc-backup.service"), "utf8"))).toContain("Requires=podman.socket");
      const composePath = join(state, "compose.json");
      const compose = await Bun.file(composePath).json();
      expect(compose.services.server.image).toContain("localhost/sck-local/server:");
      for (const service of Object.values(compose.services) as Array<{ volumes: string[] }>) {
        expect(service.volumes.every(volume => volume.endsWith("Z"))).toBeTrue();
      }
      const validation = Bun.spawnSync(["/usr/libexec/docker/cli-plugins/docker-compose", "-f", composePath, "config", "--quiet"], { stderr: "pipe" });
      expect(validation.exitCode, validation.stderr.toString()).toBe(0);
      const verifier = Bun.spawnSync(["systemd-analyze", "verify", ...["sck-byoc-backup.service", "sck-byoc-backup.timer"].map(name => join(units, name)),
        ...["sck-pull-upgrade-apply.socket", "sck-pull-upgrade-apply@.service", "sck-pull-upgrade.service", "sck-pull-upgrade.target"]
          .map(name => join(import.meta.dir, "..", "systemd", name))], { stderr: "pipe" });
      expect(verifier.exitCode, verifier.stderr.toString()).toBe(0);
      expect(Bun.spawnSync(["rpm", "-q", "podman", "firewalld", "age", "rclone", "container-selinux", "diffutils"]).success).toBeTrue();
    }
    const files = (await readdir(state)).filter(name => /^(compose\.json|db-password|hook-secret|platform-key|server-secrets\.env|installed)$/u.test(name));
    const checksum = async () => Promise.all(files.map(async name => sha256(await readFile(join(state, name)))));
    const installed = await checksum();
    expect(files).toHaveLength(6);
    expect(await prepareHost("15s")).toBe("SCK_HOST_V1 installed\n");
    expect(await installHost()).toBe("SCK_INSTALL_V1 healthy\n");
    expect(await checksum()).toEqual(installed);
    expect(await readFile(trace, "utf8")).toBe(receipt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 9 * 60_000);
