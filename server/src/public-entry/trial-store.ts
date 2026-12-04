import { createHash } from "node:crypto";
import { DateTime, RecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { getRootDatabaseSession } from "../db/root-connection";
import type { Queryable } from "../test-subjects/store";

export type TrialApplication = {
  requestKey: string;
  organization: string;
  name: string;
  contact: string;
  scenes: string[];
  page: string;
};

export function trialApplicationExpiry(receivedAt: Date): Date {
  const expiry = new Date(receivedAt);
  expiry.setUTCFullYear(expiry.getUTCFullYear() + 2);
  if (expiry.getUTCMonth() !== receivedAt.getUTCMonth()) expiry.setUTCDate(0);
  return expiry;
}

export async function storeTrialApplication(
  application: TrialApplication,
  getDb: () => Promise<Queryable> = () => getRootDatabaseSession("_system"),
  now = new Date(),
): Promise<string | null> {
  const { requestKey, organization, name, contact, page } = application;
  const scenes = [...new Set(application.scenes)].sort();
  const receipt = createHash("sha256").update(requestKey.toLowerCase()).digest("hex");
  const id = new RecordId("marketing_trial_request", receipt);
  const db = await getDb();
  const result = await retryAtomicConflict(() => db.query(
    `LET $saved = (INSERT INTO marketing_trial_request {
      id: $id, organization: $organization, contact_name: $name, contact: $contact,
      scenes: $scenes, page: $page, received_at: $receivedAt, expires_at: $expiresAt
    } ON DUPLICATE KEY UPDATE page = page TIMEOUT 6s);
    RETURN $saved[0].organization = $organization AND $saved[0].contact_name = $name
      AND $saved[0].contact = $contact AND $saved[0].scenes = $scenes AND $saved[0].page = $page; /* redact */`,
    { id, organization, name, contact, scenes, page,
      receivedAt: new DateTime(now), expiresAt: new DateTime(trialApplicationExpiry(now)) },
  ));
  if (!Array.isArray(result) || typeof result[1] !== "boolean") throw new Error("invalid trial receipt result");
  return result[1] ? receipt : null;
}

export async function sweepTrialApplications(db: Queryable, now: Date, dryRun: boolean): Promise<number> {
  const params = { now: new DateTime(now) };
  const [rows] = await db.query(
    `SELECT id, expires_at FROM marketing_trial_request WHERE expires_at <= $now ORDER BY expires_at LIMIT 200 TIMEOUT 15s;`,
    params,
  ) as [{ id: RecordId }[]];
  const ids = rows.map(({ id }) => id);
  if (!dryRun && ids.length > 0) {
    await retryAtomicConflict(() => db.query(
      "DELETE marketing_trial_request WHERE id IN $ids AND expires_at <= $now RETURN NONE TIMEOUT 15s;",
      { ...params, ids },
    ));
  }
  return ids.length;
}
