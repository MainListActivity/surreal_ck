import { getRootDatabaseSession } from "../db/root-connection";
import { env } from "../env";
import { isWorkspaceScopeTarget } from "./workspace-scope-target";

type Read = { query(text: string, params?: Record<string, unknown>): Promise<unknown> };
type Session = (database: string, namespace: string) => Promise<Read>;

export type MemberRecheckState = "admin" | "participant" | "removed" | "unknown";
type Scope = { subject: string; dbName: string; namespace: string };

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) && Array.isArray(value[0])
    ? value[0].filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    : [];
}

/** This authority is independent of the wake record. It never opens a user session or issues a token. */
export function createMemberRecheckReader(getSession: Session = getRootDatabaseSession) {
  return async ({ subject, dbName, namespace }: Scope): Promise<MemberRecheckState> => {
    if (!subject || namespace !== env.SURREAL_NS || !isWorkspaceScopeTarget(dbName)) return "unknown";

    // The mailbox row and current browser role are not consulted. Resolve by
    // the signed subject + database, first from the protected membership index.
    const system = await getSession("_system", namespace);
    const result = await system.query(
      `SELECT role, subject, disabled_at, workspace.db_name AS target, workspace.status AS status
       FROM user_workspace_index WHERE subject = $subject AND db_name = $dbName
         AND disabled_at = NONE LIMIT 2;`,
      { subject, dbName },
    );
    const index = rows(result);
    if (index.length > 1 || index.some((row) => row.subject !== subject || row.target !== dbName || row.status !== "active" ||
      row.disabled_at != null || (row.role !== "admin" && row.role !== "participant"))) return "unknown";

    const current = await getSession(dbName, namespace);
    const data = await current.query(
      "SELECT subject, is_admin FROM user WHERE kind = 'human' AND subject = $subject AND disabled_at = NONE LIMIT 2;",
      { subject },
    );
    const members = rows(data);
    // A malformed backend response is not a negative authorization decision.
    if (!Array.isArray(result) || !Array.isArray(result[0]) || index.length !== result[0].length ||
      !Array.isArray(data) || !Array.isArray(data[0]) || members.length !== data[0].length ||
      members.some((row) => row.subject !== subject || typeof row.is_admin !== "boolean")) return "unknown";
    if (!index.length && !members.length) return "removed";
    if (index.length !== 1 || members.length !== 1) return "unknown";
    const role = members[0]!.is_admin === true ? "admin" : "participant";
    return index[0]!.role === role ? role : "unknown";
  };
}
