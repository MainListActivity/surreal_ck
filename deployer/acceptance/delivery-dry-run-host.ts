import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";
import { orderPublicKey } from "../src/agent";
import { atomicFile } from "../src/atomic-file";
import { imageNames, sha256 } from "../src/bundle";
import { output } from "../src/cloud/fixtures";
import { privateDirectory } from "../src/cloud/local";
import type { executeSsh } from "../src/ssh";

const issuer = "https://idp.example.test/t/dry-run";
const repository = "ghcr.io/mainlistactivity/surrealdb-native-quota";
const artifact = "dry-run web artifact";
const webDigest = sha256(artifact);

export async function writeHostInputs(root: string, orderId: string, licenseKey: string, web: string | Uint8Array = artifact,
  architecture: "amd64" | "arm64" = "amd64",
) {
  const dir = await privateDirectory(join(root, orderId));
  const bundle = await privateDirectory(join(dir, "bundle"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const configDigest = sha256("dry-run config");
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config: { digest: configDigest }, layers: [] }));
  const manifestDigest = sha256(manifest);
  const index = Buffer.from(JSON.stringify({
    manifests: [{ digest: manifestDigest, platform: { os: "linux", architecture } }],
  }));
  const indexDigest = sha256(index);
  const payload = Buffer.from(JSON.stringify({
    version: 1, architecture, appDomain: "app.example.test", signalDomain: "signal.example.test",
    oidc: { issuer, audience: "dry-run", clientId: "dry-run" }, licensePublicKey: licenseKey, webDigest: sha256(web),
    images: Object.fromEntries(imageNames.map(name => [name, {
      repository: name === "surrealdb" ? repository : "example.test/" + name,
      manifest: manifest.toString("base64url"), manifestDigest, configDigest,
    }])),
    surrealdb: {
      index: index.toString("base64url"),
      receipt: { stage: "production", candidate: { release: "dry-run", digest: indexDigest, reference: repository + "@" + indexDigest } },
    },
  }));
  await Promise.all([
    atomicFile(join(dir, "release-key.pem"), publicKey.export({ type: "spki", format: "pem" }).toString()),
    atomicFile(join(bundle, "release.json"), JSON.stringify({
      payload: payload.toString("base64url"), signature: sign(null, payload, privateKey).toString("base64url"),
    })),
    atomicFile(join(bundle, "web.tar.gz"), web),
    atomicFile(join(dir, "plan.json"), JSON.stringify({
      orderId, bundleDirectory: "bundle", tls: "internal",
      backup: { destination: "fixture:" + output.bucket.name, rcloneConfigFile: "rclone.conf", recipientFile: "recipient.pem" },
    })),
    atomicFile(join(dir, "rclone.conf"), "[fixture]\ntype = s3\n"),
    atomicFile(join(dir, "recipient.pem"), "-----BEGIN CERTIFICATE-----\n"),
    atomicFile(join(dir, "identity.json"), JSON.stringify({
      orderId, issuer, handoff: {
        clientSecret: "dry-run-client", hookSecret: "a".repeat(64), activationUrl: "https://idp.example.test/activate-account?token=fixture",
        administrator: { subject: "dry-run-admin", email: "admin@example.test", name: "Dry Run", slug: "dry-run" },
      },
    })),
  ]);
}

