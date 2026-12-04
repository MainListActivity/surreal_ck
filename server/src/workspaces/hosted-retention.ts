import { DateTime, StringRecordId } from "surrealdb";
import { retryAtomicConflict } from "../db/atomic-conflict-retry";
import { teardownWorkspace, type TestSubjectReaperDeps } from "../test-subjects/reaper";

const EXPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const ELIGIBLE = `hosted_subscription_ended_at != NONE AND hosted_subscription_ended_at <= $cutoff
  AND hosted_retention_hold != true AND test_expires_at = NONE AND test_origin = NONE
  AND status INSIDE ["active", "archived"]`;
const NO_SUBSCRIPTION = `id NOT IN (SELECT VALUE workspace FROM quota_subscription_item WHERE status INSIDE ["active", "scheduled"])`;

type WorkspaceRow = { id: StringRecordId; db_name: string };

function rows<T = WorkspaceRow>(result: unknown): T[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("invalid hosted retention result");
  return result[0] as T[];
}

export async function sweepHostedWorkspaces(
  deps: Pick<TestSubjectReaperDeps, "systemDb" | "dropDatabase">,
  input: { now: Date; dryRun: boolean; log: (event: string, fields: Record<string, unknown>) => void },
): Promise<void> {
  const cutoff = new DateTime(new Date(input.now.getTime() - EXPORT_WINDOW_MS));
  const candidates = rows(await deps.systemDb.query(
    `SELECT id, db_name, hosted_subscription_ended_at FROM workspace WHERE ${ELIGIBLE}
      AND hosted_export_handoff_ref != NONE AND ${NO_SUBSCRIPTION}
      ORDER BY hosted_subscription_ended_at LIMIT 25 TIMEOUT 15s;`,
    { cutoff },
  ));
  const [missing] = rows<{ count: number }>(await deps.systemDb.query(
    `SELECT count() AS count FROM workspace WHERE ${ELIGIBLE}
      AND hosted_export_handoff_ref = NONE AND ${NO_SUBSCRIPTION} GROUP ALL TIMEOUT 15s;`,
    { cutoff },
  ));
  input.log(input.dryRun ? "hosted.dry-run" : "hosted.candidates", {
    count: candidates.length,
    missingExportHandoff: missing?.count ?? 0,
  });
  if (input.dryRun) return;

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
