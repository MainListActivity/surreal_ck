import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pullUpgradeInputs } from "../acceptance/pull-upgrade-inputs";
import { imageNames, sha256 } from "./bundle";
import { hostScript } from "./host-ssh";
import { applyPulledUpgrade } from "./pull-upgrade";
import { deploymentBinding, selfHostCaddyfile, shellVars } from "./render";
import { privateWebRuntimeVariables } from "./web-runtime-config";
import { WEB_RUNTIME_CONFIG_PLACEHOLDER } from "@surreal-ck/shared/web-runtime-config";
import { upgradeOutcome, type UpgradeOutcome } from "@surreal-ck/shared/delivery-upgrade";

const id = "00000000-0000-4000-8000-000000000001";
const oldImages = Object.fromEntries(imageNames.map(name => [name, sha256(name)]));
const newServer = sha256("new server image");
const targetImages = { ...oldImages, server: newServer };

async function hostScenario(migration: "none" | "schema" | "data-format", fault: "health" | "backup" | "digest" | "none", pull = false, podman = false, webMode?: "neutral" | "custom-caddy" | "legacy-after-neutral" | "legacy-after-neutral-canonical" | "neutral-after-neutral", tlsFixture?: "missing" | "wrong-domain" | "expired" | "not-yet-valid" | "wrong-key" | "valid", turnstile = false) {
  const root = await mkdtemp("/tmp/sck-upgrade-stack-");
  const bin = join(root, "bin");
  const log = join(root, "fixture-actions");
  try {
    await mkdir(join(root, "web-new"), { recursive: true });
    const webRelease = { version: 2 as const, appDomain: "app.example.test", signalDomain: "signal.example.test",
      oidc: { issuer: "https://idp.example.test/t/customer", clientId: "client", audience: "audience" } };
    const certificateDir = join(root, "customer-tls");
    const turnstileDir = join(root, "customer-turnstile");
    const turnstileSecret = "private-snapshot-fixture".repeat(2);
    if (turnstile) {
      await mkdir(turnstileDir, { mode: 0o700 });
      await writeFile(join(turnstileDir, "sitekey"), "private-sitekey-fixture", { mode: 0o600 });
      await writeFile(join(turnstileDir, "secret"), turnstileSecret, { mode: 0o600 });
    }
    if (tlsFixture) {
      await mkdir(certificateDir, { mode: 0o700 });
      if (tlsFixture !== "missing") {
        const domains = tlsFixture === "wrong-domain" ? "DNS:wrong.example.test" : "DNS:app.example.test,DNS:signal.example.test";
        const generation = "generation.Fixture12345";
        await mkdir(join(certificateDir, generation), { mode: 0o700 });
        await symlink(generation, join(certificateDir, "current"));
        const cert = join(certificateDir, "current", "fullchain.pem");
        const key = join(certificateDir, "current", "privkey.pem");
        const options: string[] = ["-out", cert, "-subj", "/CN=fixture", "-addext", `subjectAltName=${domains}`];
        const quiet = { stderr: "ignore" as const };
        if (tlsFixture === "expired" || tlsFixture === "not-yet-valid") {
          const csr = join(root, "expired.csr");
          expect(Bun.spawnSync(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
            "-out", csr, "-subj", "/CN=fixture", "-addext", `subjectAltName=${domains}`], quiet).success).toBeTrue();
          const ca = join(root, "issuer.pem");
          const opensslConfig = join(root, "openssl.cnf");
          await writeFile(join(root, "index.txt"), "");
          await writeFile(join(root, "serial"), "01\n");
          await writeFile(opensslConfig, `[ca]
default_ca=fixture
[fixture]
database=${join(root, "index.txt")}
serial=${join(root, "serial")}
new_certs_dir=${root}
certificate=${ca}
private_key=${key}
default_md=sha256
policy=fixture_policy
copy_extensions=copy
[fixture_policy]
commonName=supplied
`);
          expect(Bun.spawnSync(["openssl", "req", "-x509", "-new", "-key", key,
            "-out", ca, "-subj", "/CN=fixture", "-days", "1"], quiet).success).toBeTrue();
          expect(Bun.spawnSync(["openssl", "ca", "-selfsign", "-config", opensslConfig,
            "-batch", "-notext", "-in", csr, "-out", cert, "-startdate",
            tlsFixture === "expired" ? "20000101000000Z" : "20990101000000Z", "-enddate",
            tlsFixture === "expired" ? "20000102000000Z" : "20990102000000Z"], quiet).success).toBeTrue();
          // The generated fixture, not just its name, must actually be expired.
          if (tlsFixture === "expired") {
            expect(Bun.spawnSync(["openssl", "x509", "-in", cert, "-checkend", "0", "-noout"], quiet).success).toBeFalse();
          }
        } else {
          expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", key, ...options, "-days", "1"], quiet).success).toBeTrue();
        }
        if (tlsFixture === "wrong-key") {
          expect(Bun.spawnSync(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", key], quiet).success).toBeTrue();
        }
      }
    }
    const targetCaddy = selfHostCaddyfile(webRelease, tlsFixture ? "provided" : "public");
    const legacyAfterNeutral = webMode === "legacy-after-neutral" || webMode === "legacy-after-neutral-canonical";
    const neutralTarget = webMode !== undefined && !legacyAfterNeutral;
    const oldCaddy = webMode === "legacy-after-neutral-canonical" || webMode === "neutral-after-neutral" ? targetCaddy : webMode === "neutral"
      ? selfHostCaddyfile({ ...webRelease, version: 1 }, "public")
      : tlsFixture ? selfHostCaddyfile({ ...webRelease, version: 1 }, "provided") : "fixture caddy config";
    const link = '<a data-sck-provider-link="status" href="https://status.maplayer.top/">Status</a>';
    await writeFile(join(root, "web-new", "index.html"), neutralTarget ? WEB_RUNTIME_CONFIG_PLACEHOLDER + link : "upgraded website");
    if (neutralTarget) {
      await mkdir(join(root, "web-new", "auth"));
      await writeFile(join(root, "web-new", "claims-start.html"), WEB_RUNTIME_CONFIG_PLACEHOLDER + link);
      await writeFile(join(root, "web-new", "auth", "embed.html"), WEB_RUNTIME_CONFIG_PLACEHOLDER);
    }
    const tarPath = join(root, "web.tar.gz");
    expect(Bun.spawnSync(["tar", "-C", join(root, "web-new"), "-czf", tarPath, "."]).success).toBeTrue();
    const web = new Uint8Array(await Bun.file(tarPath).arrayBuffer());
    const agent = pull ? await pullUpgradeInputs(root, { migration, web }) : undefined;
    const state = agent?.stateDir ?? join(root, "state");
    const upgradeId = agent?.lease.offer.id ?? id;
    const upgradeDir = join(state, "upgrades", upgradeId);
    const artifacts = join(upgradeDir, "artifacts");
    const sourceImages = agent ? Object.fromEntries(imageNames.map(name => [name, agent.target.metadata.from.server])) : oldImages;
    const targets = agent ? Object.fromEntries(imageNames.map(name => [name, agent.target.release.images[name].configDigest])) : targetImages;
    const registryImages = agent ? Object.fromEntries(imageNames.map(name => {
      const { mirror, repository, manifestDigest, configDigest } = agent.target.release.images[name];
      return [`${mirror ?? repository}@${manifestDigest}`, configDigest];
    })) : { "registry.example/server@digest": newServer };
    const releaseOrder = agent?.lease.orderId ?? "fixture";
    await Promise.all([bin, artifacts, ...["rocksdb", "config", "evidence", "web"].map(name => join(state, name))]
      .map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    const files = {
      "order": releaseOrder, "Caddyfile": oldCaddy, "livekit.yaml": "fixture livekit config", "turnserver.conf": "fixture turn config",
      "compose.json": JSON.stringify({ services: Object.fromEntries(imageNames.map(name => [name, { image: sourceImages[name], volumes: [
        ...(tlsFixture && name === "caddy" ? [certificateDir + ":/etc/sck/customer-tls:ro"] : []),
        ...(turnstile && name === "server" ? [turnstileDir + ":/etc/sck/claims-turnstile:ro"] : []),
      ] }])) }),
      "image-ids.json": JSON.stringify(sourceImages), "web/index.html": "existing website",
      ...(webMode === "legacy-after-neutral" || webMode === "neutral-after-neutral" ? {"web-runtime-format": "2\n"} : {}),
      ...(agent ? {
        "installed": "", "release-sequence": "2\n",
        "binding": deploymentBinding({ orderId: releaseOrder, release: agent.target.release, plan: agent.license }),
      } : { "config/license.json": "old public license", "config/license-key.pem": "verification key" }),
      ...(podman ? { "container-runtime": "podman\n" } : {}),
      "rocksdb/CURRENT": "MANIFEST-000001\n", "rocksdb/MANIFEST-000001": "fixture database data",
      "backup-rclone.conf": "", "backup.sh": "copyto file 'customer:backups'\"/sck-$stamp.tar.cms\"",
      "server.env": [
        "SELF_HOST_LICENSE_ID=" + (agent?.license.licenseId ?? "license"),
        "OIDC_ISSUER=" + (agent?.target.release.oidc.issuer ?? "https://idp.example.test/t/customer"),
        "OIDC_CLIENT_ID=" + (agent?.target.release.oidc.clientId ?? "client"),
        "OIDC_AUDIENCE=" + (agent?.target.release.oidc.audience ?? "audience"),
        "MEETING_SFU_APP_ORIGIN=https://app.example.test", "MEETING_SFU_SIGNAL_URL=https://signal.example.test",
        ...(turnstile ? ["SELF_HOST_CLAIMS_TURNSTILE=on", "SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME=app.example.test"] : []),
      ].join("\n"),
    };
    await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(state, name), text)));
    if (webMode === "neutral-after-neutral") {
      await mkdir(join(state, "web", "auth"));
      await writeFile(join(state, "web", "claims-start.html"), "existing claim entry");
      await writeFile(join(state, "web", "auth", "embed.html"), "existing embed entry");
    }
    if (!agent) await writeFile(join(artifacts, "web.tar.gz"), web);
    expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", join(root, "fixture-key"), "-out", join(state, "backup-recipient.pem"), "-subj", "/CN=fixture", "-days", "1"],
    { stderr: "ignore" }).success).toBeTrue();

    await writeFile(join(bin, "docker"), `#!/usr/bin/env bash
set -euo pipefail
case "$1/$2" in
  image/inspect)
    ref="$3"
    if [[ "$ref" == sck-local/* || "$ref" == localhost/sck-local/* ]]; then
      digest=sha256:${"$"}{ref##*:}
    elif [[ "$ref" == sha256:* ]]; then
      digest="$ref"
    elif [[ "$ref" =~ ^[a-f0-9]{64}$ ]]; then
      digest="$ref"
    else
      digest=$(jq -er --arg key "$ref" '.[$key]' <<< "$FIXTURE_REGISTRY_IMAGES")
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
    if (podman) {
      await writeFile(join(bin, "podman"), '#!/bin/bash\n[[ "$1/$2" == "--url/unix:///run/podman/podman.sock" ]] || exit 33\nshift 2\nexec docker "$@"\n', { mode: 0o700 });
      await writeFile(join(bin, "docker-compose"), '#!/bin/bash\n[[ "$DOCKER_HOST" == "unix:///run/podman/podman.sock" ]] || exit 33\nexec docker compose "$@"\n', { mode: 0o700 });
    }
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
  if [[ "$FIXTURE_FAULT" == health && $(jq -r .server "$FIXTURE_STATE/image-ids.json") == "$FIXTURE_NEW_SERVER" ]]; then exit 22; fi
  printf '{"status":"ok","surrealdb":"up"}\\n'
elif [[ "${"$"}{@: -1}" == */claims/check/check ]]; then
  cat "$FIXTURE_STATE/web/claims-start.html"
elif [[ "${"$"}{@: -1}" == */auth/embed ]]; then
  cat "$FIXTURE_STATE/web/auth/embed.html"
else
  cat "$FIXTURE_STATE/web/index.html"
fi
`, { mode: 0o700 });
    await writeFile(join(bin, "uname"), "#!/usr/bin/env sh\nprintf 'x86_64\\n'\n", { mode: 0o700 });

    if (fault === "none") {
      // Emulate isolated admin readback only when the host exposes its challenge.
      await writeFile(join(bin, "sleep"), `#!/usr/bin/env bash
set -euo pipefail
probe="$FIXTURE_STATE/upgrade-probe"
if [[ -s "$probe/challenge.json" ]]; then jq -r .id "$probe/challenge.json" > "$probe/verified"; else /bin/sleep "$@"; fi
`, { mode: 0o700 });
    }
    const stack = await hostScript("upgrade-stack.sh");
    // 保留真实探测，在故障夹具中用单次探测替代计时重试。
    const fastProbe = [
      'wait_healthy() {',
      '  healthy && compose_images_match && https "https://$app_domain/" | cmp -s "$state/web/index.html" - || return 1',
      '  if [[ "${web_release_format:-1}" == 2 ]]; then',
      '    https "https://$app_domain/claims/check/check" | cmp -s "$state/web/claims-start.html" - &&',
      '      https "https://$app_domain/auth/embed" | cmp -s "$state/web/auth/embed.html" - || return 1',
      '  fi',
      '}',
    ].join("\n");
    let tlsSecretPresentInOutput = false;
    let turnstileSecretPresentInOutput = false;
    const run = async (script: string) => {
      const child = Bun.spawn(["bash", "--noprofile", "--norc", "-s"], {
        env: {
          PATH: bin + ":" + process.env.PATH, FIXTURE_STATE: state, FIXTURE_LOG: log, FIXTURE_BUCKET: join(root, "object.cms"),
          FIXTURE_FAULT: fault, FIXTURE_NEW_SERVER: targets.server, FIXTURE_REGISTRY_IMAGES: JSON.stringify(registryImages),
        },
        stdin: new TextEncoder().encode(script), stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (tlsFixture) tlsSecretPresentInOutput = /BEGIN (?:ENCRYPTED |RSA |EC )?PRIVATE KEY/u.test(stdout + stderr);
      if (turnstile) turnstileSecretPresentInOutput = (stdout + stderr).includes(turnstileSecret);
      if (code !== 0 || !stdout.startsWith("SCK_UPGRADE_V1 ")) throw new Error(`升级脚本返回 ${code}\n${stderr}`);
      return upgradeOutcome.parse(JSON.parse(stdout.trim().slice("SCK_UPGRADE_V1 ".length)));
    };
    let outcome: UpgradeOutcome | undefined;
    if (agent) {
      let shellError: unknown;
      outcome = await applyPulledUpgrade({ ...agent, baselineSequence: 1, backupDestination: "customer:backups", tls: "public",
        control: { claim: async () => agent.lease, renew: async () => true, finish: async () => true },
        runStack: script => run(script
          .replace("state=/var/lib/surreal-ck-byoc", shellVars({ state }))
          .replace('$EUID" == 0 && ', '$EUID" -ge 0 && ')
          .replace("/usr/libexec/docker/cli-plugins/docker-compose", join(bin, "docker-compose"))
          .replace(stack, fastProbe + "\n" + stack))
          .catch((error: unknown) => { shellError = error; throw error; }),
      });
      if (shellError) throw shellError;
    } else outcome = await run(["set -euo pipefail", shellVars({
      state, upgrade_dir: upgradeDir, artifact_dir: artifacts, upgrade_id: id, tls_mode: tlsFixture ? "provided" : "public", tls_provided_dir: certificateDir, architecture: "amd64",
      binding: "fixture", order_id: "fixture", license_id: "license", app_domain: "app.example.test", signal_domain: "signal.example.test",
      oidc_issuer: "https://idp.example.test/t/customer", oidc_client: "client", oidc_audience: "audience", oidc_ca_digest: "",
      backup_destination: "customer:backups", migration, target_images: JSON.stringify(targetImages),
      source_server: oldImages.server!, source_surrealdb: oldImages.surrealdb!, web_digest: sha256(web),
      window_end: String(Math.floor(Date.now() / 1000) + 1_200),
      ...(webMode ? { ...privateWebRuntimeVariables({ ...webRelease, version: neutralTarget ? 2 : 1 }),
        web_caddy_legacy_digest: sha256(selfHostCaddyfile({ ...webRelease, version: 1 }, "public")),
        web_caddy_target_digest: sha256(targetCaddy), web_caddy_target: Buffer.from(targetCaddy).toString("base64"),
      } : {}),
    }), `check_binding() { [[ "$1" == fixture ]]; }
within_window() { (( $(date +%s) < window_end )); }
stage_bundle_images() { stage_image server registry.example/server@digest "$FIXTURE_NEW_SERVER" ""; }
write_target_release() { printf '%s' "$target_images" > "$state/image-ids.json"; printf 'upgraded public license' > "$state/config/license.json"; }
`, await hostScript("platform.sh"), await hostScript("container-runtime.sh"), await hostScript("customer-tls.sh"), await hostScript("stack-common.sh"),
    fastProbe, stack].join("\n"));
    if (!outcome) throw new Error("缺少升级回执");
    let tlsSecretPresentInBackup: boolean | undefined;
    let turnstileSecretPresentInBackup: boolean | undefined;
    if (tlsFixture === "valid" || turnstile) {
      const decoded = Bun.spawnSync(["openssl", "cms", "-decrypt", "-binary", "-inform", "DER",
        "-in", join(root, "object.cms"), "-recip", join(state, "backup-recipient.pem"), "-inkey", join(root, "fixture-key")]);
      expect(decoded.success).toBeTrue();
      const archive = new TextDecoder().decode(decoded.stdout);
      const listing = Bun.spawnSync(["tar", "-tf", "-"], { stdin: decoded.stdout });
      expect(listing.success).toBeTrue();
      const entries = new TextDecoder().decode(listing.stdout);
      if (tlsFixture === "valid") {
        const key = await readFile(join(certificateDir, "current", "privkey.pem"), "utf8");
        tlsSecretPresentInBackup = archive.includes(key) || /(?:customer-tls|fullchain\.pem|privkey\.pem)/u.test(entries);
      }
      if (turnstile) {
        turnstileSecretPresentInBackup = archive.includes(turnstileSecret)
          || /(?:^|\/)(?:customer-turnstile|sitekey|secret)(?:$|\/)/mu.test(entries);
      }
    }
    return {
      outcome, upgradeId, sourceImages, targets, tlsSecretPresentInOutput, tlsSecretPresentInBackup,
      turnstileSecretPresentInOutput, turnstileSecretPresentInBackup,
      composition: await readFile(join(state, "compose.json"), "utf8"),
      installedSequence: await readFile(join(state, "release-sequence"), "utf8").catch(() => undefined),
      events: (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
      web: await readFile(join(state, "web", "index.html"), "utf8"),
      rejectedWeb: await readFile(join(upgradeDir, "rejected-web", "auth", "embed.html"), "utf8").catch(() => undefined),
      caddyUnchanged: (await readFile(join(state, "Caddyfile"), "utf8")) === oldCaddy,
      activeFormat: await readFile(join(state, "web-runtime-format"), "utf8").catch(() => undefined),
      artifactRemoved: !await Bun.file(join(artifacts, "web.tar.gz")).exists(),
      extractedIndex: await Bun.file(join(upgradeDir, "target-web", "index.html")).exists(),
      archiveUnchanged: webMode && outcome.status !== "upgraded" ? sha256(await readFile(join(artifacts, "web.tar.gz"))) === sha256(web) : undefined,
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

linuxTest.each(["none", "schema"] as const)("拉取式代理用共享主机脚本执行 %s 版本的备份回读及故障恢复", async migration => {
  const result = await hostScenario(migration, "health", true);
  const automatic = migration === "none";
  expect(result.outcome).toMatchObject({ status: automatic ? "rolled_back" : "manual_confirmation",
    reason: "health_failed", previousImages: result.sourceImages });
  expect(result.outcome?.backup?.object).toBe(`sck-upgrade-${result.upgradeId}.tar.cms`);
  expect(result.events).toEqual(["stop", "upload", "readback", "up " + result.targets.server,
    ...(automatic ? ["stop", "up " + result.sourceImages.server] : [])]);
  expect(result.installedSequence).toBe("2\n");
  expect(result.migrationPending).toBe(!automatic);
});

linuxTest("Podman 主机的拉取升级保留 SELinux 验收探针标签和镜像前缀，迁移失败后等待恢复", async () => {
  const result = await hostScenario("schema", "health", true, true);
  expect(result.outcome).toMatchObject({ status: "manual_confirmation", reason: "health_failed" });
  expect(result.outcome.backup?.object).toBe(`sck-upgrade-${result.upgradeId}.tar.cms`);
  expect(result.composition).toContain("./upgrade-probe:/upgrade-probe:Z");
  expect(result.composition).toContain("localhost/sck-local/server:");
});


linuxTest("私有 v2 激活后故障：确实渲染了三入口，回滚恢复原 Web 和 Caddy 配置", async () => {
  const result = await hostScenario("none", "health", false, false, "neutral");
  expect(result.outcome).toMatchObject({ status: "rolled_back", reason: "health_failed" });
  expect(result.rejectedWeb).toContain('"mode":"self-hosted"');
  expect(result.rejectedWeb).toContain("wss://app.example.test/rpc");
  expect(result.web).toBe("existing website");
  expect(result.caddyUnchanged).toBeTrue();
  expect(result.archiveUnchanged).toBeTrue();
});

linuxTest("升级发现客户自改 Caddy 配置：不关旧服务、不替换配置或 Web", async () => {
  const result = await hostScenario("none", "health", false, false, "custom-caddy");
  expect(result.outcome).toMatchObject({ status: "refused", reason: "release_invalid" });
  expect(result.events).toEqual([]);
  expect(result.web).toBe("existing website");
  expect(result.caddyUnchanged).toBeTrue();
  expect(result.archiveUnchanged).toBeTrue();
});

linuxTest.each(["legacy-after-neutral", "legacy-after-neutral-canonical"] as const)(
  "私有 v2 已激活时拒绝旧 v1 包（%s），且不解包、不备份、不停服务",
  async mode => {
    const result = await hostScenario("none", "health", false, false, mode);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "release_invalid" });
    expect(result.events).toEqual([]);
    expect(result.web).toBe("existing website");
    expect(result.caddyUnchanged).toBeTrue();
    expect(result.archiveUnchanged).toBeTrue();
    expect(result.extractedIndex).toBeFalse();
    expect(result.license).toBe("old public license");
    expect(result.migrationPending).toBeFalse();
  },
);

linuxTest("旧格式可正常更新旧格式，切至私有新格式后才登记启用记录", async () => {
  const legacy = await hostScenario("none", "none");
  expect(legacy.outcome).toMatchObject({ status: "upgraded" });
  expect(legacy.activeFormat).toBeUndefined();
  expect(legacy.web).toBe("upgraded website");
  const neutral = await hostScenario("none", "none", false, false, "neutral");
  expect(neutral.outcome).toMatchObject({ status: "upgraded" });
  expect(neutral.activeFormat).toBe("2\n");
  expect(neutral.artifactRemoved).toBeTrue();
  expect(neutral.web).toContain('"mode":"self-hosted"');
});

linuxTest("已激活的私有 v2 更新失败后恢复原来的私有格式和 Caddy 配置", async () => {
  const result = await hostScenario("none", "health", false, false, "neutral-after-neutral");
  expect(result.outcome).toMatchObject({ status: "rolled_back", reason: "health_failed" });
  expect(result.activeFormat).toBe("2\n");
  expect(result.caddyUnchanged).toBeTrue();
  expect(result.web).toBe("existing website");
});

linuxTest("旧版升级私有 v2 时备份失败，应依据旧格式重新检查原服务", async () => {
  const result = await hostScenario("none", "backup", false, false, "neutral");
  expect(result.outcome).toMatchObject({ status: "refused", reason: "backup_unavailable" });
  expect(result.events).toEqual(["stop", "upload", "readback", "start"]);
  expect(result.activeFormat).toBeUndefined();
  expect(result.caddyUnchanged).toBeTrue();
});

linuxTest.each(["missing", "wrong-domain", "expired", "not-yet-valid", "wrong-key"] as const)(
  "自备证书无效（%s）时拒绝升级，旧服务不停止，也不归档",
  async fault => {
    const result = await hostScenario("none", "none", false, false, undefined, fault);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "source_mismatch" });
    expect(result.events).toEqual([]);
    expect(result.web).toBe("existing website");
    expect(result.caddyUnchanged).toBeTrue();
    expect(result.migrationPending).toBeFalse();
  },
);


