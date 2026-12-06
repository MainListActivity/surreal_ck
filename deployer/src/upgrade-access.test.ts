import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

test.skipIf(process.platform !== "linux")("firewalld 只在预约窗口临时开放来源，撤销时保留其他来源和永久封闭规则", async () => {
  const fixture = await mkdtemp("/tmp/sck-upgrade-access-");
  try {
    const [keyScript, source] = await Promise.all([
      Bun.file(new URL("../../shared/src/delivery-ssh-key.sh", import.meta.url)).text(),
      Bun.file(new URL("../../shared/src/delivery-upgrade-access.sh", import.meta.url)).text(),
    ]);
    const state = join(fixture, "state");
    const system = join(fixture, "system");
    const home = join(fixture, "home");
    await Promise.all([state, system, home].map(path => mkdir(path, { mode: 0o700 })));
    await writeFile(join(state, "installed"), "");
    await writeFile(join(state, "container-runtime"), "podman\n");
    const path = join(fixture, "maintenance-access.sh");
    const script = source.replace("state=/var/lib/surreal-ck-byoc", "state=" + state)
      .replaceAll("/etc/systemd/system/", system + "/").replace('"$EUID" == 0', '"$EUID" -ge 0');
    const shims = String.raw`
systemctl() { :; }
getent() { :; }
runuser() { shift 3; HOME="$fixture_home" "$@"; }
iptables() { return 50; }
date() { if [[ "$1" == +%s ]]; then printf '%s\n' "$fixture_now"; else command date "$@"; fi; }
firewall-cmd() {
  local scope=runtime zone= rule= op= timeout=
  for arg in "$@"; do
    case "$arg" in
      --state) printf 'running\n'; return ;;
      --get-zones) printf 'public internal\n'; return ;;
      --permanent) scope=permanent ;;
      --zone=*) zone=@{arg#*=} ;;
      --query-rich-rule=*|--add-rich-rule=*|--remove-rich-rule=*) op=@{arg%%=*}; rule=@{arg#*=} ;;
      --timeout=*) timeout=@{arg#*=} ;;
      *) return 42 ;;
    esac
  done
  [[ "$zone" == public || "$zone" == internal ]] || return 42
  local name="$fixture_root/$scope-$zone"
  case "$rule" in
    *'source address="203.0.113.8/32"'*'port port="22" protocol="tcp" drop') name+=-deny ;;
    *'source address="203.0.113.8/32"'*'port port="22" protocol="tcp" accept') name+=-allow ;;
    *) return 42 ;;
  esac
  case "$op" in
    --query-rich-rule) [[ -f "$name" ]] ;;
    --add-rich-rule)
      if [[ "$name" == *-allow ]]; then [[ "$scope/$timeout" == runtime/60s ]] || return 42; fi
      printf '%s\n' "$rule" > "$name"
      ;;
    --remove-rich-rule) rm -- "$name" ;;
    *) return 42 ;;
  esac
}
`.replaceAll("@{", "${");
    await writeFile(path, keyScript + "\n" + shims + "\n" + script, { mode: 0o700 });
    const id = "00000000-0000-4000-8000-000000000001";
    const blob = "A".repeat(68);
    const start = "2000000000";
    const end = "2000000060";
    const keyPath = join(home, ".ssh", "authorized_keys");
    const unrelated = "ssh-ed25519 " + "B".repeat(68) + " customer\n";
    await mkdir(join(home, ".ssh"), { mode: 0o700 });
    await writeFile(keyPath, unrelated, { mode: 0o600 });
    const run = (action: string, now: string, receipt?: string) => {
      const result = Bun.spawnSync(["bash", "--noprofile", "--norc", path, action, id, start, end, "203.0.113.8/32", "client", blob],
        { env: { PATH: process.env.PATH, fixture_root: fixture, fixture_home: home, fixture_now: now }, stderr: "pipe" });
      const stderr = result.stderr.toString();
      expect(result.exitCode, stderr).toBe(0);
      if (receipt !== undefined) expect(result.stdout.toString(), stderr).toBe(receipt);
    };
    run("grant", "1999999940");
    expect(await Bun.file(join(fixture, "runtime-public-allow")).exists()).toBeFalse();
    expect(await Bun.file(join(fixture, "permanent-public-deny")).exists()).toBeTrue();
    expect(await Bun.file(join(system, "sck-upgrade-access-" + id + "-open.timer")).exists()).toBeTrue();
    run("open", start);
    run("grant", start);
    expect(await Bun.file(join(fixture, "runtime-public-allow")).exists()).toBeTrue();
    expect(await Bun.file(join(fixture, "runtime-internal-allow")).exists()).toBeTrue();
    expect((await Bun.file(keyPath).text()).match(new RegExp(blob, "gu"))).toHaveLength(1);
    run("close-report", "2000000030", "SCK_UPGRADE_ACCESS_V1 true true\n");
    run("close", end, "SCK_UPGRADE_ACCESS_V1 true true\n");
    for (const zone of ["public", "internal"]) {
      expect(await Bun.file(join(fixture, "runtime-" + zone + "-allow")).exists()).toBeFalse();
      expect(await Bun.file(join(fixture, "runtime-" + zone + "-deny")).exists()).toBeTrue();
      expect(await Bun.file(join(fixture, "permanent-" + zone + "-deny")).exists()).toBeTrue();
    }
    expect(await Bun.file(keyPath).text()).toBe(unrelated + "\n");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
