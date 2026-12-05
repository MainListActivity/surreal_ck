import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { imageNames, sha256 } from "./bundle";
import { hostScript } from "./host-ssh";
import { shellVars } from "./render";
import { upgradeOutcome } from "@surreal-ck/shared/delivery-upgrade";

const id = "00000000-0000-4000-8000-000000000001";
const oldImages = Object.fromEntries(imageNames.map(name => [name, sha256(name)]));
const newServer = sha256("new server image");
const targetImages = { ...oldImages, server: newServer };

async function hostScenario(migration: "none" | "schema" | "data-format", fault: "health" | "backup" | "digest") {
  const root = await mkdtemp("/tmp/sck-upgrade-stack-");
  const state = join(root, "state");
  const upgradeDir = join(state, "upgrades", id);
  const artifacts = join(upgradeDir, "artifacts");
  const bin = join(root, "bin");
  const log = join(root, "fixture-actions");
  try {
    await Promise.all([bin, artifacts, ...["rocksdb", "config", "evidence", "web"].map(name => join(state, name))].map(path => mkdir(path, { recursive: true })));
    const files = {
      "order": "fixture", "Caddyfile": "fixture caddy config", "livekit.yaml": "fixture livekit config", "turnserver.conf": "fixture turn config",
      "compose.json": JSON.stringify({ services: Object.fromEntries(imageNames.map(name => [name, { image: oldImages[name], volumes: [] }])) }),
      "image-ids.json": JSON.stringify(oldImages), "web/index.html": "existing website",
      "config/license.json": "old public license", "config/license-key.pem": "verification key",
      "rocksdb/CURRENT": "MANIFEST-000001\n", "rocksdb/MANIFEST-000001": "fixture database data",
      "backup-rclone.conf": "", "backup.sh": "copyto file 'customer:backups'\"/sck-$stamp.tar.cms\"",
      "server.env": [
        "SELF_HOST_LICENSE_ID=license", "OIDC_ISSUER=https://idp.example.test/t/customer", "OIDC_CLIENT_ID=client",
        "OIDC_AUDIENCE=audience", "MEETING_SFU_APP_ORIGIN=https://app.example.test", "MEETING_SFU_SIGNAL_URL=https://signal.example.test",
      ].join("\n"),
    };
    await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(state, name), text)));
    await mkdir(join(root, "target"));
    await writeFile(join(root, "target", "index.html"), "upgraded website");
    const tarPath = join(artifacts, "web.tar.gz");
    expect(Bun.spawnSync(["tar", "-C", join(root, "target"), "-czf", tarPath, "index.html"]).success).toBeTrue();
    expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", join(root, "fixture-key"), "-out", join(state, "backup-recipient.pem"), "-subj", "/CN=fixture", "-days", "1"],
    { stderr: "ignore" }).success).toBeTrue();

    await writeFile(join(bin, "docker"), `#!/usr/bin/env bash
set -euo pipefail
case "$1/$2" in
  image/inspect)
    ref="$3"
    if [[ "$ref" == sck-local/* ]]; then
      digest=sha256:${"$"}{ref##*:}
    elif [[ "$ref" == sha256:* ]]; then
      digest="$ref"
    else
      digest="$FIXTURE_NEW_SERVER"
      if [[ "$FIXTURE_FAULT" == digest ]]; then digest="sha256:invalid"; fi
    fi
    printf '%s/linux/amd64\\n' "$digest"
    ;;
  inspect/--format) jq -r --arg key "$4" '.[$key]' "$FIXTURE_STATE/image-ids.json";;
  tag/*|pull/*) ;;
  compose/--project-name)
    shift 7
    case "$1" in
      ps) printf '%s\\n' "$3";;
      up) jq -r '"up " + .server' "$FIXTURE_STATE/image-ids.json" >> "$FIXTURE_LOG";;
      stop|start) printf '%s\\n' "$1" >> "$FIXTURE_LOG";;
      config) ;;
      *) exit 3;;
    esac
    ;;
  *) exit 3;;
esac
`, { mode: 0o700 });
    await writeFile(join(bin, "rclone"), `#!/usr/bin/env bash
set -euo pipefail
case "$3" in
  copyto) cp "$4" "$FIXTURE_BUCKET"; printf 'upload\\n' >> "$FIXTURE_LOG";;
  cat)
    printf 'readback\\n' >> "$FIXTURE_LOG"
    if [[ "$FIXTURE_FAULT" == backup ]]; then printf 'corrupt'; else cat "$FIXTURE_BUCKET"; fi
    ;;
  *) exit 3;;
esac
`, { mode: 0o700 });
    await writeFile(join(bin, "curl"), `#!/usr/bin/env bash
set -euo pipefail
if [[ "${"$"}{@: -1}" == */health ]]; then
  if [[ $(jq -r .server "$FIXTURE_STATE/image-ids.json") == "$FIXTURE_NEW_SERVER" ]]; then exit 22; fi
  printf '{"status":"ok","surrealdb":"up"}\\n'
else
  cat "$FIXTURE_STATE/web/index.html"
fi
`, { mode: 0o700 });

    const script = ["set -euo pipefail", shellVars({
      state, upgrade_dir: upgradeDir, artifact_dir: artifacts, upgrade_id: id, tls_mode: "public", architecture: "amd64",
      binding: "fixture", order_id: "fixture", license_id: "license", app_domain: "app.example.test", signal_domain: "signal.example.test",
      oidc_issuer: "https://idp.example.test/t/customer", oidc_client: "client", oidc_audience: "audience", oidc_ca_digest: "",
      backup_destination: "customer:backups", migration, target_images: JSON.stringify(targetImages),
      source_server: oldImages.server!, source_surrealdb: oldImages.surrealdb!, web_digest: sha256(new Uint8Array(await Bun.file(tarPath).arrayBuffer())),
      window_end: String(Math.floor(Date.now() / 1000) + 1_200),
    }), `check_binding() { [[ "$1" == fixture ]]; }
within_window() { (( $(date +%s) < window_end )); }
dpkg() { printf 'amd64\\n'; }
stage_bundle_images() { stage_image server registry.example/server@digest "$FIXTURE_NEW_SERVER" ""; }
write_target_release() { printf '%s' "$target_images" > "$state/image-ids.json"; printf 'upgraded public license' > "$state/config/license.json"; }
`, await hostScript("stack-common.sh"),
    // 探测真实健康判断和实际镜像/静态资源核对，用一次探测替代计时重试。
    'wait_healthy() { healthy && compose_images_match && https "https://$app_domain/" | cmp -s "$state/web/index.html" -; }',
    await hostScript("upgrade-stack.sh")].join("\n");
    const child = Bun.spawn(["bash", "--noprofile", "--norc", "-s"], {
      env: {
        PATH: bin + ":" + process.env.PATH, FIXTURE_STATE: state, FIXTURE_LOG: log, FIXTURE_BUCKET: join(root, "object.cms"),
        FIXTURE_FAULT: fault, FIXTURE_NEW_SERVER: newServer,
      },
      stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0 || !stdout.startsWith("SCK_UPGRADE_V1 ")) throw new Error(`升级脚本返回 ${code}\n${stderr}`);
    return {
      outcome: upgradeOutcome.parse(JSON.parse(stdout.trim().slice("SCK_UPGRADE_V1 ".length))),
      events: (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
      web: await readFile(join(state, "web", "index.html"), "utf8"),
      license: await readFile(join(state, "config", "license.json"), "utf8"),
      migrationPending: await Bun.file(join(state, "upgrade-active")).exists(),
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const linuxTest = test.skipIf(process.platform !== "linux");

linuxTest("主机镜像配置摘要不符，在备份和切换前拒绝", async () => {
  const result = await hostScenario("none", "digest");
  expect(result.outcome).toMatchObject({ status: "refused", reason: "image_mismatch" });
  expect(result.events).toEqual([]);
  expect(result.license).toBe("old public license");
});

linuxTest("备份桶读回校验失败时恢复原服务，拒绝切换镜像", async () => {
  const result = await hostScenario("none", "backup");
  expect(result.outcome).toMatchObject({ status: "refused", reason: "backup_unavailable" });
  expect(result.outcome.backup).toBeUndefined();
  expect(result.events).toEqual(["stop", "upload", "readback", "start"]);
  expect(result.web).toBe("existing website");
});

linuxTest("无迁移版本健康检查失败后自动切回原镜像、许可和 Web", async () => {
  const result = await hostScenario("none", "health");
  expect(result.outcome).toMatchObject({ status: "rolled_back", reason: "health_failed", previousImages: oldImages });
  expect(result.outcome.backup?.object).toBe(`sck-upgrade-${id}.tar.cms`);
  expect(result.events).toEqual(["stop", "upload", "readback", "up " + newServer, "stop", "up " + oldImages.server]);
  expect(result.web).toBe("existing website");
  expect(result.license).toBe("old public license");
  expect(result.migrationPending).toBeFalse();
});

linuxTest.each(["schema", "data-format"] as const)("迁移 %s 健康检查失败后保留匹配快照，停在人工确认", async (migration) => {
  const result = await hostScenario(migration, "health");
  expect(result.outcome).toMatchObject({ status: "manual_confirmation", reason: "health_failed", previousImages: oldImages });
  expect(result.outcome.backup?.object).toBe(`sck-upgrade-${id}.tar.cms`);
  expect(result.events).toEqual(["stop", "upload", "readback", "up " + newServer]);
  expect(result.migrationPending).toBeTrue();
});
