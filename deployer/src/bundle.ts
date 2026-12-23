import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { isIP } from "node:net";
import { z } from "zod";
import { paddleTransactionId } from "@surreal-ck/shared/delivery-order";
import { upgradeRelease } from "@surreal-ck/shared/delivery-upgrade";
import { verifySelfHostedEnvelope, verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";
import type { LicenseIssuer } from "./license";
import { assertInstallationLicense, installationIdPattern, matchesInstallationOidc } from "./installation-identity";
import { DeliveryError } from "./ssh";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const repository = z.string().regex(/^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/u);
const domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
const plainValue = z.string().min(1).max(512).regex(/^[^\r\n]+$/u).refine(value => !value.includes("\0"));
const issuer = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    && /^\/t\/[a-z0-9][a-z0-9-]{0,62}$/u.test(url.pathname);
});

const planSchema = z.strictObject({
  orderId: z.string().min(1),
  bundleDirectory: z.string().min(1),
  licenseId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u).optional(),
  licenseFile: z.string().min(1).optional(),
  publicIPv4: z.string().refine(value => isIP(value) === 4),
  region: z.enum(["global", "cn"]).default("global"),
  tls: z.enum(["public", "internal", "provided"]).default("public"),
  // The plan never carries the sitekey or the secret; both are supplied on the customer's host.
  claimsPortalTurnstile: z.boolean().optional(),
  archiveImages: z.array(z.enum(["server", "surrealdb", "caddy", "livekit", "turn"])).default([]),
  minimumFreeGiB: z.number().int().min(12).default(80),
  // 客户私有 DNS 下的域名解析，写入各容器 /etc/hosts。
  hostAliases: z.record(domain, z.string().refine(value => isIP(value) === 4)).default({}),
  backup: z.strictObject({
    destination: z.string().regex(/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_/-]+$/u),
    hourUtc: z.number().int().min(0).max(23).default(3),
    rcloneConfigFile: z.string().min(1),
    recipientFile: z.string().min(1),
  }),
});

const imageSchema = z.strictObject({
  repository,
  mirror: repository.optional(),
  manifest: z.base64url(),
  manifestDigest: digest,
  configDigest: digest,
  archiveDigest: digest.optional(),
});

export const imageNames = ["server", "surrealdb", "caddy", "livekit", "turn"] as const;
export type ImageName = typeof imageNames[number];
const upgradeMetadata = upgradeRelease.extend({
  from: z.strictObject({ server: digest, surrealdb: digest }),
}).refine(release => release.migration === "none" || !!release.recoveryGuide);

const releaseSchema = z.strictObject({
  // v1 is an already-rendered legacy archive; v2 is a neutral template.
  version: z.union([z.literal(1), z.literal(2)]),
  installationId: z.string().regex(installationIdPattern).optional(),
  architecture: z.enum(["amd64", "arm64"]),
  appDomain: domain,
  signalDomain: domain,
  oidc: z.strictObject({
    issuer,
    audience: plainValue,
    // Web 的授权码经 server /api/auth/token 以同一 confidential client 兑换。
    clientId: plainValue,
    caPem: z.string().max(16_384).optional(),
  }),
  // 单把 SPKI PEM，或轮换时拼接的多把 PEM。随发布清单一起验签。
  licensePublicKey: z.string().min(1).max(2048),
  webDigest: digest,
  pull: z.strictObject({
    sequence: z.number().int().positive(),
    expiresAt: z.iso.datetime({ precision: 0 }),
  }).optional(),
  upgrade: upgradeMetadata.optional(),
  images: z.strictObject({ server: imageSchema, surrealdb: imageSchema, caddy: imageSchema, livekit: imageSchema, turn: imageSchema }),
  surrealdb: z.strictObject({
    index: z.base64url(),
    // 发布方先核验 fork promotion receipt，再把原回执绑定进本包签名。
    receipt: z.object({ stage: z.literal("production"), candidate: z.object({
      release: z.string().min(1), digest,
      reference: z.string(),
    }) }),
  }),
});

type PlanFile = z.infer<typeof planSchema>;
export type SelfHostPlan = PlanFile & { licenseId: string; licenseFile: string };
export type SelfHostRelease = z.infer<typeof releaseSchema>;
export const upgradePlan = z.strictObject({
  orderId: paddleTransactionId,
  bundleDirectory: z.string().min(1),
  archiveImages: z.array(z.enum(imageNames)).default([]),
  backupDestination: planSchema.shape.backup.shape.destination,
  tls: planSchema.shape.tls,
});
export type UpgradePlan = z.infer<typeof upgradePlan>;

