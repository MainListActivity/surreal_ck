import { ServerError } from "surrealdb";
import { env } from "../env";
import { isAtomicConflict, isRolledBackCommit, retryAtomicConflict } from "../db/atomic-conflict-retry";
import { sendOpsAlert } from "../ops-alert/ops-alert";

type HoldClient = {
  use(scope: { namespace: string; database: string }): Promise<unknown>;
  query(sql: string, params?: Record<string, unknown>): Promise<unknown>;
};
export type UpgradeHoldTarget = { workspace: unknown; database: string; namespace: string };

/** 同一次启动里达到这个数量就停止发布：多个工作区同时失败，多半是迁移本身有问题。 */
export const UPGRADE_HOLD_LIMIT = 2;
/** 标记前已读到旧状态的签票请求可能稍后才发出票据；等它们结束再撤销一次。 */
const LATE_TICKET_MS = 5_000;

export const upgradeHoldSupported = () => env.DEPLOYMENT_MODE === "saas";

/** 只有数据库明确拒绝了这个工作区的语句才算它自己的问题；断线、超时和写冲突不算。 */
export function isWorkspaceUpgradeFault(cause: unknown): boolean {
  return cause instanceof ServerError && (!isAtomicConflict(cause) || isRolledBackCommit(cause));
}

/** 撤销该工作区全部成员已签发的票据并断开连接；会议网关和其他工作区的连接不受影响。 */
const REVOKE_MEMBERS = `
  FOR $member IN (SELECT id, subject FROM user) {
    LET $record = auth::revoke_record($member.id);
    IF $member.subject != NONE { LET $ticket = auth::revoke_subject("admin", $member.subject); };
  };`;

const inWorkspace = async (db: HoldClient, target: UpgradeHoldTarget, sql: string) => {
  await db.use({ namespace: target.namespace, database: target.database });
  await retryAtomicConflict(() => db.query(sql), undefined, 60);
};
const inSystem = async (db: HoldClient, target: UpgradeHoldTarget, sql: string, params: Record<string, unknown> = {}) => {
  await db.use({ namespace: target.namespace, database: "_system" });
  await retryAtomicConflict(() => db.query(sql, { workspace: target.workspace, ...params }));
};

/** 结束后切回系统库：调用方接着按页读取工作区清单。 */
const disconnectMembers = async (db: HoldClient, target: UpgradeHoldTarget) => {
  await inWorkspace(db, target, `BEGIN TRANSACTION; ${REVOKE_MEMBERS} COMMIT TRANSACTION;`);
  await db.use({ namespace: target.namespace, database: "_system" });
};

/**
 * 先写系统库标记（此后只签只读票据），再打开工作区内的写入开关并断开成员连接。
 * writesGuardSql 是迁移 117 的内容：失败的工作区可能还没有执行到它。
 */
export async function holdWorkspaceUpgrade(
  db: HoldClient,
  target: UpgradeHoldTarget,
  hold: { version: number; target: number; reason: string },
  writesGuardSql: string,
  wait: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
): Promise<void> {
  await inSystem(db, target, `UPDATE $workspace SET upgrade_hold = {
      version: $version, target: $target, reason: $reason, since: upgrade_hold.since ?? time::now()
    } RETURN NONE;`, hold);
  await inWorkspace(db, target, `BEGIN TRANSACTION;
    ${writesGuardSql}
    UPSERT workspace_write_state:upgrade CONTENT { hosted: true, writable_until: NONE } RETURN NONE;
    ${REVOKE_MEMBERS}
    COMMIT TRANSACTION;`);
  await wait(LATE_TICKET_MS);
  await disconnectMembers(db, target);
}

/** 解除顺序相反：先恢复写入，再撤掉标记，最后断开成员连接，让页面换回原来的票据。 */
export async function releaseWorkspaceUpgrade(db: HoldClient, target: UpgradeHoldTarget): Promise<void> {
  await inWorkspace(db, target, "DELETE workspace_write_state:upgrade RETURN NONE;");
  await inSystem(db, target, "UPDATE $workspace SET upgrade_hold = NONE RETURN NONE;");
  await disconnectMembers(db, target);
}

export const alertUpgradeHeld = (database: string, version: number, target: number, reason: string) => sendOpsAlert({
  key: `workspace-upgrade-held:${database}`, severity: "critical",
  title: "一个工作区升级失败，已转为只读；其他工作区不受影响",
  detail: { workspace: database, version, target, reason },
});
export const alertUpgradeReleased = (database: string, version: number) => sendOpsAlert({
  key: `workspace-upgrade-released:${database}`, severity: "warning",
  title: "工作区已结束升级暂停，恢复可写",
  detail: { workspace: database, version },
});