export function fakeSshHost(input: {
  orderId: string; orderDir: string; agentSocket: string; failInstall: boolean; sshOpen: () => boolean;
  pinWithoutConsole?: boolean;
  loseRevokeResponse?: boolean;
  architecture?: "amd64" | "arm64";
  rhel?: boolean;
}) {
  const key = orderPublicKey(generateKeyPairSync("ed25519").privateKey, input.orderId).split(" ").slice(0, 2).join(" ");
  let authorizedKey: string | undefined;
  let artifactReceived = false;
  let licenseInstalled = false;
  const execute: typeof executeSsh = async (args, stdin, _timeout, signal) => {
    signal?.throwIfAborted();
    if (!input.sshOpen()
      || !args.includes('IdentityAgent="' + input.agentSocket + '"')
      || !args.includes("StrictHostKeyChecking=yes")
      || args[args.indexOf("--") + 1] !== output.public_ip
      || await Bun.file(join(input.orderDir, "known_hosts")).text() !== output.public_ip + " " + key + "\n") {
      return { result: "ssh-failed" };
    }
    if (!authorizedKey) return { result: "auth-rejected" };
    if ((await Bun.file(join(input.orderDir, "id_ed25519.pub")).text()).trim() !== authorizedKey) return { result: "ssh-failed" };
    if (args.at(-4) === "'check'" || args.at(-4) === "'receive'") {
      if (args.at(-2) !== "'web.tar.gz'" || args.at(-1) !== "'" + webDigest + "'") return { result: "invalid-output" };
      if (args.at(-4) === "'receive'") {
        if (typeof stdin === "string" || sha256(new Uint8Array(await stdin.arrayBuffer())) !== webDigest) return { result: "command-failed" };
        artifactReceived = true;
      }
      return { result: "completed", output: "SCK_ARTIFACT_V1 " + (artifactReceived ? "present" : "missing") + "\n" };
    }
    if (typeof stdin !== "string") return { result: "invalid-output" };
    if (stdin.includes("SCK_CLOUD_INIT_READY_V1")) return { result: "completed", output: "SCK_CLOUD_INIT_READY_V1\n" };
    if (stdin.includes("SCK_PREFLIGHT_V1")) return { result: "completed",
      output: input.rhel ? "SCK_PREFLIGHT_V1 rocky 9.9 " + (input.architecture ?? "amd64") + "\n"
        : "SCK_PREFLIGHT_V1 ubuntu 24.04 " + (input.architecture ?? "amd64") + "\n" };
    if (stdin.includes("SCK_HOST_V1")) {
      if (input.rhel && (!stdin.includes("expected_runtime='podman'") || !stdin.includes("dnf -y install") || !stdin.includes("firewalld.service podman.socket"))) {
        return { result: "command-failed" };
      }
      return { result: "completed", output: "SCK_HOST_V1 prepared\n" };
    }
    if (stdin.includes("SCK_ORDER_KEY_REVOKED_V1")) {
      const blob = authorizedKey.split(" ")[1];
      const receipt = input.pinWithoutConsole ? "" : " '" + input.orderId + "'";
      if (!stdin.startsWith("set -- '" + blob + "'" + receipt + "\n") || !licenseInstalled) return { result: "command-failed" };
      authorizedKey = undefined;
      return input.loseRevokeResponse ? { result: "ssh-failed" } : { result: "completed", output: "SCK_ORDER_KEY_REVOKED_V1\n" };
    }
    if (stdin.includes("SCK_INSTALL_V1")) {
      if (input.failInstall || !artifactReceived) return { result: "command-failed" };
      const renderedFile = (name: string) => {
        const line = stdin.split("\n").find(row => row.startsWith("  put_file '" + name + "' "));
        const encoded = line && /'([A-Za-z0-9+/=]+)'$/u.exec(line)?.[1];
        if (!encoded) throw new Error("假主机未收到部署文件");
        return Buffer.from(encoded, "base64").toString("utf8");
      };
      try {
        const expectedId = "lic_" + createHash("sha256").update(JSON.stringify(["sandbox", input.orderId])).digest("hex");
        const license = verifySelfHostedLicense(JSON.parse(renderedFile("config/license.json")),
          renderedFile("config/license-key.pem"), expectedId);
        licenseInstalled = license.licensee === "ctm_" + "a".repeat(26)
          && renderedFile("server.env").split("\n").includes("SELF_HOST_LICENSE_ID=" + expectedId);
        if (input.rhel) {
          const compose = renderedFile("compose.json");
          if (!compose.includes("localhost/sck-local/server:")) return { result: "command-failed" };
          if (!compose.includes("./rocksdb:/data:Z") || !compose.includes("./config:/config:ro,Z")
            || !renderedFile("sck-byoc-backup.service").includes("Requires=podman.socket")) return { result: "command-failed" };
        }
      } catch {
        return { result: "command-failed" };
      }
      return licenseInstalled ? { result: "completed", output: "SCK_INSTALL_V1 healthy\n" } : { result: "command-failed" };
    }
    return { result: "invalid-output" };
  };
  return {
    execute,
    hostKey: key,
    console: async (instance: string) => instance === output.instance_id ? "MAPLAYER_HOST_KEY " + input.orderId + " " + key + "\n" : "",
    authorize: (publicKey: string) => { authorizedKey = publicKey; },
    get keyPresent() { return authorizedKey !== undefined && input.sshOpen(); },
    get licenseInstalled() { return licenseInstalled; },
  };
}