export function sha256(data: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

export function verifyRelease(envelope: unknown, key: string): SelfHostRelease {
  try {
    const release = releaseSchema.parse(verifySelfHostedEnvelope(envelope, key));
    if (release.appDomain === release.signalDomain || (release.installationId !== undefined &&
      (release.version !== 2 || !matchesInstallationOidc(release.installationId, release.oidc)))) throw new Error();
    for (const image of Object.values(release.images)) {
      const manifest = Buffer.from(image.manifest, "base64url");
      const descriptor = z.object({ schemaVersion: z.literal(2), config: z.object({ digest }), layers: z.array(z.object({ digest })) });
      if (sha256(manifest) !== image.manifestDigest
        || descriptor.parse(JSON.parse(manifest.toString())).config.digest !== image.configDigest) throw new Error();
    }
    const db = release.images.surrealdb;
    const candidate = release.surrealdb.receipt.candidate;
    const index = Buffer.from(release.surrealdb.index, "base64url");
    const descriptors = z.object({ manifests: z.array(z.object({ digest, platform: z.object({ os: z.string(), architecture: z.string() }).optional() })) });
    if (db.repository !== "ghcr.io/mainlistactivity/surrealdb-native-quota"
      || candidate.reference !== `${db.repository}@${candidate.digest}` || sha256(index) !== candidate.digest
      || !descriptors.parse(JSON.parse(index.toString())).manifests.some(entry => entry.digest === db.manifestDigest
        && entry.platform?.os === "linux" && entry.platform.architecture === release.architecture)) throw new Error();
    return release;
  } catch {
    throw new DeliveryError("发布签名、镜像 manifest 或 SurrealDB fork 回执校验失败。");
  }
}

export function verifyUpgradeRelease(raw: string, publicKey: string) {
  const release = verifyRelease(JSON.parse(raw), publicKey);
  if (!release.upgrade || release.upgrade.publishedAt > new Date().toISOString().slice(0, 10)) {
    throw new DeliveryError("发布清单缺少有效的升级版本、发布日期或迁移信息。");
  }
  return { release, metadata: release.upgrade, manifest: sha256(raw) };
}

export async function readUpgradeRelease(directory: string, publicKey: string) {
  return verifyUpgradeRelease(await Bun.file(join(directory, "release.json")).text(), publicKey);
}

export type CloudBundleBinding = {
  publicIPv4: string; region: SelfHostPlan["region"]; bucket: string; domain?: string; architecture?: "amd64" | "arm64";
};

export async function readBundle(
  planFile: string,
  releaseKeyFile: string,
  orderId: string,
  { cloud: binding, licenseIssuer, checkInstallation }: {
    cloud?: CloudBundleBinding;
    licenseIssuer?: Pick<LicenseIssuer, "issue">;
    checkInstallation?: (release: SelfHostRelease) => Promise<void>;
  } = {},
) {
  let plan: PlanFile;
  try {
    const raw: unknown = await Bun.file(planFile).json();
    plan = planSchema.parse(binding && raw && typeof raw === "object"
      ? { ...raw, publicIPv4: binding.publicIPv4, region: binding.region } : raw);
  } catch {
    throw new DeliveryError("部署计划格式无效。");
  }
  if (plan.orderId !== orderId) throw new DeliveryError("部署计划与订单 ID 不匹配。");
  const planDirectory = dirname(planFile);
  const directory = resolve(planDirectory, plan.bundleDirectory);
  const release = verifyRelease(await Bun.file(join(directory, "release.json")).json(), await Bun.file(releaseKeyFile).text());
  if (plan.claimsPortalTurnstile && release.version !== 2) {
    throw new DeliveryError("私有申报人机核验仅支持可配置的 v2 网页发布包。");
  }
  if (binding && (plan.backup.destination.split(":")[1]?.split("/")[0] !== binding.bucket
    || (binding.domain && release.appDomain !== binding.domain) || release.architecture !== (binding.architecture ?? "amd64"))) {
    throw new DeliveryError("发布包的备份目标、域名或 CPU 架构与云开通计划不一致。");
  }
  if (release.installationId !== undefined) {
    if (!paddleTransactionId.safeParse(orderId).success || !checkInstallation) {
      throw new DeliveryError("固定安装身份需要交付服务核验订单及 ma_hono 能力。");
    }
    await checkInstallation(release);
  }
  if (paddleTransactionId.safeParse(orderId).success) {
    if (!licenseIssuer) throw new DeliveryError("Paddle 订单须通过交付服务核验付款并读取本单签发的许可证。");
    const issued = await licenseIssuer.issue(orderId, release.installationId);
    if ((plan.licenseId && plan.licenseId !== issued.licenseId)
      || (plan.licenseFile && resolve(planDirectory, plan.licenseFile) !== issued.licenseFile)) {
      throw new DeliveryError("部署计划中的许可证引用与订单签发记录不一致。");
    }
    plan = { ...plan, licenseId: issued.licenseId, licenseFile: issued.licenseFile };
  }
  const { licenseFile, licenseId } = plan;
  if (!licenseId || !licenseFile) throw new DeliveryError("部署计划缺少许可证 ID 或文件。");
  assertInstallationLicense(licenseId, release.installationId);
  const license = await Bun.file(resolve(planDirectory, licenseFile)).text();
  try {
    verifySelfHostedLicense(JSON.parse(license), release.licensePublicKey, licenseId);
  } catch {
    throw new DeliveryError("许可证签名或 license_id 与本单不匹配。");
  }
  const backup = {
    rcloneConfig: await Bun.file(resolve(dirname(planFile), plan.backup.rcloneConfigFile)).text(),
    recipientPem: await Bun.file(resolve(dirname(planFile), plan.backup.recipientFile)).text(),
  };
  if (!backup.rcloneConfig.trim() || backup.rcloneConfig.length > 32_768 || !backup.recipientPem.trim().startsWith("-----BEGIN CERTIFICATE-----")) {
    throw new DeliveryError("备份 rclone 配置或接收方证书无效。");
  }
  return { plan: { ...plan, licenseId, licenseFile } satisfies SelfHostPlan, release, license, directory, backup };
}
