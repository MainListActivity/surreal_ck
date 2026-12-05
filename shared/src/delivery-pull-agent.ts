import { z } from "zod";
import { pullUpgradeOffer, pullUpgradeReport, releaseDigest, upgradeId } from "./delivery-upgrade";

export const DELIVERY_PULL_AGENT_API = "/api/delivery/agents";
export const pullAgentToken = z.string().regex(/^[a-f0-9]{64}$/u);
export const pullAgentRegistration = z.strictObject({ fingerprint: releaseDigest, pollFingerprint: releaseDigest })
  .refine(input => input.fingerprint !== input.pollFingerprint);
export type PullAgentRegistration = z.infer<typeof pullAgentRegistration>;
export const pullCheckResult = z.enum(["verified", "release_invalid", "release_expired", "unavailable"]);
export const pullAgentCheck = z.strictObject({ id: upgradeId, manifest: releaseDigest, result: pullCheckResult });
export type PullAgentCheck = z.infer<typeof pullAgentCheck>;
export const pullAgentPulse = z.strictObject({
  offer: pullUpgradeOffer.optional(),
  ready: z.boolean(),
});
export type PullAgentStatus = {
  enabled: boolean;
  heartbeatAt?: string;
  lastPull?: PullAgentCheck & { at: string };
  lastReceipt?: { id: string; manifest: string; report: z.infer<typeof pullUpgradeReport> };
};
