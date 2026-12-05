import { join } from "node:path";
import type { PullUpgradeLease } from "@surreal-ck/shared/delivery-upgrade";
import { atomicFile } from "../src/atomic-file";
import { readUpgradeRelease } from "../src/bundle";
import { orderId } from "../src/cloud/fixtures";
import { privateDirectory } from "../src/cloud/local";
import { generateLicenseKey, LicenseIssuer } from "../src/license";
import { publicUpgradeRelease } from "../src/upgrade-program";
import { writeHostInputs } from "./delivery-dry-run-host";
import { writeUpgradeInputs } from "./delivery-upgrade-fixture";

export const utcSecond = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

export async function pullUpgradeInputs(root: string, options: {
  expiresAt?: string; paidAt?: string; web?: Uint8Array;
  migration?: PullUpgradeLease["offer"]["release"]["migration"];
} = {}) {
  const licenseKey = await generateLicenseKey(root);
  const paidAt = options.paidAt ?? new Date().toISOString();
  const issuer = new LicenseIssuer(root, { licensePayment: async () => ({
    orderId, environment: "sandbox", licensee: "ctm_" + "a".repeat(26),
    paidAt,
  }) });
  const license = await issuer.issue(orderId);
  const licenseText = await Bun.file(license.licenseFile).text();
  await writeHostInputs(join(root, "initial"), orderId, licenseKey, options.web);
  const now = Date.now();
  const files = await writeUpgradeInputs(root, orderId, join(root, "initial", orderId), false, {
    sequence: 3, expiresAt: options.expiresAt ?? utcSecond(now + 3_600_000),
  }, options.migration);
  const publicKey = await Bun.file(files.keyFile).text();
  const target = await readUpgradeRelease(files.dir, publicKey);
  const stateDir = await privateDirectory(join(root, "host"));
  const config = await privateDirectory(join(stateDir, "config"));
  await Promise.all([
    atomicFile(join(config, "license.json"), licenseText),
    atomicFile(join(config, "license-key.pem"), licenseKey),
    atomicFile(join(stateDir, "server.env"), "SELF_HOST_LICENSE_ID=" + license.licenseId + "\n"),
  ]);
  const lease: PullUpgradeLease = {
    orderId, leaseId: crypto.randomUUID(), execute: true, confirmed: true,
    offer: { id: crypto.randomUUID(), transport: "pull", manifest: target.manifest,
      release: publicUpgradeRelease(target.metadata), appDomain: target.release.appDomain, archives: [] },
    window: { startsAt: utcSecond(now - 60_000), endsAt: utcSecond(now + 1_200_000) },
  };
  const source = "https://releases.example.test/customer/";
  const feed = async (url: URL, init: RequestInit) => {
    const prefix = source + target.manifest.slice(7) + "/";
    const name = url.href.slice(prefix.length);
    if (!url.href.startsWith(prefix) || init.redirect !== "error" || new Headers(init.headers).has("Authorization")
      || (name !== "release.json" && name !== "web.tar.gz")) return new Response(null, { status: 404 });
    return new Response(Bun.file(join(files.dir, name)));
  };
  return { stateDir, lease, license, licenseText, source, publicKey, target, fetch: feed };
}
