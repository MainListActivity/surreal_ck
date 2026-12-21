import { getRootDatabaseSession } from "../db/root-connection";
import { HttpError } from "../http-error";

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): PromiseLike<unknown>;
};

export const WORKSPACE_READ_ONLY = "workspace-read-only";
export type AssertWorkspaceWritable = (database: string, operation?: "ongoing-meeting") => Promise<void>;

export async function isWorkspaceReadOnly(database: string, systemDb?: Queryable, operation?: "ongoing-meeting"): Promise<boolean> {
  const db = systemDb ?? await getRootDatabaseSession("_system");
  const result = await db.query(`
    LET $target = SELECT VALUE id FROM ONLY workspace WHERE db_name = $database LIMIT 1;
    LET $state = IF $target != NONE { fn::hosted_workspace_write_state($target) } ELSE { NONE };
    RETURN $state != NONE AND !($ongoing AND $state.trial = true) AND ($state.read_only OR ($state.hosted AND $target.applied_entitlement.service_mode = "retention"));
  `, { database, ongoing: operation === "ongoing-meeting" });
  if (!Array.isArray(result) || typeof result.at(-1) !== "boolean") {
    throw new Error("Invalid workspace write status");
  }
  return result.at(-1);
}

export async function assertWorkspaceWritable(database: string, operation?: "ongoing-meeting"): Promise<void> {
  if (await isWorkspaceReadOnly(database, undefined, operation)) {
    throw new HttpError(409, WORKSPACE_READ_ONLY, "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
  }
}

export function workspaceWriteStateProjectionSql(workspace: string, recovery: "defer" | "verify" | "applied" | "ignore" = "ignore"): string {
  return `
    LET $writeTarget = ${workspace};
    LET $requestedDb = $writeTarget.db_name ?? "_system";
    LET $writeDb = IF (INFO FOR NS).databases[$requestedDb] != NONE { $requestedDb } ELSE { "_system" };
    LET $writeState = IF $writeDb != "_system" { fn::hosted_workspace_write_state($writeTarget) } ELSE { NONE };
    LET $quotaPending = $writeState.hosted AND !$writeState.read_only AND (
      $writeTarget.applied_entitlement = NONE OR $writeTarget.applied_entitlement != $writeTarget.desired_entitlement
      OR $writeTarget.applied_quota_projection = NONE OR $writeTarget.applied_quota_projection != $writeTarget.desired_quota_projection
      OR $writeTarget.applied_entitlement.service_mode NOT IN ["standard", "grace"]
    );
    IF ${recovery === "verify"} AND $quotaPending { THROW "Hosted workspace quota recovery is still pending"; };
    USE DB $writeDb;
    LET $hasWriteState = $writeState != NONE AND (INFO FOR DB).tables.workspace_write_state != NONE;
    LET $needsWriteRecovery = IF ${recovery === "defer"} AND $hasWriteState AND $writeState.hosted AND !$writeState.read_only {
      !fn::workspace_writes_allowed()
    } ELSE { false };
    IF $hasWriteState AND !$needsWriteRecovery AND !(${recovery === "applied"} AND $quotaPending) {
      UPSERT workspace_write_state:current CONTENT {
        hosted: $writeState.hosted,
        writable_until: $writeState.writable_until
      } RETURN NONE;
    };
    USE DB _system;
  `;
}
