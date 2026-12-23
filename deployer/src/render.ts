import { PRIVATE_CLAIMS_TURNSTILE_DIR } from "@surreal-ck/shared/public-entry";
import type { SelfHostPlan, SelfHostRelease } from "./bundle";
import { imageNames, sha256, type ImageName } from "./bundle";
import type { IdentityHandoff } from "./identity";
import { assertInstallationLicense } from "./installation-identity";
import { mediaPorts } from "./media-ports";
import { privateWebRuntimeVariables } from "./web-runtime-config";
import type { ContainerRuntime } from "./preflight";
import { quoteShell } from "./ssh";

export const stateDir = "/var/lib/surreal-ck-byoc";
const sfuKeyName = "sck-byoc-sfu";
const customerTurnstileHostDir = "/etc/surreal-ck-byoc/turnstile";

export type Deployment = Readonly<{
  orderId: string;
  plan: SelfHostPlan;
  release: SelfHostRelease;
  license: string;
  backup: { rcloneConfig: string; recipientPem: string };
  identity: IdentityHandoff;
}>;

export function deploymentBinding(d: Omit<Pick<Deployment, "orderId" | "plan" | "release">, "plan"> & { plan: Pick<SelfHostPlan, "licenseId"> }): string {
  const id = d.release.installationId;
  if (id !== undefined) {
    assertInstallationLicense(d.plan.licenseId, id);
    return sha256(JSON.stringify(["installation-id-v1", id, d.plan.licenseId])).slice(7);
  }
  return sha256(JSON.stringify([d.orderId, d.plan.licenseId, d.release.appDomain, d.release.oidc.issuer])).slice(7);
}

export function localTag(name: string, configDigest: string): string {
  return `sck-local/${name}:${configDigest.slice(7)}`;
}

export function shellVars(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => `${key}=${quoteShell(value)}`).join("\n");
}

export function hostPrelude(d: Pick<Deployment, "orderId" | "plan" | "release" | "identity">, runtime: ContainerRuntime): string {
  return shellVars({
    order_id: d.orderId,
    binding: deploymentBinding(d),
    region: d.plan.region,
    expected_runtime: runtime,
    expected_arch: d.release.architecture,
    generate_hook_secret: d.identity.hookSecret ? "0" : "1",
    ...(d.release.installationId !== undefined ? {
      expected_install_app_origin: "https://" + d.release.appDomain,
      expected_install_signal_origin: "https://" + d.release.signalDomain,
      expected_install_oidc_issuer: d.release.oidc.issuer,
      expected_install_oidc_client: d.release.oidc.clientId,
      expected_install_oidc_audience: d.release.oidc.audience,
    } : {}),
    ...(d.plan.claimsPortalTurnstile && { claims_turnstile_dir: customerTurnstileHostDir }),
  });
}

function serverEnv(d: Deployment): string {
  const { release, plan } = d;
  const issuer = release.oidc.issuer;
  const env: Record<string, string> = {
    DEPLOYMENT_MODE: "self-host",
    NODE_ENV: "production",
    SELF_HOST_LICENSE_ID: plan.licenseId,
    SELF_HOST_CONFIG_DIR: "/config",
    SURREAL_URL: "ws://surrealdb:8000/rpc",
    SURREAL_NS: "main",
    SURREAL_ROOT_USER: "root",
    OIDC_ISSUER: issuer,
    OIDC_JWKS_URL: `${issuer}/jwks.json`,
    OIDC_AUDIENCE: release.oidc.audience,
    OIDC_CLIENT_ID: release.oidc.clientId,
    OIDC_TOKEN_ENDPOINT: `${issuer}/token`,
    OIDC_INTROSPECTION_ENDPOINT: `${issuer}/introspect`,
    OIDC_TOKEN_AUTH_METHOD: "client_secret_basic",
    IDP_SCOPE_API_URL: `${issuer}/scope`,
    TURN_URLS: `turn:${release.signalDomain}:${mediaPorts.turn}?transport=udp,turn:${release.signalDomain}:${mediaPorts.turn}?transport=tcp`,
    STUN_URLS: `stun:${release.signalDomain}:${mediaPorts.turn}`,
    MEETING_GUEST_ORIGIN: `https://${release.appDomain}`,
    MEETING_GUEST_TRUST_PROXY: "0",
    MEETING_SFU_PRIVATE_URL: "http://livekit:7880",
    MEETING_SFU_SIGNAL_URL: `https://${release.signalDomain}`,
    MEETING_SFU_APP_ORIGIN: `https://${release.appDomain}`,
    MEETING_SFU_KEY: sfuKeyName,
    MEETING_ROSTER_ORIGIN: `https://${release.appDomain}`,
    MEETING_EVIDENCE_DIR: "/evidence",
    MASTRA_TELEMETRY_DISABLED: "1",
    INTERNAL_AI_ENDPOINT_PROBE_ENABLED: "0",
  };
  if (release.oidc.caPem) env.NODE_EXTRA_CA_CERTS = "/config/idp-ca.pem";
  if (plan.claimsPortalTurnstile) {
    env.SELF_HOST_CLAIMS_TURNSTILE = "on";
    env.SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME = release.appDomain;
  }
  return Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
}

