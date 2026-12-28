import { randomUUID } from "node:crypto";
import { AlreadyExistsError } from "surrealdb";
import { retryAtomicConflict } from "./atomic-conflict-retry";

export type StartupMigrationLeaseClient = {
  query(sql: string, bindings?: Record<string, unknown>): Promise<unknown>;
};

const LEASE = "_system_startup_lease:current";
const WAIT_MS = 120_000;
const POLL_MS = 500;
const RETRY_OWNER = "workspace-retry:";

/** 启动迁移租约的持有凭证；迁移检查点据此确认自己仍持有当前租约。 */
export type StartupMigrationLease = { owner: string };

/** A contender reached the original lease deadline; this is not an executor error. */
export class StartupMigrationLeaseHeldTimeout extends Error {
  constructor() {
    super("Startup migration lease is still held; check the executor before clearing it");
    this.name = "StartupMigrationLeaseHeldTimeout";
  }
}

export type StartupMigrationLeaseWaitOptions = {
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** Optional startup orchestration observer. Never called for workspace retry holders. */
  onStartupWait?: () => Promise<void>;
  /** The startup orchestration may bound its own read; acquisition/release remain unchanged. */
  readHolder?: () => Promise<string | undefined>;
};

async function acquire(db: StartupMigrationLeaseClient, owner: string): Promise<boolean> {
  try {
    await retryAtomicConflict(() =>
      db.query(`CREATE ONLY ${LEASE} SET owner = $owner, acquired_at = time::now();`, { owner }));
    return true;
  } catch (cause) {
    if (!(cause instanceof AlreadyExistsError)) throw cause;
    return false;
  }
}

const release = (db: StartupMigrationLeaseClient, owner: string) =>
  retryAtomicConflict(() => db.query(`DELETE ${LEASE} WHERE owner = $owner;`, { owner }));

export async function readStartupMigrationLeaseOwner(db: StartupMigrationLeaseClient): Promise<string | undefined> {
  const result = await db.query(`SELECT owner FROM ${LEASE};`);
  const rows: unknown = Array.isArray(result) ? result[0] : undefined;
  if (!Array.isArray(rows) || rows.length > 1) throw new Error("Invalid startup migration lease response");
  if (rows.length === 0) return undefined;
  const owner = rows[0]?.owner;
  if (typeof owner !== "string" || !owner) throw new Error("Invalid startup migration lease response");
  return owner;
}

export async function withStartupMigrationLease(
  db: StartupMigrationLeaseClient,
  migrate: (lease: StartupMigrationLease) => Promise<void>,
  assertReady: () => Promise<void>,
  { now = Date.now, wait = (ms: number) => Bun.sleep(ms), onStartupWait,
    readHolder = () => readStartupMigrationLeaseOwner(db) }: StartupMigrationLeaseWaitOptions = {},
): Promise<void> {
  const owner = randomUUID();
  const deadline = now() + WAIT_MS;
  for (;;) {
    if (await acquire(db, owner)) {
      try {
        await migrate({ owner });
      } finally {
        await release(db, owner);
      }
      return;
    }
    let holder: string | undefined;
    for (;;) {
      const current = await readHolder();
      if (current === undefined) break;
      holder = current;
      if (now() >= deadline) {
        if (!holder.startsWith(RETRY_OWNER)) throw new StartupMigrationLeaseHeldTimeout();
        // 后台重试只处理一个已只读的工作区，迁移可重放；不能让它挡住启动。
        await release(db, holder);
        break;
      }
      if (!holder.startsWith(RETRY_OWNER)) await onStartupWait?.();
      await wait(POLL_MS);
    }
    // 上一个持有者是启动迁移：它已把所有库升完，只需核验。后台重试不升级其他库，要自己来。
    if (!holder?.startsWith(RETRY_OWNER)) break;
  }
  await assertReady();
}

/** 后台重试借用启动租约；有启动迁移在进行就跳过这一轮，返回 false。 */
export async function withWorkspaceRetryLease(db: StartupMigrationLeaseClient, run: () => Promise<void>): Promise<boolean> {
  const owner = `${RETRY_OWNER}${randomUUID()}`;
  if (!await acquire(db, owner)) return false;
  try {
    await run();
  } finally {
    await release(db, owner);
  }
  return true;
}
