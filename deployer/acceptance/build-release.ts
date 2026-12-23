// 验收专用：用一次性 Ed25519 密钥签发发布清单与许可证，组装部署计划。
// 正式发布由发布流水线以受保护的签名密钥产出同一格式。
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  work: { type: "string" }, order: { type: "string" }, manifests: { type: "string" }, idp: { type: "string" },
  "neutral-web": { type: "boolean" },
  "idp-ca": { type: "string" }, "app-domain": { type: "string" }, "signal-domain": { type: "string" },
  "public-ip": { type: "string" }, "idp-host": { type: "string" }, "idp-ip": { type: "string" },
} });
function need(key: Exclude<keyof typeof values, "neutral-web">): string {
  const value = values[key];
  if (!value) throw new Error(`missing --${key}`);
  return value;
}
const work = need("work"), bundle = join(work, "bundle"), manifests = need("manifests");
await mkdir(bundle, { recursive: true });

const pem = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();
const releaseKeys = generateKeyPairSync("ed25519"), licenseKeys = generateKeyPairSync("ed25519");
const envelope = (value: unknown, key: typeof releaseKeys.privateKey) => {
  const payload = Buffer.from(JSON.stringify(value));
  return { payload: payload.toString("base64url"), signature: sign(null, payload, key).toString("base64url") };
};
const digestOf = async (path: string) => `sha256:${new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex")}`;
const raw = (path: string) => Bun.file(path).arrayBuffer().then(buffer => Buffer.from(buffer));

async function pulled(name: string, repository: string) {
  const manifest = await raw(join(manifests, `${name}.manifest.json`));
  return {
    repository, manifest: manifest.toString("base64url"), manifestDigest: await digestOf(join(manifests, `${name}.manifest.json`)),
    configDigest: JSON.parse(manifest.toString()).config.digest as string,
  };
}

// server 走离线归档：从 docker save 的 OCI 布局读取 manifest 与配置 digest。
const serverTar = join(bundle, "server.tar");
type Descriptor = { mediaType: string; digest: string; platform?: { os: string; architecture: string } };
const blob = async (digest: string) => Buffer.from(await Bun.$`tar -xOf ${serverTar} blobs/sha256/${digest.slice(7)}`.arrayBuffer());
let serverDescriptor = (await Bun.$`tar -xOf ${serverTar} index.json`.json() as { manifests: Descriptor[] }).manifests[0]!;
// containerd 镜像存储导出的顶层是镜像索引，下钻到 linux/amd64 manifest。
while (serverDescriptor.mediaType.endsWith("image.index.v1+json")) {
  const nested = JSON.parse((await blob(serverDescriptor.digest)).toString()) as { manifests: Descriptor[] };
  serverDescriptor = nested.manifests.find(entry => entry.platform?.os === "linux" && entry.platform.architecture === "amd64")!;
}
const serverManifest = await blob(serverDescriptor.digest);
const index = await raw(join(manifests, "surrealdb.index.json"));
const indexDigest = await digestOf(join(manifests, "surrealdb.index.json"));
const dbRepository = "ghcr.io/mainlistactivity/surrealdb-native-quota";
const issuer = JSON.parse(await Bun.file(need("idp")).text()) as { issuer: string; clientId: string; audience: string };

const release = {
  version: values["neutral-web"] ? 2 : 1, architecture: "amd64", appDomain: need("app-domain"), signalDomain: need("signal-domain"),
  oidc: { issuer: issuer.issuer, audience: issuer.audience, clientId: issuer.clientId, caPem: await Bun.file(need("idp-ca")).text() },
  licensePublicKey: pem(licenseKeys.publicKey),
  webDigest: await digestOf(join(bundle, "web.tar.gz")),
  images: {
    server: {
      repository: "registry.invalid/sck/server", manifest: serverManifest.toString("base64url"),
      manifestDigest: serverDescriptor.digest, configDigest: JSON.parse(serverManifest.toString()).config.digest,
      archiveDigest: await digestOf(serverTar),
    },
    surrealdb: await pulled("surrealdb", dbRepository),
    caddy: await pulled("caddy", "docker.io/library/caddy"),
    livekit: await pulled("livekit", "docker.io/livekit/livekit-server"),
    turn: await pulled("turn", "docker.io/coturn/coturn"),
  },
  surrealdb: {
    index: index.toString("base64url"),
    receipt: { stage: "production", candidate: { release: "acceptance", digest: indexDigest, reference: `${dbRepository}@${indexDigest}` } },
  },
};
const order = need("order");
await writeFile(join(bundle, "release.json"), JSON.stringify(envelope(release, releaseKeys.privateKey)));
await writeFile(join(work, "release-key.pem"), pem(releaseKeys.publicKey));
await writeFile(join(work, "license.json"), JSON.stringify(envelope({ licensee: "BYOC acceptance", license_id: `lic-${order}`, updates_until: "2027-12-31" }, licenseKeys.privateKey)));
await writeFile(join(work, "plan.json"), JSON.stringify({
  orderId: order, bundleDirectory: "bundle", licenseId: `lic-${order}`, licenseFile: "license.json",
  publicIPv4: need("public-ip"), tls: "internal", archiveImages: ["server"], minimumFreeGiB: 12,
  hostAliases: { [need("idp-host")]: need("idp-ip") },
  backup: { destination: "accbackup:/var/backups/sck", hourUtc: 3, rcloneConfigFile: "backup-rclone.conf", recipientFile: "backup-recipient.pem" },
}, null, 2));
console.log("release ready");
