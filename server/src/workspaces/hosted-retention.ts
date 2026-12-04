import type { HostedRetentionWindow } from "@surreal-ck/shared/ops-legal-billing";
import { DateTime, StringRecordId, type RecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { teardownWorkspace, type TestSubjectReaperDeps } from "../test-subjects/reaper";

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPORT_WINDOW_MS = 30 * DAY_MS;
const ELIGIBLE = `hosted_subscription_ended_at != NONE AND hosted_subscription_ended_at <= $cutoff
  AND hosted_retention_hold != true AND test_expires_at = NONE AND test_origin = NONE
  AND status INSIDE ["active", "archived"]`;
const NO_SUBSCRIPTION = `id NOT IN (SELECT VALUE workspace FROM quota_subscription_item WHERE status INSIDE ["active", "scheduled"])`;

type WorkspaceRow = { id: RecordId; db_name: string };
type CandidateRow = WorkspaceRow & {
  slug: string;
  name: string;
  hosted_subscription_ended_at: DateTime;
  hosted_purge_started_at?: DateTime;
};

function rows<T = WorkspaceRow>(result: unknown): T[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("invalid hosted retention result");
  return result[0] as T[];
}

export function hostedRetentionWindow(ended: DateTime, now: Date): HostedRetentionWindow {
  const end = ended.toDate();
  const deadline = end.getTime() + EXPORT_WINDOW_MS;
  return {
    endedAt: end.toISOString(),
    deleteAfter: new Date(deadline).toISOString(),
    daysUntilDelete: Math.max(0, Math.ceil((deadline - now.getTime()) / DAY_MS)),
  };
}

function retentionCutoff(now: Date): DateTime {
  return new DateTime(new Date(now.getTime() - EXPORT_WINDOW_MS));
}

export async function listHostedRetentionCandidates(db: TestSubjectReaperDeps["systemDb"], now: Date) {
  const cutoff = retentionCutoff(now);
  const candidates = rows<CandidateRow>(await db.query(
    `SELECT id, db_name, slug, name, hosted_subscription_ended_at, hosted_purge_started_at FROM workspace WHERE ${ELIGIBLE}
      AND hosted_export_handoff_ref != NONE AND ${NO_SUBSCRIPTION}
      ORDER BY hosted_subscription_ended_at, id LIMIT 25 TIMEOUT 15s;`,
    { cutoff },
  ));
  const [missing] = rows<{ count: number }>(await db.query(
    `SELECT count() AS count FROM workspace WHERE ${ELIGIBLE}
      AND hosted_export_handoff_ref = NONE AND ${NO_SUBSCRIPTION} GROUP ALL TIMEOUT 15s;`,
    { cutoff },
  ));
  return { candidates, missingExportHandoff: missing?.count ?? 0 };
}

export async function sweepHostedWorkspaces(
  deps: Pick<TestSubjectReaperDeps, "systemDb" | "dropDatabase">,
  input: { now: Date; dryRun: boolean; log: (event: string, fields: Record<string, unknown>) => void },
): Promise<void> {
  const { candidates, missingExportHandoff } = await listHostedRetentionCandidates(deps.systemDb, input.now);
  input.log(input.dryRun ? "hosted.dry-run" : "hosted.candidates", {
    count: candidates.length,
    missingExportHandoff,
  });
  if (input.dryRun) return;

  const cutoff = retentionCutoff(input.now);
  let failures = 0;
  for (const { id } of candidates) {
    const wid = new StringRecordId(id);
    try {
      const [claimed] = rows(await retryAtomicConflict(() => deps.systemDb.query(
        `UPDATE $wid SET hosted_purge_started_at = hosted_purge_started_at ?? time::now(), status = "archived"
          WHERE ${ELIGIBLE} AND hosted_export_handoff_ref != NONE
          AND array::len((SELECT VALUE id FROM quota_subscription_item
            WHERE workspace = $wid AND status INSIDE ["active", "scheduled"] LIMIT 1)) = 0
          RETURN id, db_name TIMEOUT 15s;`,
        { wid, cutoff },
      )));
      if (!claimed) continue;
      if (!/^ws_[a-z0-9_]+$/u.test(claimed.db_name)) throw new Error("invalid hosted workspace database");
      await teardownWorkspace(deps, wid, claimed.db_name);
      input.log("hosted.purged", { workspace: String(wid) });
    } catch {
      failures += 1;
      input.log("hosted.purge-failed", { workspace: String(wid) });
    }
  }
  if (failures > 0) throw new Error("hosted-workspace-purge-failed");
}