// Customer-owned files are mounted from outside the state/backup and artifact trees.
export const customerTlsHostDir = "/etc/surreal-ck-byoc/tls";
const customerTlsContainerDir = "/etc/sck/customer-tls";

export function selfHostCaddyfile(
  { appDomain, signalDomain, version }: Pick<SelfHostRelease, "appDomain" | "signalDomain" | "version">,
  tlsMode: Deployment["plan"]["tls"],
): string {
  const tls = tlsMode === "internal" ? "\n  tls internal" : tlsMode === "provided"
    ? `\n  tls ${customerTlsContainerDir}/current/fullchain.pem ${customerTlsContainerDir}/current/privkey.pem`
    : "";
  const webRoutes = version === 2 ? `    route {
      @document not path /assets/*
      header @document Cache-Control "no-store"
      @claim path_regexp private_claim ^/claims/[^/]+/[^/]+/?$
      rewrite @claim /claims-start.html
      @embed path /auth/embed /auth/embed/
      rewrite @embed /auth/embed.html
      try_files {path} /index.html
      file_server
    }` : `    try_files {path} /index.html
    file_server`;
  return `{
  admin off
}

${appDomain} {${tls}
  log {
    output discard
  }
  encode zstd gzip
  @rpc path /rpc
  handle @rpc {
    reverse_proxy surrealdb:8000
  }
  handle /api/* {
    reverse_proxy server:8080
  }
  handle /health {
    reverse_proxy server:8080
  }
  handle {
    root * /srv/web
${webRoutes}
  }
}

${signalDomain} {${tls}
  log {
    output discard
  }
  @signal {
    method GET
    path /api/meeting/sfu/signal/rtc /api/meeting/sfu/signal/rtc/validate
  }
  handle @signal {
    reverse_proxy server:8080
  }
  respond 404
}
`;
}

function livekitYaml(d: Deployment): string {
  return `port: 7880
log_level: warn
rtc:
  tcp_port: ${mediaPorts.sfuTcp}
  port_range_start: ${mediaPorts.sfuUdpStart}
  port_range_end: ${mediaPorts.sfuUdpEnd}
  use_external_ip: false
  node_ip: ${d.plan.publicIPv4}
room:
  max_participants: 30
webhook:
  api_key: ${sfuKeyName}
  urls:
    - http://server:8080/internal/meeting/sfu/livekit-webhook
`;
}

function turnConfig(d: Deployment): string {
  return `listening-port=${mediaPorts.turn}
fingerprint
use-auth-secret
realm=${d.release.signalDomain}
min-port=${mediaPorts.relayStart}
max-port=${mediaPorts.relayEnd}
external-ip=${d.plan.publicIPv4}
no-cli
no-tls
no-dtls
no-multicast-peers
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
log-file=stdout
`;
}

// 引擎拒绝访问私有地址：经 hostAliases 指到内网的 IdP 须连同地址一起放行。
function idpNetTargets(d: Deployment): string[] {
  const issuer = new URL(d.release.oidc.issuer);
  const alias = d.plan.hostAliases[issuer.hostname];
  return alias ? [issuer.host, alias] : [issuer.host];
}

