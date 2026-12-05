import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

const envelope = z.strictObject({
  payload: z.base64url(),
  signature: z.base64url(),
});

export type SelfHostedEnvelope = z.infer<typeof envelope>;

function verifyEnvelope(input: unknown, keys: readonly KeyObject[]): unknown {
  const signed = envelope.parse(input);
  const payload = Buffer.from(signed.payload, "base64url");
  const signature = Buffer.from(signed.signature, "base64url");
  if (!keys.some((key) => key.asymmetricKeyType === "ed25519" && verify(null, payload, key, signature))) {
    throw new Error("self-host signature invalid");
  }
  return JSON.parse(payload.toString("utf8")) as unknown;
}

export function verifySelfHostedEnvelope(input: unknown, publicKeyPem: string): unknown {
  return verifyEnvelope(input, [createPublicKey(publicKeyPem)]);
}

export const selfHostedLicense = z.strictObject({
  licensee: z.string().trim().min(1),
  license_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
  updates_until: z.iso.date(),
});
export type SelfHostedLicense = z.infer<typeof selfHostedLicense>;

/** 可信配置接受单把 SPKI PEM 或顺次连接的多把 Ed25519 公钥。 */
export function verifySelfHostedLicense(input: unknown, publicKeysPem: string, installationLicenseId: string): SelfHostedLicense {
  const keys = publicKeysPem.trim().split(/(?=-----BEGIN PUBLIC KEY-----)/u).map((block) => {
    const pem = block.trim();
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n(?:[a-zA-Z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----$/u.test(pem)) {
      throw new Error("self-host license public key invalid");
    }
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("self-host license public key invalid");
    return key;
  });
  const license = selfHostedLicense.parse(verifyEnvelope(input, keys));
  if (license.license_id !== installationLicenseId) {
    throw new Error("self-host license does not match installation");
  }
  return license;
}

export const selfHostedAdmin = z.strictObject({
  subject: z.string().regex(/^[a-zA-Z0-9_.:@|-]{1,180}$/u),
  email: z.email(),
  name: z.string().trim().min(1).max(80),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/u),
});
