import { getRootDatabaseSession } from "../db/root-connection";
import { HttpError } from "../http-error";

type Queryable = {
  query(sql: string, params?: Record<string, unknown>): PromiseLike<unknown>;
};

export const WORKSPACE_READ_ONLY = "workspace-read-only";
/** meeting：会议自身的读写，不受升级暂停影响；ongoing-meeting：另外允许试用到期后收尾。 */
export type WorkspaceWriteOperation = "meeting" | "ongoing-meeting";
export type AssertWorkspaceWritable = (database: string, operation?: WorkspaceWriteOperation) => Promise<void>;

async function readWriteState(
  database: string, systemDb?: Queryable, operation?: WorkspaceWriteOperation,
): Promise<"writable" | "read-only" | "upgrading"> {
  const db = systemDb ?? await getRootDatabaseSession("_system");
  const result = await db.query(`
    LET $target = SELECT VALUE id FROM ONLY workspace WHERE db_name = $database LIMIT 1;
    LET $state = IF $target != NONE { fn::hosted_workspace_write_state($target) } ELSE { NONE };
    RETURN IF $state != NONE AND !($ongoing AND $state.trial = true)
      AND ($state.read_only OR ($state.hosted AND $target.applied_entitlement.service_mode = "retention")) { "read-only" }
      ELSE IF $held AND $target.upgrade_hold != NONE { "upgrading" } ELSE { "writable" };
  `, { database, ongoing: operation === "ongoing-meeting", held: operation === undefined });
  const state: unknown = Array.isArray(result) ? result.at(-1) : undefined;
  if (state !== "writable" && state !== "read-only" && state !== "upgrading") throw new Error("Invalid workspace write status");
  return state;
}

export async function isWorkspaceReadOnly(database: string, systemDb?: Queryable, operation?: WorkspaceWriteOperation): Promise<boolean> {
  return await readWriteState(database, systemDb, operation) !== "writable";
}

export async function assertWorkspaceWritable(database: string, operation?: WorkspaceWriteOperation): Promise<void> {
  const state = await readWriteState(database, undefined, operation);
  if (state === "writable") return;
  throw new HttpError(409, WORKSPACE_READ_ONLY, state === "upgrading"
    ? "工作区正在维护，暂时只能查看和导出数据。维护完成后会自动恢复。"
    : "托管订阅已失效，工作区目前只读，仍可查看和导出数据。");
}

/** 会议相关写入：升级暂停期间照常进行，其余只读规则不变。 */
export const assertMeetingWritable: AssertWorkspaceWritable = (database, operation) =>
  assertWorkspaceWritable(database, operation ?? "meeting");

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
      (SELECT VALUE id FROM ONLY workspace_write_state:current
        WHERE hosted = false OR writable_until > time::now()) = NONE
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
