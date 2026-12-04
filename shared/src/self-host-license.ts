import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";

const envelope = z.strictObject({
  payload: z.base64url(),
  signature: z.base64url(),
});

export function verifySelfHostedEnvelope(input: unknown, publicKeyPem: string): unknown {
  const signed = envelope.parse(input);
  const key = createPublicKey(publicKeyPem);
  const payload = Buffer.from(signed.payload, "base64url");
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, payload, key, Buffer.from(signed.signature, "base64url"))) {
    throw new Error("self-host signature invalid");
  }
  return JSON.parse(payload.toString("utf8")) as unknown;
}

const license = z.strictObject({
  licensee: z.string().trim().min(1),
  license_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
  updates_until: z.iso.date(),
});

export function verifySelfHostedLicense(input: unknown, key: string, installationLicenseId: string): void {
  if (license.parse(verifySelfHostedEnvelope(input, key)).license_id !== installationLicenseId) {
    throw new Error("self-host license does not match installation");
  }
}

export const selfHostedAdmin = z.strictObject({
  subject: z.string().regex(/^[a-zA-Z0-9_.:@|-]{1,180}$/u),
  email: z.email(),
  name: z.string().trim().min(1).max(80),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/u),
});