function compose(d: Deployment, runtime: ContainerRuntime): string {
  const extraHosts = Object.entries(d.plan.hostAliases).map(([name, ip]) => `${name}:${ip}`);
  const podman = runtime === "podman";
  const image = (name: typeof imageNames[number]) => ({
    image: (podman ? "localhost/" : "") + localTag(name, d.release.images[name].configDigest), pull_policy: "never",
  });
  const volume = (source: string, target: string, readonly = false) => source + ":" + target
    + (podman ? (readonly ? ":ro,Z" : ":Z") : (readonly ? ":ro" : ""));
  const common = { restart: "unless-stopped", ...(extraHosts.length ? { extra_hosts: extraHosts } : {}) };
  const logging = podman ? { driver: "k8s-file", options: { "max-size": "10m" } }
    : { driver: "local", options: { "max-size": "10m", "max-file": "3" } };
  return JSON.stringify({
    name: "sck-byoc",
    services: {
      surrealdb: {
        ...image("surrealdb"), ...common, logging,
        // JWT access 从 IdP 拉取 JWKS：引擎网络能力只放行 IdP 主机。
        command: ["start", "--no-banner", `--allow-net=${idpNetTargets(d).join(",")}`, "rocksdb:/data"],
        user: "0:0",
        env_file: ["./surrealdb.env"],
        // 引擎按 SSL_CERT_FILE 校验 JWKS 的 TLS：自签 IdP CA 并入系统根证书（宿主机合成）。
        ...(d.release.oidc.caPem ? { environment: { SSL_CERT_FILE: "/etc/sck/trust.pem" } } : {}),
        volumes: [volume("./rocksdb", "/data"), ...(d.release.oidc.caPem
          ? [volume(podman ? "./surrealdb-trust.pem" : "./config/surrealdb-trust.pem", "/etc/sck/trust.pem", true)] : [])],
        healthcheck: { test: ["CMD", "/surreal", "is-ready", "--endpoint", "http://127.0.0.1:8000"], interval: "3s", timeout: "3s", retries: 40, start_period: "5s" },
      },
      server: {
        ...image("server"), ...common, logging,
        env_file: ["./server.env", "./server-secrets.env"],
        volumes: [volume("./config", "/config", true), volume("./evidence", "/evidence"),
          ...(d.plan.claimsPortalTurnstile ? [volume(customerTurnstileHostDir, PRIVATE_CLAIMS_TURNSTILE_DIR, true)] : [])],
        depends_on: { surrealdb: { condition: "service_healthy" } },
      },
      caddy: {
        ...image("caddy"), ...common, logging,
        ports: ["80:80", "443:443", "443:443/udp"],
        volumes: [volume("./Caddyfile", "/etc/caddy/Caddyfile", true), volume("./web", "/srv/web", true), volume("./caddy-data", "/data"),
          ...(d.plan.tls === "provided" ? [volume(customerTlsHostDir, customerTlsContainerDir, true)] : [])],
        depends_on: ["server"],
      },
      livekit: {
        ...image("livekit"), ...common, logging,
        command: ["--config", "/etc/livekit.yaml"],
        env_file: ["./livekit.env"],
        ports: [`${mediaPorts.sfuTcp}:${mediaPorts.sfuTcp}`, `${mediaPorts.sfuUdpStart}-${mediaPorts.sfuUdpEnd}:${mediaPorts.sfuUdpStart}-${mediaPorts.sfuUdpEnd}/udp`],
        volumes: [volume("./livekit.yaml", "/etc/livekit.yaml", true)],
      },
      turn: {
        ...image("turn"), restart: "unless-stopped", logging,
        network_mode: "host",
        command: ["-c", "/etc/coturn/turnserver.conf"],
        volumes: [volume("./turnserver.conf", "/etc/coturn/turnserver.conf", true)],
      },
    },
  }, null, 2);
}

function backupUnits(d: Deployment, runtime: ContainerRuntime): Record<string, string> {
  const engineUnit = runtime === "podman" ? "podman.socket" : "docker.service";
  const script = `#!/usr/bin/env bash
set -euo pipefail
umask 077
state=${stateDir}
exec 8>"$state/backup.lock"
flock -n 8
source "$state/container-runtime.sh"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
work=$(mktemp -d "$state/backup.XXXXXX")
trap 'rm -rf -- "$work"; compose start surrealdb server >/dev/null 2>&1 || true' EXIT
# RocksDB 冷快照：停写后打包，保证可恢复一致性。
compose stop server surrealdb >/dev/null 2>&1
snapshot=(rocksdb config Caddyfile compose.json server.env livekit.yaml turnserver.conf image-ids.json evidence web container-runtime container-runtime.sh)
for file in release-sequence surrealdb-trust.pem; do
  if [[ -f "$state/$file" ]]; then snapshot+=("$file"); fi
done
tar -C "$state" -cf "$work/snapshot.tar" "\${snapshot[@]}"
compose start surrealdb server >/dev/null 2>&1
openssl cms -encrypt -binary -aes256 -in "$work/snapshot.tar" -out "$work/snapshot.tar.cms" -outform DER "$state/backup-recipient.pem"
rclone --config "$state/backup-rclone.conf" copyto "$work/snapshot.tar.cms" ${quoteShell(d.plan.backup.destination)}"/sck-$stamp.tar.cms" >/dev/null 2>&1
date -u +%Y-%m-%dT%H:%M:%SZ > "$state/backup-last-success.tmp"
mv -T "$state/backup-last-success.tmp" "$state/backup-last-success"
`;
  return {
    "backup.sh": script,
    "sck-byoc-backup.service": `[Unit]
Description=Surreal CK self-host encrypted backup
After=${engineUnit}
Requires=${engineUnit}

[Service]
Type=oneshot
ExecStart=/usr/bin/bash ${stateDir}/backup.sh
NoNewPrivileges=yes
PrivateTmp=yes
`,
    "sck-byoc-backup.timer": `[Unit]
Description=Daily Surreal CK self-host backup

[Timer]
OnCalendar=*-*-* ${String(d.plan.backup.hourUtc).padStart(2, "0")}:00:00 UTC
Persistent=true
RandomizedDelaySec=600

[Install]
WantedBy=timers.target
`,
  };
}

