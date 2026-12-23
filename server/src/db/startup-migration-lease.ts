import { randomUUID } from "node:crypto";
import { AlreadyExistsError } from "surrealdb";
import { retryAtomicConflict } from "./atomic-conflict-retry";

type LeaseClient = {
  query(sql: string, bindings?: Record<string, unknown>): Promise<unknown>;
};

const LEASE = "_system_startup_lease:current";
const WAIT_MS = 120_000;
const POLL_MS = 500;

/** 启动迁移租约的持有凭证；迁移检查点据此确认自己仍持有当前租约。 */
export type StartupMigrationLease = { owner: string };

export async function withStartupMigrationLease(
  db: LeaseClient,
  migrate: (lease: StartupMigrationLease) => Promise<void>,
  assertReady: () => Promise<void>,
  { now = Date.now, wait = (ms: number) => Bun.sleep(ms) } = {},
): Promise<void> {
  const owner = randomUUID();
  let acquired = false;
  try {
    await retryAtomicConflict(() =>
      db.query(`CREATE ONLY ${LEASE} SET owner = $owner, acquired_at = time::now();`, { owner }));
    acquired = true;
  } catch (cause) {
    if (!(cause instanceof AlreadyExistsError)) throw cause;
  }

  if (acquired) {
    try {
      await migrate({ owner });
    } finally {
      await retryAtomicConflict(() => db.query(`DELETE ${LEASE} WHERE owner = $owner;`, { owner }));
    }
    return;
  }

  const deadline = now() + WAIT_MS;
  for (;;) {
    const result = await db.query(`SELECT owner FROM ${LEASE};`);
    const rows: unknown = Array.isArray(result) ? result[0] : undefined;
    if (!Array.isArray(rows)) throw new Error("Invalid startup migration lease response");
    if (rows.length === 0) break;
    if (now() >= deadline) throw new Error("Startup migration lease is still held; check the executor before clearing it");
    await wait(POLL_MS);
  }
  await assertReady();
}
