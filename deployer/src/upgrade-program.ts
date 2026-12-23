import {
  upgradeOutcome, upgradeRelease,
  type PullUpgradeLease, type UpgradeOutcome, type UpgradeLease,
} from "@surreal-ck/shared/delivery-upgrade";
import { imageNames, sha256, type UpgradePlan, type verifyUpgradeRelease } from "./bundle";
import { hostScript } from "./host-ssh";
import { customerTlsHostDir, deploymentBinding, selfHostCaddyfile, shellVars, stageBundleImages } from "./render";
import { privateWebRuntimeVariables } from "./web-runtime-config";

export type UpgradeTarget = ReturnType<typeof verifyUpgradeRelease>;

export function publicUpgradeRelease(metadata: UpgradeTarget["metadata"]) {
  const { name, publishedAt, migration, recoveryGuide } = metadata;
  return upgradeRelease.parse({ name, publishedAt, migration, ...(recoveryGuide && { recoveryGuide }) });
}

export const unixSeconds = (iso: string) => String(Date.parse(iso) / 1000);

export async function upgradeWindowPrelude(lease: UpgradeLease | PullUpgradeLease): Promise<string> {
  const { offer, window } = lease;
  return [
    shellVars({
      upgrade_id: offer.id, window_start: unixSeconds(window.startsAt), window_end: unixSeconds(window.endsAt),
      ...("access" in offer ? {
        transport: "ssh", ssh_source: offer.access.source, ssh_user: offer.access.user, key_blob: offer.access.key,
      } : { transport: "pull" }),
    }),
    await hostScript("upgrade-window.sh"),
  ].join("\n");
}

export function parseUpgradeOutcome(output: string): UpgradeOutcome | undefined {
  const json = /^SCK_UPGRADE_V1 (.+)\n$/u.exec(output)?.[1];
  if (!json) return;
  try {
    return upgradeOutcome.safeParse(JSON.parse(json)).data;
  } catch {
    return;
  }
}

export async function upgradeProgram(input: {
  lease: UpgradeLease | PullUpgradeLease;
  target: UpgradeTarget;
  plan: Pick<UpgradePlan, "archiveImages" | "backupDestination" | "tls">;
  license: { id: string; text: string };
  baselineSequence?: number;
}): Promise<string> {
  const { lease, target: { release, metadata }, plan, license } = input;
  const imageIds = Object.fromEntries(imageNames.map(name => [name, release.images[name].configDigest]));
  const v2Caddy = selfHostCaddyfile({ ...release, version: 2 }, plan.tls);
  const variables = shellVars({
    ...privateWebRuntimeVariables(release),
    web_caddy_target_digest: sha256(v2Caddy),
    ...(release.version === 2 ? {
      web_caddy_legacy_digest: sha256(selfHostCaddyfile({ ...release, version: 1 }, plan.tls)),
      web_caddy_target: Buffer.from(v2Caddy).toString("base64"),
    } : {}),
    binding: deploymentBinding({ orderId: lease.orderId, plan: { licenseId: license.id }, release }),
    order_id: lease.orderId, license_id: license.id, architecture: release.architecture,
    app_domain: release.appDomain, signal_domain: release.signalDomain, oidc_issuer: release.oidc.issuer,
    oidc_client: release.oidc.clientId, oidc_audience: release.oidc.audience,
    oidc_ca_digest: release.oidc.caPem ? sha256(release.oidc.caPem) : "", backup_destination: plan.backupDestination,
    tls_mode: plan.tls, tls_provided_dir: customerTlsHostDir, web_digest: release.webDigest, migration: metadata.migration,
    source_server: metadata.from.server, source_surrealdb: metadata.from.surrealdb, target_images: JSON.stringify(imageIds),
    target_sequence: release.pull ? String(release.pull.sequence) : "",
    baseline_sequence: String(input.baselineSequence ?? 0),
    release_expires: release.pull && "transport" in lease.offer ? unixSeconds(release.pull.expiresAt) : "",
  });
  const files = {
    "image-ids.json": JSON.stringify(imageIds),
    "config/license.json": license.text,
    "config/license-key.pem": release.licensePublicKey,
  };
  const writes = Object.entries(files).map(([name, content]) => `  put_file '${name}' '${Buffer.from(content).toString("base64")}'`);
  return [
    await hostScript("host-common.sh"), variables, await upgradeWindowPrelude(lease),
    await hostScript("platform.sh"), await hostScript("container-runtime.sh"),
    stageBundleImages(release, plan.archiveImages), `write_target_release() {\n${writes.join("\n")}\n}`,
    await hostScript("customer-tls.sh"), await hostScript("stack-common.sh"), await hostScript("upgrade-stack.sh"),
  ].join("\n");
}
