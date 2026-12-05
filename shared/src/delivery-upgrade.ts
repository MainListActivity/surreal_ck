import { z } from "zod";

export const upgradeId = z.uuid();
export const releaseDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const upgradeMigration = z.enum(["none", "schema", "data-format"]);
export const upgradeRelease = z.strictObject({
  name: z.string().regex(/^[a-zA-Z\d][a-zA-Z\d._+-]{0,79}$/u),
  publishedAt: z.iso.date(),
  migration: upgradeMigration,
  recoveryGuide: z.url({ protocol: /^https$/u }).max(512).optional(),
});
export const upgradeImageIds = z.strictObject({
  server: releaseDigest, surrealdb: releaseDigest, caddy: releaseDigest, livekit: releaseDigest, turn: releaseDigest,
});

export const maintenanceWindow = z.strictObject({
  startsAt: z.iso.datetime({ precision: 0 }),
  endsAt: z.iso.datetime({ precision: 0 }),
}).refine(window => window.startsAt < window.endsAt);
export type MaintenanceWindow = z.infer<typeof maintenanceWindow>;

export function inMaintenanceWindow(window: MaintenanceWindow, now: number): boolean {
  return Date.parse(window.startsAt) <= now && now < Date.parse(window.endsAt);
}

export const upgradeOffer = z.strictObject({
  id: upgradeId,
  release: upgradeRelease,
  manifest: releaseDigest,
  appDomain: z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u),
  access: z.strictObject({
    source: z.cidrv4().refine(source => source.endsWith("/32")),
    user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/u),
    key: z.string().regex(/^[A-Za-z0-9+/]{68}$/u),
  }),
});
export type UpgradeOffer = z.infer<typeof upgradeOffer>;

const backupReceipt = z.strictObject({
  object: z.string().regex(/^sck-upgrade-[a-f0-9-]{36}\.tar\.cms$/u),
  digest: releaseDigest,
  verifiedAt: z.iso.datetime({ precision: 0 }),
});
export const upgradeOutcome = z.strictObject({
  status: z.enum(["upgraded", "refused", "rolled_back", "manual_confirmation", "expired"]),
  reason: z.enum([
    "window_closed", "release_invalid", "license_ineligible", "ssh_unavailable", "source_mismatch", "image_mismatch",
    "backup_unavailable", "activation_failed", "health_failed", "admin_login_failed", "interrupted", "rollback_failed",
  ]).optional(),
  previousImages: upgradeImageIds.optional(),
  backup: backupReceipt.optional(),
});
export type UpgradeOutcome = z.infer<typeof upgradeOutcome>;
export const upgradeReport = upgradeOutcome.extend({
  finishedAt: z.iso.datetime(),
  cleanup: z.strictObject({ publicKeyRemoved: z.boolean(), port22Closed: z.boolean(), localKeyErased: z.boolean() }),
});
export type UpgradeReport = z.infer<typeof upgradeReport>;
const upgradeState = z.enum(["offered", "awaiting_access", "scheduled", "upgrading", "recovery_confirmed", ...upgradeOutcome.shape.status.options]);
export const deliveryUpgrade = upgradeOffer.extend({
  state: upgradeState,
  window: maintenanceWindow.optional(),
  accessConfirmedAt: z.iso.datetime().optional(),
  report: upgradeReport.optional(),
});
export type DeliveryUpgrade = z.infer<typeof deliveryUpgrade>;

export const upgradeBooking = z.strictObject({ id: upgradeId, manifest: releaseDigest, window: maintenanceWindow });
export const upgradeConfirmation = z.strictObject({ id: upgradeId, window: maintenanceWindow });
export const upgradeRecoveryConfirmation = z.strictObject({ id: upgradeId, backupDigest: releaseDigest.optional() });
export const upgradeLease = z.strictObject({
  orderId: z.string().regex(/^txn_[a-z0-9]{26}$/u),
  leaseId: upgradeId,
  offer: upgradeOffer,
  window: maintenanceWindow,
  execute: z.boolean(),
  confirmed: z.boolean(),
});
export type UpgradeLease = z.infer<typeof upgradeLease>;
export const upgradeCheckpoint = z.strictObject({ leaseId: upgradeId, id: upgradeId, report: upgradeReport });

export const UPGRADE_PROBE_DIRECTORY = "/upgrade-probe";
export const upgradeProbe = z.strictObject({ id: upgradeId, started: z.number().int(), expires: z.number().int() });
export const upgradeProbePath = (id: string) => `/maintenance/verify/${id}`;