const b64 = (value: string) => Buffer.from(value).toString("base64");

export function stageBundleImages(release: SelfHostRelease, archives: readonly ImageName[]): string {
  const staging = imageNames.map(name => {
    const image = release.images[name];
    const archive = archives.includes(name) ? image.archiveDigest ?? "" : "";
    if (archives.includes(name) && !archive) throw new Error(`missing archive digest for ${name}`);
    return `  stage_image ${name} ${quoteShell(`${image.mirror ?? image.repository}@${image.manifestDigest}`)} ${image.configDigest} ${quoteShell(archive)} || return 1`;
  });
  return `stage_bundle_images() {\n${staging.join("\n")}\n}`;
}

/** 安装脚本前缀：变量、镜像装载清单和配置文件渲染。密钥只经 SSH stdin 传入。 */
export function installPrelude(d: Deployment, runtime: ContainerRuntime, runtimeScript: string): string {
  const { release } = d;
  const ids = Object.fromEntries(imageNames.map(name => [name, release.images[name].configDigest]));
  const files: Record<string, string> = {
    "compose.json": compose(d, runtime),
    "container-runtime.sh": runtimeScript,
    "Caddyfile": selfHostCaddyfile(release, d.plan.tls),
    "server.env": serverEnv(d),
    "livekit.yaml": livekitYaml(d),
    "turnserver.base.conf": turnConfig(d),
    "image-ids.json": JSON.stringify(ids),
    ...(release.pull ? { "release-sequence": String(release.pull.sequence) + "\n" } : {}),
    "config/license.json": d.license,
    "config/license-key.pem": release.licensePublicKey,
    "config/admin.json": JSON.stringify(d.identity.administrator),
    ...(release.oidc.caPem ? { "config/idp-ca.pem": release.oidc.caPem } : {}),
    "oidc-client-secret": d.identity.clientSecret,
    "backup-rclone.conf": d.backup.rcloneConfig,
    "backup-recipient.pem": d.backup.recipientPem,
    ...(d.identity.hookSecret ? { "hook-secret": d.identity.hookSecret } : {}),
    ...backupUnits(d, runtime),
  };
  const puts = Object.entries(files).map(([name, contents]) => `  put_file ${quoteShell(name)} ${quoteShell(b64(contents))}`);
  return `${shellVars({
    order_id: d.orderId,
    binding: deploymentBinding(d),
    region: d.plan.region,
    architecture: release.architecture,
    expected_runtime: runtime,
    firewall_ports: ["80/tcp", "443/tcp", "443/udp", mediaPorts.sfuTcp + "/tcp",
      mediaPorts.sfuUdpStart + "-" + mediaPorts.sfuUdpEnd + "/udp", mediaPorts.turn + "/tcp", mediaPorts.turn + "/udp",
      mediaPorts.relayStart + "-" + mediaPorts.relayEnd + "/udp"].join(" "),
    web_digest: release.webDigest,
    ...privateWebRuntimeVariables(release),
    tls_mode: d.plan.tls,
    tls_provided_dir: customerTlsHostDir,
    signal_domain: release.signalDomain,
    app_domain: release.appDomain,
    admin_subject: d.identity.administrator.subject,
  })}
${stageBundleImages(release, d.plan.archiveImages)}
render_bundle_files() {
${puts.join("\n")}
  render_secret_files
}
`;
}