linuxTest("有效自备证书保留只读挂载，升级日志和真实解包快照不含私钥", async () => {
  const r = await hostScenario("none", "none", false, false, undefined, "valid");
  expect(r.outcome).toMatchObject({ status: "upgraded" });
  expect(r.composition).toContain(":/etc/sck/customer-tls:ro");
  expect(r.tlsSecretPresentInOutput).toBeFalse();
  expect(r.tlsSecretPresentInBackup).toBeFalse();
});


linuxTest("自备证书缺失时首次安装在拉镜像、解包或服务启动前拒绝", async () => {
  const root = await mkdtemp("/tmp/sck-install-tls-");
  try {
    const actions = join(root, "actions");
    const script = [
      "set -euo pipefail",
      shellVars({ state: root, tls_mode: "provided", tls_provided_dir: join(root, "customer-tls"),
        container_runtime: "docker", expected_runtime: "docker", architecture: "amd64", binding: "fixture",
        app_domain: "app.example.test", signal_domain: "signal.example.test", fixture_actions: actions }),
      await hostScript("customer-tls.sh"), await hostScript("stack-common.sh"),
      'check_binding() { [[ "$1" == fixture ]]; }',
      'host_architecture() { echo amd64; }',
      'stage_bundle_images() { echo pulled >> "$fixture_actions"; }',
      'compose_up() { echo started >> "$fixture_actions"; }',
      await hostScript("install-stack.sh"),
    ].join("\n");
    const result = Bun.spawnSync(["bash", "--noprofile", "--norc", "-s"], { stdin: new TextEncoder().encode(script) });
    expect(result.exitCode).toBe(1);
    expect(new TextDecoder().decode(result.stderr).trim()).toBe("SCK_TLS_PREFLIGHT invalid_customer_certificate");
    expect(await Bun.file(actions).exists()).toBeFalse();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

linuxTest("私有申报验证器升级保留只读挂载，模拟客户密钥不进入日志或实际解包快照", async () => {
  const r = await hostScenario("none", "none", false, false, "neutral-after-neutral", undefined, true);
  expect(r.outcome).toMatchObject({ status: "upgraded" });
  expect(r.composition).toContain(":/etc/sck/claims-turnstile:ro");
  expect(r.turnstileSecretPresentInOutput).toBeFalse();
  expect(r.turnstileSecretPresentInBackup).toBeFalse();
  expect(r.web).not.toContain("private-sitekey-fixture");
});
