import { AtomicConflictTimeout, retryAtomicConflict } from "../db/atomic-conflict-retry";
import type { CreateWorkspaceClient } from "./create-workspace";

// fcb44d9 drains the entire store. The bridge can accept invitations while
// the main origin is filling a reserve, so an in-process mutex is insufficient.
// Quota intent stops NEW batches; already admitted batches finish in parallel.
// DB-clock leases outlive the 30s statement deadline and release on process loss.
const acquireBatch = `
  UPDATE provisioning_write_gate:global SET
    batches = array::append(batches[WHERE deadline > time::now()], { token: $gateToken, deadline: time::now() + 90s })
    WHERE holder = NONE OR deadline <= time::now() RETURN VALUE id;`;
const acquireQuota = `
  UPDATE provisioning_write_gate:global SET holder = $gateToken, deadline = time::now() + 160s
    WHERE holder = NONE OR deadline <= time::now() RETURN VALUE id;`;
const drained = `
  SELECT VALUE id FROM provisioning_write_gate:global
    WHERE holder = $gateToken AND deadline > time::now() + 35s
      AND array::len(batches[WHERE deadline > time::now()]) = 0;`;
const releaseBatch = `
  UPDATE provisioning_write_gate:global SET batches = batches[WHERE token != $gateToken] RETURN NONE;`;
const releaseQuota = `
  UPDATE provisioning_write_gate:global SET holder = NONE, deadline = NONE WHERE holder = $gateToken RETURN NONE;`;

export async function withProvisioningGate<T>(
  system: CreateWorkspaceClient,
  kind: "batch" | "quota",
  work: () => Promise<T>,
): Promise<T> {
  const gateToken = crypto.randomUUID();
  const query = (sql: string) => retryAtomicConflict(() => system.query(sql, { gateToken }), undefined, 6, 8_000);
  async function wait(sql: string, limit: number) {
    const start = performance.now();
    for (;;) {
      const result = await query(sql);
      if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("invalid provisioning gate result");
      if (result[0].length === 1) return;
      if (performance.now() - start >= limit) throw new Error("provisioning gate timeout");
      await Bun.sleep(100 + Math.random() * 100);
    }
  }
  const quota = kind === "quota";
  await wait(quota ? acquireQuota : acquireBatch, 170_000);
  let ambiguous = false;
  try {
    if (quota) await wait(drained, 110_000);
    return await work();
  } catch (error) {
    // Promise.race can expire while a batch is still executing. If the
    // checkpoint fence could not settle its outcome, keep the DB lease.
    ambiguous = !quota && error instanceof AtomicConflictTimeout;
    throw error;
  } finally {
    // Never turn a successful DEFINE into a second attempt on a lost unlock response.
    if (!ambiguous) await query(quota ? releaseQuota : releaseBatch).catch(() => {
      console.warn("[provisioning] write gate release deferred to expiry", { kind });
    });
  }
}
