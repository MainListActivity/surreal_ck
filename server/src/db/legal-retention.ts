import { DateTime, type RecordId } from "surrealdb";
import { env } from "../env";
import { startQuotaLoop } from "../quota/sweeps";
import { sweepTrialApplications } from "../public-entry/trial-store";
import type { Queryable } from "../test-subjects/store";
import { sweepHostedWorkspaces } from "../workspaces/hosted-retention";
import { removeRootWorkspaceDatabase, withRootDatabaseSessions } from "./root-connection";
import { toIsoDateTimeString } from "./surreal-values";

const HOUR_MS = 60 * 60 * 1000;
const REMINDER_LEAD_MS = 7 * 24 * HOUR_MS;

export async function listPrivacyReminders(db: Queryable, now: Date): Promise<{
  id: string;
  dueAt: string;
  overdue: boolean;
}[]> {
  const [rows] = await db.query(
    `SELECT id, due_at FROM privacy_request
      WHERE responded_at = NONE AND due_at <= $remindBefore ORDER BY due_at TIMEOUT 15s;`,
    { remindBefore: new DateTime(new Date(now.getTime() + REMINDER_LEAD_MS)) },
  ) as [{ id: RecordId; due_at: DateTime }[]];
  return rows.map(({ id, due_at }) => {
    const dueAt = toIsoDateTimeString(due_at);
    if (!dueAt) throw new Error("invalid privacy request deadline");
    return { id: String(id), dueAt, overdue: Date.parse(dueAt) <= now.getTime() };
  });
}

export function startLegalRetention(): { stop(): void } {
  const dryRun = env.LEGAL_RETENTION_MODE === "dry-run";
  const log = (event: string, fields: Record<string, unknown>) => console.info(`[legal-retention] ${event}`, fields);
  const start = (name: string, intervalMs: number, sweep: (db: Queryable, now: Date) => Promise<void>) => {
    let inflight: Promise<void> | undefined;
    return startQuotaLoop({
      name,
      intervalMs,
      tickTimeoutMs: 2 * 60 * 1000,
      async runOnce() {
        inflight ??= withRootDatabaseSessions(async (get) => {
          await sweep(await get("_system", env.SURREAL_NS), new Date());
        }).finally(() => { inflight = undefined; });
        await inflight;
      },
      onError: () => console.error("[legal-retention] sweep failed or timed out", { name }),
    });
  };

  const workers = [
    start("legal-hosted-retention", HOUR_MS / 4, (systemDb, now) =>
      sweepHostedWorkspaces({ systemDb, dropDatabase: removeRootWorkspaceDatabase }, { now, dryRun, log })),
    start("legal-trial-retention", HOUR_MS / 4, async (db, now) => {
      const count = await sweepTrialApplications(db, now, dryRun);
      log(dryRun ? "trial.dry-run" : "trial.expired", { count });
    }),
    start("legal-privacy-reminders", HOUR_MS, async (db, now) => {
      for (const reminder of await listPrivacyReminders(db, now)) {
        console.warn("[legal-retention] privacy.deadline", reminder);
      }
    }),
  ];
  return { stop: () => workers.forEach((worker) => worker.stop()) };
}
